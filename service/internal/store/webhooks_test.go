package store

import (
	"errors"
	"os"

	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/testpostgres"
)

func webhookTestStore(t *testing.T) func() (*Store, error) {
	if os.Getenv("OPENKVM_TEST_POSTGRES_URL") != "" {
		dsn := testpostgres.Database(t)
		return func() (*Store, error) { return OpenPostgres(dsn) }
	}
	dir := t.TempDir()
	return func() (*Store, error) { return Open(dir) }
}

func TestWebhookCrashRetryBudgetAndManualRetry(t *testing.T) {
	open := webhookTestStore(t)
	db, err := open()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err = db.SetGatewayWebhook("https://receiver.example/gateway")
	check(err)
	event := domain.GatewayEvent{Type: "gateway_fault", At: time.Now().UTC()}
	abort := errors.New("rollback")
	err = db.transaction(true, func(tx *recordTx) error {
		if err := db.appendGatewayEvent(tx, event); err != nil {
			return err
		}
		return abort
	})
	if !errors.Is(err, abort) {
		t.Fatal(err)
	}
	items, err := db.WebhookDeliveries(0, 1)
	check(err)
	if len(items) != 0 {
		t.Fatal("rolled-back event left an outbox entry")
	}
	check(db.transaction(true, func(tx *recordTx) error { return db.appendGatewayEvent(tx, event) }))
	now := time.Now().UTC().Truncate(time.Microsecond).Add(time.Millisecond)
	first, _, err := db.ClaimWebhook(now)
	check(err)
	if first == nil || first.Attempt != 1 {
		t.Fatal(first)
	}
	check(db.Close())
	db, err = open()
	check(err)
	early, due, err := db.ClaimWebhook(now)
	check(err)
	if early != nil || !due.Equal(now.Add(webhookLease)) {
		t.Fatal(early, due)
	}
	now = due
	for attempt := 2; attempt <= len(retryDelays)+1; attempt++ {
		job, _, err := db.ClaimWebhook(now)
		check(err)
		if job == nil || job.Attempt != attempt || string(job.Payload) != string(first.Payload) {
			t.Fatal(job)
		}
		// A response from an expired claim cannot finish the new attempt.
		check(db.FinishWebhook(first, now, 200, "delivered"))
		check(db.FinishWebhook(job, now, 503, "http_error"))
		if attempt <= len(retryDelays) {
			early, due, err = db.ClaimWebhook(now)
			check(err)
			if early != nil || !due.Equal(now.Add(retryDelays[attempt-1])) {
				t.Fatal(early, due)
			}
			now = due
		}
	}
	d, err := db.WebhookDelivery(first.EventID)
	check(err)
	if d.State != "failed" || d.Attempts[0].Result != "unknown" || d.Attempts[0].FinishedAt != nil || len(d.Attempts) != 6 || d.NextAttemptAt != nil {
		t.Fatal(d)
	}
	for range 2 {
		_, err = db.RetryWebhook(first.EventID)
		check(err)
	}
	job, _, err := db.ClaimWebhook(now.Add(time.Second))
	check(err)
	if job == nil || job.Attempt != 7 {
		t.Fatal(job)
	}
	check(db.FinishWebhook(job, now.Add(time.Second), 204, "delivered"))
	if _, err = db.RetryWebhook(job.EventID); err == nil {
		t.Fatal("requeued a delivered event")
	}
	job, _, err = db.ClaimWebhook(now.Add(time.Hour))
	check(err)
	if job != nil {
		t.Fatal("stale deadline", job)
	}
}

func TestWebhookAddressReplacement(t *testing.T) {
	db, err := webhookTestStore(t)()
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	first, err := db.SetGatewayWebhook("https://receiver.example/original?token=test")
	if err != nil {
		t.Fatal(err)
	}
	for range 32 {
		if err := db.transaction(true, func(tx *recordTx) error { return db.appendGatewayEvent(tx, domain.GatewayEvent{Type: "failover"}) }); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Now().UTC().Truncate(time.Microsecond).Add(time.Millisecond)
	job, _, err := db.ClaimWebhook(now)
	if err != nil || job == nil {
		t.Fatal(job, err)
	}
	second, err := db.SetGatewayWebhook("https://receiver.example/new")
	if err != nil || first.ID == second.ID {
		t.Fatal(second, err)
	}
	if err := db.FinishWebhook(job, now, 500, "http_error"); err != nil {
		t.Fatal(err)
	}
	items, err := db.WebhookDeliveries(0, 100)
	if err != nil || len(items) != 32 {
		t.Fatal(len(items), err)
	}
	for _, d := range items {
		if d.State != "cancelled" || d.DestinationOrigin != "https://receiver.example" || d.EndpointID != first.ID {
			t.Fatal(d)
		}
	}
	if _, err := db.RetryWebhook(job.EventID); err == nil {
		t.Fatal("retried a retired endpoint")
	}
	if d, _, err := db.ClaimWebhook(now.Add(time.Hour)); err != nil || d != nil {
		t.Fatal(d, err)
	}
}
