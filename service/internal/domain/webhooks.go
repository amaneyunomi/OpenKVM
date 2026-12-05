package domain

import "time"

// A new endpoint ID is issued when the configured destination changes.
type GatewayWebhook struct {
	ID  string `json:"id,omitempty"`
	URL string `json:"url,omitempty"`
}

type WebhookAttempt struct {
	StartedAt  time.Time  `json:"started_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
	Result     string     `json:"result"`
	HTTPStatus int        `json:"http_status,omitempty"`
}

type WebhookDelivery struct {
	EventID           uint64           `json:"event_id"`
	EventType         string           `json:"event_type"`
	EndpointID        string           `json:"endpoint_id"`
	DestinationOrigin string           `json:"destination_origin"`
	State             string           `json:"state"`
	CreatedAt         time.Time        `json:"created_at"`
	NextAttemptAt     *time.Time       `json:"next_attempt_at,omitempty"`
	Attempts          []WebhookAttempt `json:"attempts"`
}
