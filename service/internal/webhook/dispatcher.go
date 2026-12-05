// Package webhook delivers persisted gateway events over HTTP.
package webhook

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"openkvm/internal/store"
)

func Run(ctx context.Context, metadata *store.Store) {
	client := &http.Client{Timeout: 8 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for ctx.Err() == nil {
		job, next, err := metadata.ClaimWebhook(time.Now().UTC())
		if err != nil {
			slog.ErrorContext(ctx, "claim gateway webhook", "error", err)
			next = time.Now().Add(time.Second)
		}
		if job != nil {
			status, result := sendWebhook(ctx, client, job)
			if err := metadata.FinishWebhook(job, time.Now().UTC(), status, result); err != nil {
				slog.ErrorContext(ctx, "record gateway webhook result", "event_id", job.EventID, "error", err)
			}
			continue
		}
		var deadline <-chan time.Time
		if !next.IsZero() {
			deadline = time.After(time.Until(next))
		}
		select {
		case <-ctx.Done():
			return
		case <-metadata.WebhookWake():
		case <-deadline:
		}
	}
}

func sendWebhook(ctx context.Context, client *http.Client, job *store.WebhookJob) (int, string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, job.URL, bytes.NewReader(job.Payload))
	if err != nil {
		return 0, "invalid_url"
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-OpenKVM-Event", job.EventType)
	req.Header.Set("Idempotency-Key", job.EndpointID+"/"+strconv.FormatUint(job.EventID, 10))
	// The durable dispatcher owns retries, including on a reused connection.
	req.GetBody = nil
	resp, err := client.Do(req)
	if err != nil {
		// Transport errors can contain the complete URL, including credentials
		// in a path or query. Persist only a diagnostic category.
		if errors.Is(err, context.Canceled) {
			return 0, "interrupted"
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return 0, "timeout"
		}
		return 0, "transport_error"
	}
	resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return resp.StatusCode, "delivered"
	}
	return resp.StatusCode, "http_error"
}
