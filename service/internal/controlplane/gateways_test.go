package controlplane

import (
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

func TestGatewayObservationsAndAlerts(t *testing.T) {
	f := makeFixture(t)
	pool := testPublicPool(t)
	pool.Chassis = "compute-a,compute-b"
	host := libvirt.New(f.dir, f.host.run).WithOVN("unix:/nb").WithFloatingPool(pool).WithGatewayUplinks([]libvirt.GatewayUplink{
		{Chassis: "compute-a", Interface: "eno1"}, {Chassis: "compute-b", Interface: "eno2"},
	})
	f.app = New(f.app.store, host)
	f.http = f.app.Handler()
	var user domain.User
	f.request("POST", "/v1/users", f.admin, `{"name":"member","password":"test-password-456"}`, 201, &user)
	token := f.login("member", "test-password-456")
	for _, path := range []string{"/v1/gateways", "/v1/gateways/alerts", "/v1/gateways/events"} {
		f.request("GET", path, "", "", 401, nil)
		f.request("GET", path, token, "", 403, nil)
	}
	net := domain.Resource{ID: domain.NewID(), Kind: domain.KindNetwork, Phase: domain.PhaseReady, ProjectID: f.project, UplinkIPv4: "198.51.100.100"}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check(f.app.store.Update(func(st *domain.State) error { st.Resources[net.ID] = net; return nil }))
	config := host.GatewayConfiguration()
	now := time.Now().UTC().Add(-10 * time.Second)
	owner := func(session, name string) {
		check(f.app.store.RecordGatewayOwners(session, map[string]domain.GatewayBindingChange{net.ID: {Chassis: name}}, now, config))
	}
	owner("first", "compute-a")
	probe := config[0]
	probe.CheckedAt = &now
	probe.InterfaceState, probe.UpstreamState, probe.Health, probe.Reason, probe.FaultReason = "up", "unreachable", "fault", "upstream_unreachable", "upstream_unreachable"
	check(f.app.store.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	now = now.Add(time.Second)
	owner("first", "")
	owner("first", "compute-b")
	owner("first", "compute-b")
	var alerts []domain.GatewayStatus
	f.request("GET", "/v1/gateways/alerts", f.admin, "", 200, &alerts)
	if len(alerts) != 1 || alerts[0].InterfaceState != "up" || alerts[0].UpstreamState != "unreachable" || alerts[0].FaultSince == nil {
		t.Fatal(alerts)
	}
	// No live subscription in this app. The previous observer's assignment
	// is durable for reconciliation but may not be served as current.
	var overview struct {
		Gateways []domain.GatewayStatus
		Networks []domain.GatewayOwner
	}
	f.request("GET", "/v1/gateways", f.admin, "", 200, &overview)
	if len(overview.Networks) != 1 || overview.Networks[0].State != "unknown" || overview.Networks[0].Active != "" || len(overview.Gateways) != 2 || overview.Gateways[1].Health != "unknown" {
		t.Fatal(overview)
	}
	owners := []domain.GatewayOwner{{NetworkID: net.ID}}
	check(f.app.store.GatewaySnapshot(config, owners, "first"))
	if owners[0].Active != "compute-b" || owners[0].ObservedAt == nil {
		t.Fatal(owners)
	}
	check(f.app.store.Close())
	db, err := f.openStore()
	check(err)
	f.app = New(db, host)
	f.http = f.app.Handler()
	probe.Health = "unknown"
	check(db.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	probe.Health = "fault"
	check(db.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	var events []domain.GatewayEvent
	f.request("GET", "/v1/gateways/events", f.admin, "", 200, &events)
	if len(events) != 2 || events[0].Type != "failover" || events[0].Reason != "upstream_unreachable" || events[0].From != "compute-a" || events[0].ProjectID != f.project || events[1].Type != "gateway_fault" {
		t.Fatal(events)
	}
	now = now.Add(time.Second)
	probe.Health, probe.Reason, probe.UpstreamState = "healthy", "reachable", "reachable"
	check(db.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	f.request("GET", "/v1/gateways/alerts", f.admin, "", 200, &alerts)
	if len(alerts) != 0 {
		t.Fatal(alerts)
	}
	owner("second", "compute-a")
	f.request("GET", "/v1/gateways/events?limit=1", f.admin, "", 200, &events)
	if len(events) != 1 || events[0].Type != "failback" || events[0].Reason != "observation_gap" {
		t.Fatal(events)
	}
	f.request("GET", "/v1/gateways/events?limit=2&before=4", f.admin, "", 200, &events)
	if len(events) != 2 || events[0].Type != "gateway_recovered" || events[1].Type != "failover" {
		t.Fatal(events)
	}
	f.request("GET", "/v1/gateways/events?limit=201", f.admin, "", 400, nil)
	f.request("GET", "/v1/gateways/events?before=-1", f.admin, "", 400, nil)
	// A failed connection retry must not flood the journal. Keep explicit
	// gap boundaries even if both sides report the same final owner.
	check(db.RecordGatewayWatch(pool.Physnet, "", "southbound_observation_interrupted"))
	check(db.RecordGatewayWatch(pool.Physnet, "", "southbound_observation_interrupted"))
	check(db.RecordGatewayWatch(pool.Physnet, "third", "southbound_subscribed"))
	f.request("GET", "/v1/gateways/events", f.admin, "", 200, &events)
	if len(events) != 6 || events[0].Type != "observer_connected" || events[1].Type != "observer_disconnected" {
		t.Fatal(events)
	}
}
