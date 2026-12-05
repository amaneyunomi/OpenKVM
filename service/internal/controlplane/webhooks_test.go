package controlplane

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strconv"
	"sync"
	"testing"
	"time"

	"openkvm/internal/domain"
)

const testWebhookPath = "/v1/gateways/webhook"

func TestWebhookAdministration(t *testing.T) {
	f := makeFixture(t)
	var user domain.User
	f.request("POST", "/v1/users", f.admin, `{"name":"member","password":"test-password-456"}`, 201, &user)
	token := f.login("member", "test-password-456")
	for _, route := range [][2]string{{"GET", ""}, {"PUT", ""}, {"DELETE", ""}, {"GET", "/deliveries"}, {"GET", "/deliveries/1"}, {"POST", "/deliveries/1/actions/retry"}} {
		f.request(route[0], testWebhookPath+route[1], "", "", 401, nil)
		f.request(route[0], testWebhookPath+route[1], token, "", 403, nil)
	}
	for _, url := range []string{"", "/relative", "file:///etc/hosts", "https://user@gateway.example", "https://gateway.example/#fragment", "https://gateway.example:99999"} {
		body, _ := json.Marshal(map[string]string{"url": url})
		f.request("PUT", testWebhookPath, f.admin, string(body), 400, nil)
	}
	f.request("GET", testWebhookPath+"/deliveries?before=-1", f.admin, "", 400, nil)
	f.request("GET", testWebhookPath+"/deliveries?limit=201", f.admin, "", 400, nil)
	f.request("GET", testWebhookPath+"/deliveries/no-id", f.admin, "", 400, nil)
	f.request("GET", testWebhookPath+"/deliveries/1", f.admin, "", 404, nil)
	f.request("DELETE", testWebhookPath, f.admin, "", 204, nil)
}

