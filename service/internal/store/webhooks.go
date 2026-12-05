package store

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"time"

	"openkvm/internal/domain"
)

const (
	webhookBucket  = "gateway-webhook"
	deliveryBucket = "gateway-webhook-deliveries"
	dueBucket      = "gateway-webhook-due"
	// Longer than the sender's HTTP timeout. A crash leaves the attempt here
	// until its outcome can be marked unknown and the event retried.
	webhookLease = 30 * time.Second
)

var retryDelays = [...]time.Duration{5 * time.Second, 30 * time.Second, 2 * time.Minute, 10 * time.Minute, 30 * time.Minute}

func webhookConfig(tx *recordTx) (domain.GatewayWebhook, error) {
	var cfg domain.GatewayWebhook
	err := getGatewayRecord(tx, webhookBucket, "endpoint", &cfg)
	return cfg, err
}

func (s *Store) GatewayWebhook() (domain.GatewayWebhook, error) {
	var cfg domain.GatewayWebhook
	err := s.transaction(false, func(tx *recordTx) error {
		var err error
		cfg, err = webhookConfig(tx)
		return err
	})
	return cfg, err
}

// An empty destination disables notifications. A replacement never inherits
// queued data addressed to its predecessor.
func (s *Store) SetGatewayWebhook(destination string) (domain.GatewayWebhook, error) {
	var cfg domain.GatewayWebhook
	if destination != "" {
		u, err := url.Parse(destination)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || strings.Contains(destination, "#") {
			return cfg, domain.InvalidInput("expected an absolute HTTP(S) webhook URL without userinfo or fragment")
		}
		if port := u.Port(); port != "" {
			n, err := strconv.Atoi(port)
			if err != nil || n < 1 || n > 65535 {
				return cfg, domain.InvalidInput("invalid webhook port")
			}
		}
	}
	err := s.transaction(true, func(tx *recordTx) error {
		old, err := webhookConfig(tx)
		if err != nil {
			return err
		}
		if old.URL == destination {
			cfg = old
			return nil
		}
		if destination != "" {
			cfg = domain.GatewayWebhook{ID: domain.NewID(), URL: destination}
		}
		if err := cancelQueuedWebhooks(tx); err != nil {
			return err
		}
		return putGatewayRecord(tx, webhookBucket, []byte("endpoint"), cfg)
	})
	return cfg, err
}

func (s *Store) WebhookWake() <-chan struct{} { return s.webhookWake }

func (s *Store) enqueueWebhook(tx *recordTx, e domain.GatewayEvent) error {
	switch e.Type {
	case "gateway_fault", "failover", "failback", "gateway_recovered", "gateway_changed":
	default:
		return nil
	}
	cfg, err := webhookConfig(tx)
	if err != nil || cfg.URL == "" {
		return err
	}
	u, err := url.Parse(cfg.URL)
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	d := domain.WebhookDelivery{EventID: e.ID, EventType: e.Type, EndpointID: cfg.ID, DestinationOrigin: u.Scheme + "://" + u.Host, State: "pending", CreatedAt: now, NextAttemptAt: &now, Attempts: []domain.WebhookAttempt{}}
	if err := saveDelivery(tx, d, now); err != nil {
		return err
	}
	tx.onCommit(s.notifyWebhook)
	return nil
}

func (s *Store) notifyWebhook() {
	select {
	case s.webhookWake <- struct{}{}:
	default:
	}
}

func dueKey(at time.Time, id uint64) []byte {
	k := binary.BigEndian.AppendUint64(nil, uint64(at.UnixNano()))
	return binary.BigEndian.AppendUint64(k, id)
}

// The time-ordered index only contains outstanding work. Replace/remove its
// previous entry in the same transaction before saving the new schedule.
func saveDelivery(tx *recordTx, d domain.WebhookDelivery, due time.Time) error {
	if tx.sql != nil {
		return pgSaveDelivery(tx.sql, d, due)
	}
	if !due.IsZero() {
		b, err := tx.CreateBucketIfNotExists([]byte(dueBucket))
		if err != nil {
			return err
		}
		if err := b.Put(dueKey(due, d.EventID), nil); err != nil {
			return err
		}
	}
	return putGatewayRecord(tx, deliveryBucket, binary.BigEndian.AppendUint64(nil, d.EventID), d)
}

func readDelivery(tx *recordTx, id uint64) (domain.WebhookDelivery, error) {
	var d domain.WebhookDelivery
	err := getGatewayRecord(tx, deliveryBucket, string(binary.BigEndian.AppendUint64(nil, id)), &d)
	if err == nil && d.EventID == 0 {
		err = domain.ErrNotFound
	}
	return d, err
}

func cancelQueuedWebhooks(tx *recordTx) error {
	if tx.sql != nil {
		_, err := tx.sql.Exec("UPDATE openkvm.webhook_deliveries SET state='cancelled',next_attempt_at=NULL WHERE state IN ('pending','retrying')")
		return err
	}
	b := tx.Bucket([]byte(dueBucket))
	if b == nil {
		return nil
	}
	c := b.Cursor()
	for k, _ := c.First(); k != nil; {
		d, err := readDelivery(tx, binary.BigEndian.Uint64(k[8:]))
		if err != nil {
			return err
		}
		if d.State == "sending" {
			k, _ = c.Next()
			continue
		}
		d.State, d.NextAttemptAt = "cancelled", nil
		if err := saveDelivery(tx, d, time.Time{}); err != nil {
			return err
		}
		previous := bytes.Clone(k)
		if err := c.Delete(); err != nil {
			return err
		}
		k, _ = c.Seek(previous)
	}
	return nil
}

