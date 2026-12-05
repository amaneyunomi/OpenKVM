package controlplane

import (
	"net/http"
	"strconv"

	"openkvm/internal/domain"
)

func (a *App) gatewayWebhook(w http.ResponseWriter, r *http.Request) error {
	if err := a.admin(r); err != nil {
		return err
	}
	switch r.Method {
	case http.MethodDelete:
		if _, err := a.store.SetGatewayWebhook(""); err != nil {
			return err
		}
		w.WriteHeader(http.StatusNoContent)
	case http.MethodPut:
		var input struct {
			URL string `json:"url"`
		}
		if err := decode(w, r, &input); err != nil {
			return err
		}
		if input.URL == "" {
			return domain.InvalidInput("webhook url is required")
		}
		cfg, err := a.store.SetGatewayWebhook(input.URL)
		if err != nil {
			return err
		}
		reply(w, 200, cfg)
	case http.MethodGet:
		cfg, err := a.store.GatewayWebhook()
		if err != nil {
			return err
		}
		reply(w, 200, cfg)
	}
	return nil
}

func (a *App) webhookDeliveries(w http.ResponseWriter, r *http.Request) error {
	if err := a.admin(r); err != nil {
		return err
	}
	if raw := r.PathValue("event"); raw != "" {
		id, err := strconv.ParseUint(raw, 10, 64)
		if err != nil || id == 0 {
			return domain.InvalidInput("expected a positive event ID")
		}
		if r.Method == http.MethodPost {
			d, err := a.store.RetryWebhook(id)
			if err != nil {
				return err
			}
			reply(w, http.StatusAccepted, d)
			return nil
		}
		d, err := a.store.WebhookDelivery(id)
		if err != nil {
			return err
		}
		reply(w, 200, d)
		return nil
	}
	before, limit, err := gatewayPage(r)
	if err != nil {
		return err
	}
	list, err := a.store.WebhookDeliveries(before, limit)
	if err != nil {
		return err
	}
	reply(w, 200, list)
	return nil
}
