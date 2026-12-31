package webhook

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/store"
)

func TestSendWebhookOutcomesAndHeaders(t *testing.T) {
	var (
		mu          sync.Mutex
		lastMethod  string
		lastHeaders http.Header
		lastBody    []byte
		redirectHit bool
	)
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		redirectHit = true
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	slowRelease := make(chan struct{})
	defer close(slowRelease)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		lastMethod = r.Method
		lastHeaders = r.Header.Clone()
		lastBody = body
		mu.Unlock()
		switch r.URL.Path {
		case "/ok":
			w.WriteHeader(http.StatusNoContent)
		case "/redirect":
			http.Redirect(w, r, redirectTarget.URL, http.StatusFound)
		case "/fail":
			w.WriteHeader(http.StatusServiceUnavailable)
		case "/slow":
			select {
			case <-slowRelease:
			case <-r.Context().Done():
			}
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	newClient := func(timeout time.Duration) *http.Client {
		return &http.Client{
			Timeout:       timeout,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}

	payload := json.RawMessage(`{"id":42,"type":"gateway_fault"}`)
	baseJob := store.WebhookJob{
		EndpointID: "ep-1",
		EventID:    42,
		EventType:  "gateway_fault",
		Attempt:    1,
		Payload:    payload,
	}

	// 2xx delivery and header verification.
	job := baseJob
	job.URL = srv.URL + "/ok"
	status, result := sendWebhook(t.Context(), newClient(2*time.Second), &job)
	if status != http.StatusNoContent || result != "delivered" {
		t.Fatalf("got (%d, %q), want (204, delivered)", status, result)
	}
	mu.Lock()
	if lastMethod != http.MethodPost ||
		lastHeaders.Get("Content-Type") != "application/json" ||
		lastHeaders.Get("X-OpenKVM-Event") != "gateway_fault" ||
		lastHeaders.Get("Idempotency-Key") != "ep-1/42" ||
		string(lastBody) != string(payload) {
		t.Fatalf("unexpected request: method=%s headers=%v body=%s", lastMethod, lastHeaders, lastBody)
	}
	mu.Unlock()

	// Redirects must not be followed and are recorded as http_error.
	job = baseJob
	job.URL = srv.URL + "/redirect"
	status, result = sendWebhook(t.Context(), newClient(2*time.Second), &job)
	if status != http.StatusFound || result != "http_error" {
		t.Fatalf("redirect got (%d, %q), want (302, http_error)", status, result)
	}
	mu.Lock()
	followed := redirectHit
	mu.Unlock()
	if followed {
		t.Fatal("webhook sender followed HTTP redirect")
	}

	// Non-2xx HTTP error.
	job = baseJob
	job.URL = srv.URL + "/fail"
	status, result = sendWebhook(t.Context(), newClient(2*time.Second), &job)
	if status != http.StatusServiceUnavailable || result != "http_error" {
		t.Fatalf("503 got (%d, %q), want (503, http_error)", status, result)
	}

	// Client timeout.
	job = baseJob
	job.URL = srv.URL + "/slow"
	status, result = sendWebhook(t.Context(), newClient(80*time.Millisecond), &job)
	if status != 0 || result != "timeout" {
		t.Fatalf("timeout got (%d, %q), want (0, timeout)", status, result)
	}

	// Canceled context.
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	job = baseJob
	job.URL = srv.URL + "/slow"
	status, result = sendWebhook(canceled, newClient(2*time.Second), &job)
	if status != 0 || result != "interrupted" {
		t.Fatalf("canceled got (%d, %q), want (0, interrupted)", status, result)
	}

	// Invalid URL.
	job = baseJob
	job.URL = "://missing-scheme"
	status, result = sendWebhook(t.Context(), newClient(2*time.Second), &job)
	if status != 0 || result != "invalid_url" {
		t.Fatalf("invalid url got (%d, %q), want (0, invalid_url)", status, result)
	}

	// Transport error must not leak URL or query credentials.
	closed := httptest.NewServer(http.NotFoundHandler())
	closedURL := closed.URL
	closed.Close()
	job = baseJob
	job.URL = closedURL + "/hook?secret=topsecret"
	status, result = sendWebhook(t.Context(), newClient(2*time.Second), &job)
	if status != 0 || result != "transport_error" || strings.Contains(result, "topsecret") {
		t.Fatalf("transport error got (%d, %q), want (0, transport_error)", status, result)
	}
}

func TestRunDeliversAndSchedulesRetry(t *testing.T) {
	received := make(chan domain.GatewayEvent, 4)
	var (
		mu         sync.Mutex
		nextStatus = http.StatusOK
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e domain.GatewayEvent
		_ = json.NewDecoder(r.Body).Decode(&e)
		mu.Lock()
		code := nextStatus
		mu.Unlock()
		w.WriteHeader(code)
		received <- e
	}))
	defer srv.Close()

	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	cfg, err := st.SetGatewayWebhook(srv.URL + "/events")
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		Run(ctx, st)
		close(done)
	}()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Error("webhook dispatcher did not stop after context cancellation")
		}
	}()

	now := time.Now().UTC()
	faultSample := domain.GatewayStatus{
		Chassis:     "gw-a",
		Physnet:     "physnet1",
		Upstream:    "192.0.2.1",
		Interface:   "eth0",
		Health:      "fault",
		FaultReason: "link_down",
		CheckedAt:   &now,
	}
	if err := st.RecordGatewaySamples([]domain.GatewayStatus{faultSample}); err != nil {
		t.Fatal(err)
	}

	select {
	case ev := <-received:
		if ev.Type != "gateway_fault" || ev.Chassis != "gw-a" {
			t.Fatalf("unexpected delivered event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for webhook delivery")
	}

	waitDelivery := func(id uint64, wantState string) domain.WebhookDelivery {
		t.Helper()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			d, err := st.WebhookDelivery(id)
			if err == nil && d.State == wantState {
				return d
			}
			time.Sleep(10 * time.Millisecond)
		}
		d, err := st.WebhookDelivery(id)
		t.Fatalf("delivery %d did not reach %q (got %+v, err=%v)", id, wantState, d, err)
		return d
	}

	d1 := waitDelivery(1, "delivered")
	if d1.EndpointID != cfg.ID || len(d1.Attempts) != 1 || d1.Attempts[0].HTTPStatus != http.StatusOK {
		t.Fatalf("unexpected delivered record: %+v", d1)
	}

	// Next event fails with 502 and transitions to retrying.
	mu.Lock()
	nextStatus = http.StatusBadGateway
	mu.Unlock()
	recoveredAt := now.Add(time.Second)
	recoverSample := faultSample
	recoverSample.Health = "healthy"
	recoverSample.FaultReason = ""
	recoverSample.CheckedAt = &recoveredAt
	if err := st.RecordGatewaySamples([]domain.GatewayStatus{recoverSample}); err != nil {
		t.Fatal(err)
	}

	select {
	case ev := <-received:
		if ev.Type != "gateway_recovered" {
			t.Fatalf("unexpected second event: %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for second webhook attempt")
	}

	d2 := waitDelivery(2, "retrying")
	if len(d2.Attempts) != 1 || d2.Attempts[0].HTTPStatus != http.StatusBadGateway || d2.Attempts[0].Result != "http_error" || d2.NextAttemptAt == nil {
		t.Fatalf("unexpected retrying record: %+v", d2)
	}
}