func TestGatewayWebhookHTTPDeliveryAcrossRestart(t *testing.T) {
	f := makeFixture(t)
	type receipt struct{ payload, key string }
	var mu sync.Mutex
	received := map[uint64][]receipt{}
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		var e domain.GatewayEvent
		if err != nil || json.Unmarshal(body, &e) != nil || e.ID == 0 || r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" || r.Header.Get("X-OpenKVM-Event") != e.Type || r.URL.Query().Get("token") != "fixture" {
			t.Error("unexpected webhook request")
			w.WriteHeader(400)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		received[e.ID] = append(received[e.ID], receipt{string(body), r.Header.Get("Idempotency-Key")})
		if e.Type == "gateway_fault" && len(received[e.ID]) == 1 {
			w.WriteHeader(503)
			return
		}
		w.WriteHeader(204)
	}))
	defer receiver.Close()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	// Existing history is not delivered retroactively.
	check(f.app.store.RecordGatewayWatch("public", "session", "subscribed"))
	var cfg, same domain.GatewayWebhook
	body, _ := json.Marshal(map[string]string{"url": receiver.URL + "/hook?token=fixture"})
	f.request("PUT", testWebhookPath, f.admin, string(body), 200, &cfg)
	f.request("PUT", testWebhookPath, f.admin, string(body), 200, &same)
	if cfg.ID == "" || cfg != same {
		t.Fatal(cfg, same)
	}
	net := domain.Resource{ID: domain.NewID(), Kind: domain.KindNetwork, Phase: domain.PhaseReady, ProjectID: f.project, UplinkIPv4: "198.51.100.100"}
	check(f.app.store.Update(func(st *domain.State) error { st.Resources[net.ID] = net; return nil }))
	config := []domain.GatewayStatus{{Chassis: "a", Physnet: "public", Interface: "eno1"}, {Chassis: "b", Physnet: "public", Interface: "eno2"}}
	own := func(chassis string) {
		check(f.app.store.RecordGatewayOwners("session", map[string]domain.GatewayBindingChange{net.ID: {Chassis: chassis}}, time.Now().UTC(), config))
	}
	own("a")
	probe := config[0]
	now := time.Now().UTC()
	probe.CheckedAt, probe.Health, probe.FaultReason = &now, "fault", "interface_down"
	check(f.app.store.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	check(f.app.store.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	own("b")
	now = time.Now().UTC()
	probe.Health, probe.Reason = "healthy", "reachable"
	check(f.app.store.RecordGatewaySamples([]domain.GatewayStatus{probe}))
	own("a")
	check(f.app.store.RecordGatewayWatch("public", "", "controller_stopped"))

	start := func() func() {
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		app := f.app
		go func() { defer close(done); app.RunWorker(ctx) }()
		return func() { cancel(); <-done }
	}
	wait := func(faultState string) []domain.WebhookDelivery {
		t.Helper()
		var list []domain.WebhookDelivery
		for deadline := time.Now().Add(12 * time.Second); time.Now().Before(deadline); {
			list = nil
			f.request("GET", testWebhookPath+"/deliveries", f.admin, "", 200, &list)
			ready := len(list) == 4
			for _, d := range list {
				expected := "delivered"
				if d.EventType == "gateway_fault" {
					expected = faultState
				}
				ready = ready && d.State == expected
			}
			if ready {
				return list
			}
			time.Sleep(25 * time.Millisecond)
		}
		t.Fatalf("unexpected delivery records: %+v", list)
		return nil
	}
	stop := start()
	defer func() { stop() }()
	wait("retrying")
	stop()
	check(f.app.store.Close())
	db, err := f.openStore()
	check(err)
	f.app = New(db, f.app.host)
	f.http = f.app.Handler()
	f.request("GET", testWebhookPath, f.admin, "", 200, &same)
	if same != cfg {
		t.Fatal("lost configuration", same)
	}
	stop = start()
	list := wait("delivered")
	stop()
	var journal []domain.GatewayEvent
	f.request("GET", "/v1/gateways/events", f.admin, "", 200, &journal)
	for _, d := range list {
		var detail domain.WebhookDelivery
		f.request("GET", fmt.Sprintf("%s/deliveries/%d", testWebhookPath, d.EventID), f.admin, "", 200, &detail)
		if !reflect.DeepEqual(d, detail) || d.DestinationOrigin != receiver.URL || d.EndpointID != cfg.ID {
			t.Fatal(detail)
		}
		mu.Lock()
		copies := append([]receipt(nil), received[d.EventID]...)
		mu.Unlock()
		want := 1
		if d.EventType == "gateway_fault" {
			want = 2
			if d.Attempts[0].HTTPStatus != 503 {
				t.Fatal(d)
			}
		}
		if len(copies) != want || len(d.Attempts) != want || d.Attempts[want-1].HTTPStatus != 204 {
			t.Fatal(copies, d)
		}
		var expected []byte
		for _, e := range journal {
			if e.ID == d.EventID {
				expected, _ = json.Marshal(e)
			}
		}
		for _, r := range copies {
			if r.payload != string(expected) || r.key != cfg.ID+"/"+strconv.FormatUint(d.EventID, 10) {
				t.Fatal("unstable delivery", d.EventID)
			}
		}
	}
	var page []domain.WebhookDelivery
	f.request("GET", fmt.Sprintf("%s/deliveries?before=%d&limit=1", testWebhookPath, list[0].EventID), f.admin, "", 200, &page)
	if len(page) != 1 || page[0].EventID != list[1].EventID {
		t.Fatal(page)
	}
	f.request("POST", fmt.Sprintf("%s/deliveries/%d/actions/retry", testWebhookPath, list[0].EventID), f.admin, "", 409, nil)
	f.request("DELETE", testWebhookPath, f.admin, "", 204, nil)
	same = domain.GatewayWebhook{}
	f.request("GET", testWebhookPath, f.admin, "", 200, &same)
	if same.ID != "" || same.URL != "" {
		t.Fatal(same)
	}
}