type WebhookJob struct {
	URL        string
	EndpointID string
	EventID    uint64
	EventType  string
	Attempt    int
	Payload    json.RawMessage
}

// Return a claimed attempt, or the earliest deadline to check again. The
// indexed lease prevents another dispatcher claiming the same live attempt.
func (s *Store) ClaimWebhook(now time.Time) (*WebhookJob, time.Time, error) {
	var job *WebhookJob
	var next time.Time
	err := s.transaction(true, func(tx *recordTx) error {
		for {
			id, due, err := firstDue(tx)
			if err != nil || id == 0 {
				return err
			}
			if due.After(now) {
				next = due
				return nil
			}
			d, err := readDelivery(tx, id)
			if err != nil {
				return err
			}
			cfg, err := webhookConfig(tx)
			if err != nil {
				return err
			}
			if err := removeDue(tx, due, id); err != nil {
				return err
			}
			if d.State == "sending" {
				d.Attempts[len(d.Attempts)-1].Result = "unknown"
			}
			d.NextAttemptAt = nil
			switch {
			case d.EndpointID != cfg.ID:
				d.State = "cancelled"
			case d.State == "sending" && len(d.Attempts) > len(retryDelays):
				d.State = "failed"
			default:
				var event domain.GatewayEvent
				if err := getGatewayRecord(tx, eventBucket, string(binary.BigEndian.AppendUint64(nil, id)), &event); err != nil {
					return err
				}
				if event.ID != id {
					return errors.New("missing gateway event for webhook delivery")
				}
				payload, err := json.Marshal(event)
				if err != nil {
					return err
				}
				d.State = "sending"
				d.Attempts = append(d.Attempts, domain.WebhookAttempt{StartedAt: now, Result: "sending"})
				job = &WebhookJob{URL: cfg.URL, EndpointID: cfg.ID, EventID: d.EventID, EventType: d.EventType, Attempt: len(d.Attempts), Payload: payload}
				return saveDelivery(tx, d, now.Add(webhookLease))
			}
			if err := saveDelivery(tx, d, time.Time{}); err != nil {
				return err
			}
		}
	})
	if err != nil {
		return nil, time.Time{}, err
	}
	return job, next, nil
}

// After the automatic budget is exhausted an operator may request one more
// attempt. Preserve the idempotency key and the complete attempt history.
func (s *Store) RetryWebhook(id uint64) (domain.WebhookDelivery, error) {
	var d domain.WebhookDelivery
	err := s.transaction(true, func(tx *recordTx) error {
		var err error
		d, err = readDelivery(tx, id)
		if err != nil {
			return err
		}
		cfg, err := webhookConfig(tx)
		if err != nil {
			return err
		}
		if d.EndpointID != cfg.ID {
			return domain.Conflict("the original webhook endpoint is no longer configured")
		}
		switch d.State {
		case "failed":
			now := time.Now().UTC()
			d.State, d.NextAttemptAt = "pending", &now
			tx.onCommit(s.notifyWebhook)
			return saveDelivery(tx, d, now)
		case "pending", "retrying", "sending":
			return nil
		default:
			return domain.Conflict("delivery has already finished")
		}
	})
	return d, err
}

func (s *Store) FinishWebhook(job *WebhookJob, now time.Time, status int, result string) error {
	return s.transaction(true, func(tx *recordTx) error {
		d, err := readDelivery(tx, job.EventID)
		if err != nil {
			return err
		}
		if d.State != "sending" || len(d.Attempts) != job.Attempt {
			return nil
		}
		a := &d.Attempts[job.Attempt-1]
		if err := removeDue(tx, a.StartedAt.Add(webhookLease), d.EventID); err != nil {
			return err
		}
		a.FinishedAt, a.HTTPStatus, a.Result = &now, status, result
		cfg, err := webhookConfig(tx)
		if err != nil {
			return err
		}
		var due time.Time
		switch {
		case result == "delivered":
			d.State = "delivered"
		case cfg.ID != d.EndpointID:
			d.State = "cancelled"
		case job.Attempt > len(retryDelays):
			d.State = "failed"
		default:
			d.State = "retrying"
			due = now.Add(retryDelays[job.Attempt-1])
			d.NextAttemptAt = &due
		}
		return saveDelivery(tx, d, due)
	})
}

func (s *Store) WebhookDeliveries(before uint64, limit int) ([]domain.WebhookDelivery, error) {
	if s.pg != nil {
		return pgPage[domain.WebhookDelivery](s, deliveryBucket, before, limit)
	}
	return newestRecords[domain.WebhookDelivery](s.db, deliveryBucket, before, limit)
}

func (s *Store) WebhookDelivery(id uint64) (domain.WebhookDelivery, error) {
	var d domain.WebhookDelivery
	err := s.transaction(false, func(tx *recordTx) error {
		var err error
		d, err = readDelivery(tx, id)
		return err
	})
	return d, err
}
