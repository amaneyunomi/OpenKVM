package controlplane

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

func testPublicPool(t *testing.T) *domain.FloatingPool {
	t.Helper()
	p, err := domain.ParseFloatingPool("198.51.100.96/28", "198.51.100.1/24", "public", "compute-a")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestGatewayUpgradeResumesExistingBindings(t *testing.T) {
	fabric := &testOVN{pool: testPublicPool(t)}
	f := migrationFixtureWithFabric(t, fabric)
	ip := allocateTestIP(t, f)
	path := f.base() + "floating-ips/" + ip.ID
	f.request("PUT", path+"/binding", f.admin, `{"server_id":"`+f.vm.ID+`"}`, 202, nil)
	f.app.jobs.Reconcile(t.Context())
	ha := *fabric.pool
	ha.Chassis = "compute-b,compute-a"
	attempts := 0
	run := fabric.wrap(f.hosts.run)
	host := libvirt.New(f.dir, func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
		if cmd == "ovn-nbctl" && slices.Contains(args, "gw-public-"+f.net.ID) {
			if slices.Contains(args, "get") {
				return f.net.ID, nil
			}
			attempts++
			if attempts == 1 {
				return "", errors.New("northbound unavailable")
			}
			commands := strings.Join(args, " ")
			for _, setting := range []string{"compute-b 2", "compute-a 1", "remove Logical_Router openkvm-gw-" + f.net.ID + " options chassis"} {
				if !strings.Contains(commands, setting) {
					t.Fatal(commands)
				}
			}
		}
		return run(ctx, in, cmd, args...)
	}).WithOVN("unix:/test/nb").WithFloatingPool(&ha)
	f.app = New(f.app.store, host)
	f.http = f.app.Handler()
	// A new allocation can persist the new list before the first worker pass.
	allocateTestIP(t, f)
	for range 3 {
		f.app.jobs.Reconcile(t.Context())
	}
	after := f.read("floating-ips", ip.ID)
	if attempts != 2 || fabric.natWrites != 1 || after.Phase != domain.PhaseReady || after.FloatingIP.ServerID != f.vm.ID || after.FloatingIP.Address != ip.FloatingIP.Address {
		t.Fatalf("attempts=%d NAT writes=%d binding=%+v", attempts, fabric.natWrites, after.FloatingIP)
	}
}

func allocateTestIP(t *testing.T, f *migrationFixture) domain.Resource {
	t.Helper()
	var ip domain.Resource
	f.request("POST", f.base()+"floating-ips", f.admin, "{}", 201, &ip)
	return ip
}

func TestFloatingIPLifecycle(t *testing.T) {
	fabric := &testOVN{pool: testPublicPool(t)}
	f := migrationFixtureWithFabric(t, fabric)
	ip := allocateTestIP(t, f)
	other := allocateTestIP(t, f)
	path := f.base() + "floating-ips/" + ip.ID
	binding := `{"server_id":"` + f.vm.ID + `"}`
	var second domain.Project
	f.request("POST", "/v1/projects", f.admin, `{"name":"second"}`, 201, &second)
	foreignBase := "/v1/projects/" + second.ID + "/floating-ips"
	var foreign domain.Resource
	f.request("POST", foreignBase, f.admin, "{}", 201, &foreign)
	f.request("PUT", foreignBase+"/"+foreign.ID+"/binding", f.admin, binding, 404, nil)
	f.request("GET", foreignBase+"/"+ip.ID, f.admin, "", 404, nil)
	f.request("DELETE", foreignBase+"/"+ip.ID, f.admin, "", 404, nil)
	f.request("PUT", path+"/binding", "", binding, 401, nil)
	f.request("PUT", path+"/binding", f.admin, binding, 202, nil)
	f.request("PUT", path+"/binding", f.admin, binding, 202, nil)
	f.request("DELETE", f.path, f.admin, "", 409, nil)
	f.request("DELETE", path, f.admin, "", 409, nil)
	f.request("PUT", f.base()+"floating-ips/"+other.ID+"/binding", f.admin, binding, 409, nil)
	f.app.jobs.Reconcile(t.Context())
	f.request("PUT", path+"/binding", f.admin, binding, 200, nil)
	network := f.read("networks", f.net.ID)
	if network.UplinkIPv4 == "" || network.UplinkIPv4 == ip.FloatingIP.Address || fabric.natWrites != 1 {
		t.Fatal("missing isolated uplink", network)
	}
	f.request("DELETE", path+"/binding", f.admin, "", 202, nil)
	fabric.failWithdraw = true
	f.app.jobs.Reconcile(t.Context())
	failed := f.read("floating-ips", ip.ID)
	if failed.Phase != domain.PhaseError || failed.FloatingIP.ServerID != f.vm.ID {
		t.Fatal("withdrawal error released address", failed)
	}
	f.request("DELETE", path, f.admin, "", 409, nil)
	f.request("DELETE", f.path, f.admin, "", 409, nil)
	f.request("POST", path+"/actions/retry", f.admin, "", 202, nil)
	f.app.store.Close()
	db, err := f.openStore()
	if err != nil {
		t.Fatal(err)
	}
	f.app = New(db, f.driver)
	f.http = f.app.Handler()
	fabric.failWithdraw = false
	f.app.jobs.Reconcile(t.Context())
	if ready := f.read("floating-ips", ip.ID); ready.FloatingIP.ServerID != "" || ready.Phase != domain.PhaseReady || f.read("networks", f.net.ID).UplinkIPv4 != "" {
		t.Fatal(ready)
	}
	f.request("DELETE", path+"/binding", f.admin, "", 200, nil)
	f.request("DELETE", path, f.admin, "", 204, nil)
	f.request("GET", path, f.admin, "", 404, nil)
	if next := allocateTestIP(t, f); next.FloatingIP.Address != ip.FloatingIP.Address {
		t.Fatal("did not reclaim released address", next)
	}
}

