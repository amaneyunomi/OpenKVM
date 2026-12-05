package controlplane

import (
	"net/http"
	"sort"
	"strconv"

	"openkvm/internal/domain"
)

func (a *App) gateways(w http.ResponseWriter, r *http.Request) error {
	owners := []domain.GatewayOwner{}
	err := a.as(r, false, func(st *domain.State, u domain.User) error {
		if err := requireAdmin(u); err != nil {
			return err
		}
		for _, n := range st.Resources {
			if n.Kind == domain.KindNetwork && n.UplinkIPv4 != "" {
				owners = append(owners, domain.GatewayOwner{ProjectID: n.ProjectID, NetworkID: n.ID, State: "unknown"})
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	sort.Slice(owners, func(i, j int) bool { return owners[i].NetworkID < owners[j].NetworkID })
	gateways := a.host.GatewayConfiguration()
	watch, session := a.jobs.GatewayWatch()
	if err := a.store.GatewaySnapshot(gateways, owners, session); err != nil {
		return err
	}
	reply(w, 200, map[string]any{"gateways": gateways, "networks": owners, "ownership_monitor": watch})
	return nil
}

func (a *App) gatewayAlerts(w http.ResponseWriter, r *http.Request) error {
	if err := a.admin(r); err != nil {
		return err
	}
	gateways := a.host.GatewayConfiguration()
	if err := a.store.GatewaySnapshot(gateways, nil, ""); err != nil {
		return err
	}
	alerts := []domain.GatewayStatus{}
	for _, g := range gateways {
		if g.FaultSince != nil {
			alerts = append(alerts, g)
		}
	}
	reply(w, 200, alerts)
	return nil
}

func (a *App) gatewayEvents(w http.ResponseWriter, r *http.Request) error {
	if err := a.admin(r); err != nil {
		return err
	}
	before, limit, err := gatewayPage(r)
	if err != nil {
		return err
	}
	result, err := a.store.GatewayEvents(before, limit)
	if err == nil {
		reply(w, 200, result)
	}
	return err
}

func gatewayPage(r *http.Request) (uint64, int, error) {
	q := r.URL.Query()
	limit := 50
	if q.Has("limit") {
		n, err := strconv.Atoi(q.Get("limit"))
		if err != nil || n < 1 || n > 200 {
			return 0, 0, domain.InvalidInput("limit must be between 1 and 200")
		}
		limit = n
	}
	var before uint64
	if q.Has("before") {
		n, err := strconv.ParseUint(q.Get("before"), 10, 64)
		if err != nil || n == 0 {
			return 0, 0, domain.InvalidInput("before must be a positive event ID")
		}
		before = n
	}
	return before, limit, nil
}
