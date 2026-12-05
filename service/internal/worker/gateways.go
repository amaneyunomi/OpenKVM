package worker

import (
	"context"
	"log/slog"
	"time"

	"openkvm/internal/domain"
)

type ownerWatch struct{ state, session string }

func (w *Worker) watchGatewayPlacements(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		var networks []string
		err := w.store.View(func(st *domain.State) error {
			if st.FloatingPool != nil && st.FloatingPool.SameExternalNetwork(*w.host.FloatingPool()) {
				for _, r := range st.Resources {
					if r.Kind == domain.KindNetwork && r.UplinkIPv4 != "" {
						networks = append(networks, r.ID)
					}
				}
			}
			return nil
		})
		if err == nil {
			err = w.host.AuditGatewayPlacements(ctx, networks)
		}
		if err != nil && ctx.Err() == nil {
			slog.ErrorContext(ctx, "audit monitored gateway placements", "error", err)
		}
	}
}

func (w *Worker) GatewayWatch() (string, string) {
	if status := w.ownerWatch.Load(); status != nil {
		return status.state, status.session
	}
	if w.host.ObservesGatewayOwners() {
		return "connecting", ""
	}
	return "disabled", ""
}

func (w *Worker) watchGatewayOwners(ctx context.Context) {
	if !w.host.ObservesGatewayOwners() {
		return
	}
	config := w.host.GatewayConfiguration()
	saveWatch := func(session, reason string) {
		if err := w.store.RecordGatewayWatch(config[0].Physnet, session, reason); err != nil {
			slog.ErrorContext(ctx, "record gateway observer state", "error", err)
		}
	}
	for ctx.Err() == nil {
		session := domain.NewID()
		w.ownerWatch.Store(&ownerWatch{state: "connecting"})
		ready := false
		err := w.host.WatchGatewayOwners(ctx, func(changes map[string]domain.GatewayBindingChange, at time.Time) error {
			return w.store.RecordGatewayOwners(session, changes, at, config)
		}, func() {
			if !ready {
				saveWatch(session, "southbound_subscribed")
				w.ownerWatch.Store(&ownerWatch{"watching", session})
				ready = true
			}
		})
		w.ownerWatch.Store(&ownerWatch{state: "unavailable"})
		if ctx.Err() != nil {
			saveWatch("", "controller_stopped")
			return
		}
		saveWatch("", "southbound_observation_interrupted")
		slog.WarnContext(ctx, "gateway ownership observation interrupted", "error", err)
		select {
		case <-ctx.Done():
			return
		case <-time.After(5 * time.Second):
		}
	}
}