func TestConcurrentFloatingPoolExhaustion(t *testing.T) {
	p, err := domain.ParseFloatingPool("198.51.100.8/30", "198.51.100.1/24", "public", "compute-a")
	if err != nil {
		t.Fatal(err)
	}
	f := migrationFixtureWithFabric(t, &testOVN{pool: p})
	result := make(chan *httptest.ResponseRecorder, 8)
	for range cap(result) {
		go func() { result <- f.call("POST", f.base()+"floating-ips", f.admin, "{}") }()
	}
	seen := map[string]bool{}
	var last domain.Resource
	for range cap(result) {
		rec := <-result
		if rec.Code == 409 {
			continue
		}
		if rec.Code != 201 {
			t.Fatal(rec.Code, rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &last); err != nil {
			t.Fatal(err)
		}
		if seen[last.FloatingIP.Address] {
			t.Fatal("duplicate address", last)
		}
		seen[last.FloatingIP.Address] = true
	}
	if len(seen) != 3 {
		t.Fatal(seen)
	}
	f.request("PUT", f.base()+"floating-ips/"+last.ID+"/binding", f.admin, `{"server_id":"`+f.vm.ID+`"}`, 202, nil)
	uplink := f.read("networks", f.net.ID).UplinkIPv4
	if uplink == "" || seen[uplink] {
		t.Fatal("first binding did not receive a dedicated router address", uplink)
	}
	f.app.jobs.Reconcile(t.Context())
	if ip := f.read("floating-ips", last.ID); ip.Phase != domain.PhaseReady {
		t.Fatal("first binding after floating IP exhaustion failed", ip)
	}
}

func TestProjectFloatingIPQuota(t *testing.T) {
	f := migrationFixtureWithFabric(t, &testOVN{pool: testPublicPool(t)})
	var quota struct{ Limit, Used domain.Quota }
	f.request("GET", f.base()+"quota", f.admin, "", 200, &quota)
	if quota.Limit.FloatingIPs != domain.DefaultFloatingIPQuota || quota.Used.FloatingIPs != 0 {
		t.Fatal(quota)
	}
	original := quota.Limit
	quota.Limit.FloatingIPs = 1
	newLimits, _ := json.Marshal(quota.Limit)
	f.request("PUT", f.base()+"quota", f.admin, string(newLimits), 200, nil)
	var oldClient map[string]int
	if err := json.Unmarshal(newLimits, &oldClient); err != nil {
		t.Fatal(err)
	}
	delete(oldClient, "floating_ips")
	legacy, _ := json.Marshal(oldClient)
	f.request("PUT", f.base()+"quota", f.admin, string(legacy), 200, &quota)
	if quota.Limit.FloatingIPs != 1 {
		t.Fatal("old client overwrote floating IP limit", quota)
	}
	responses := make(chan *httptest.ResponseRecorder, 5)
	for range cap(responses) {
		go func() { responses <- f.call("POST", f.base()+"floating-ips", f.admin, "{}") }()
	}
	var allocated domain.Resource
	success := 0
	for range cap(responses) {
		result := <-responses
		switch result.Code {
		case 201:
			success++
			if err := json.Unmarshal(result.Body.Bytes(), &allocated); err != nil {
				t.Fatal(err)
			}
		case 409:
		default:
			t.Fatal(result.Code, result.Body.String())
		}
	}
	if success != 1 {
		t.Fatal("concurrent allocations", success)
	}
	f.request("GET", f.base()+"quota", f.admin, "", 200, &quota)
	if quota.Used.FloatingIPs != 1 {
		t.Fatal(quota)
	}
	original.FloatingIPs = 0
	zero, _ := json.Marshal(original)
	f.request("PUT", f.base()+"quota", f.admin, string(zero), 409, nil)
	var other domain.Project
	f.request("POST", "/v1/projects", f.admin, `{"name":"other"}`, 201, &other)
	f.request("POST", "/v1/projects/"+other.ID+"/floating-ips", f.admin, "{}", 201, nil)
	f.request("DELETE", f.base()+"floating-ips/"+allocated.ID, f.admin, "", 204, nil)
	f.request("PUT", f.base()+"quota", f.admin, string(zero), 200, nil)
	f.request("POST", f.base()+"floating-ips", f.admin, "{}", 409, nil)
}

func TestFloatingIPRequiresOVNServer(t *testing.T) {
	disabled := makeFixture(t)
	disabled.request("POST", disabled.base()+"floating-ips", disabled.admin, "{}", 503, nil)
	f := migrationFixtureWithFabric(t, &testOVN{pool: testPublicPool(t)})
	n := f.create("networks", `{"name":"local","spec":{"network_mode":"nat"}}`)
	f.app.jobs.Reconcile(t.Context())
	spec := f.vm.Spec
	spec.NetworkID = n.ID
	body, _ := json.Marshal(map[string]any{"name": "legacy", "spec": spec})
	vm := f.create("servers", string(body))
	f.app.jobs.Reconcile(t.Context())
	ip := allocateTestIP(t, f)
	f.request("PUT", f.base()+"floating-ips/"+ip.ID+"/binding", f.admin, `{"server_id":"`+vm.ID+`"}`, 409, nil)
	if f.read("networks", n.ID).UplinkIPv4 != "" {
		t.Fatal("reserved uplink on NAT network")
	}
}
