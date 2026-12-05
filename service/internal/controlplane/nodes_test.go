package controlplane

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"sync"
	"testing"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

const remoteURI = "qemu+ssh://operator@compute-b/system"

type pair struct {
	local, remote *testHost
	remoteDown    bool
	shareMissing  bool
}

func (p *pair) run(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
	if cmd == "ssh" {
		if p.shareMissing {
			return "", errors.New("shared path missing")
		}
		return "", nil
	}
	if cmd != "virsh" || args[1] == domain.LocalURI {
		return p.local.run(ctx, in, cmd, args...)
	}
	if args[1] != remoteURI+"?no_tty=1" {
		return "", errors.New("unexpected libvirt URI")
	}
	if p.remoteDown {
		return "", errors.New("node offline")
	}
	switch args[2] {
	case "capabilities":
		return testCapabilities("bbbbbbbb-0000-4000-8000-000000000002"), nil
	case "nodeinfo":
		return "CPU(s): 2\nMemory size: 16777216 KiB", nil
	case "nodememstats":
		return "free: 14680064 KiB", nil
	}
	return p.remote.run(ctx, in, cmd, args...)
}

func TestTwoNodeLifecycle(t *testing.T) {
	f := makeFixture(t)
	hosts := &pair{local: f.host, remote: &testHost{definitions: map[string]string{}, active: map[string]bool{}}}
	driver := libvirt.New(f.dir, hosts.run)
	f.app = New(f.app.store, driver)
	f.http = f.app.Handler()
	// This network already exists on the original local host.
	network := f.create("networks", `{"name":"private"}`)
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	f.request("PUT", f.base()+"images/"+img.ID+"/data", f.admin, "boot", 200, nil)
	f.app.jobs.Reconcile(context.Background())

	reg := `{"name":"compute-b","uri":"` + remoteURI + `"}`
	f.request("GET", "/v1/nodes", "", "", 401, nil)
	f.request("POST", "/v1/users", f.admin, `{"name":"guest","password":"secure-password"}`, 201, nil)
	member := f.login("guest", "secure-password")
	f.request("POST", "/v1/nodes", member, reg, 403, nil)
	f.request("GET", "/v1/nodes", member, "", 403, nil)
	hosts.shareMissing = true
	f.request("POST", "/v1/nodes", f.admin, reg, 422, nil)
	hosts.shareMissing = false
	var remote domain.Node
	f.request("POST", "/v1/nodes", f.admin, reg, 201, &remote)
	f.request("POST", "/v1/nodes", f.admin, reg, 409, nil)
	body, _ := json.Marshal(map[string]any{"name": "vm", "spec": domain.Spec{ImageID: img.ID, NetworkID: network.ID, DiskGiB: 1, MemoryMiB: 512, VCPUs: 2}})
	vm := f.create("servers", string(body))
	if vm.NodeID != remote.ID {
		t.Fatalf("selected %q, want remote %q", vm.NodeID, remote.ID)
	}
	if !slices.Contains(f.read("networks", network.ID).NetworkHosts(), remote.ID) {
		t.Fatal("missing durable network replica")
	}
	path := f.base() + "servers/" + vm.ID
	nodePath := "/v1/nodes/" + remote.ID
	var view domain.NodeView
	f.request("GET", nodePath, f.admin, "", 200, &view)
	if !view.Online || view.Reserved.VCPUs != 2 || view.Available.VCPUs != 0 {
		t.Fatalf("unexpected reservation: %+v", view)
	}
	f.request("PATCH", nodePath, f.admin, `{"enabled":false}`, 200, nil)
	f.request("DELETE", nodePath, f.admin, "", 409, nil)

	// Reopen the real database before dispatching the pending remote create.
	f.app.store.Close()
	metadata, e := f.openStore()
	if e != nil {
		t.Fatal(e)
	}
	f.app = New(metadata, driver)
	f.http = f.app.Handler()
	if e = f.app.Initialize("admin", "", BootstrapAdmin); e != nil {
		t.Fatal(e)
	}
	ctx := context.Background()
	hosts.remoteDown = true
	f.app.jobs.Reconcile(ctx)
	if f.read("servers", vm.ID).Phase != domain.PhaseError || hosts.local.active["openkvm-"+vm.ID] {
		t.Fatal("offline assignment was lost")
	}
	f.request("GET", nodePath, f.admin, "", 200, &view)
	if view.Online || view.Available.VCPUs != 0 || view.Reserved.VCPUs != 2 {
		t.Fatal(view)
	}
	hosts.remoteDown = false
	f.request("POST", path+"/actions/retry", f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	if !hosts.remote.active["openkvm-"+vm.ID] || !hosts.remote.active["openkvm-"+network.ID] || hosts.local.active["openkvm-"+vm.ID] {
		t.Fatal("VM and network were not provisioned on the assigned node")
	}
	var power struct {
		State string `json:"power_state"`
	}
	f.request("GET", path+"/runtime", f.admin, "", 200, &power)
	if power.State != "running" {
		t.Fatal(power)
	}
	f.request("POST", path+"/actions/shutdown", f.admin, "", 202, nil)
	if hosts.remote.active["openkvm-"+vm.ID] {
		t.Fatal("shutdown went to wrong node")
	}
	vol := f.create("volumes", `{"name":"data","spec":{"disk_gib":1}}`)
	f.app.jobs.Reconcile(ctx)
	f.request("PUT", path+"/volumes/"+vol.ID, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	if !slices.Contains(f.read("servers", vm.ID).Spec.VolumeIDs, vol.ID) {
		t.Fatal("remote attach failed")
	}
	var snap domain.Resource
	f.request("POST", path+"/snapshots", f.admin, `{"name":"copy"}`, 202, &snap)
	if snap.NodeID != remote.ID {
		t.Fatal("snapshot lost source host")
	}
	f.request("DELETE", f.base()+"images/"+snap.ID, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	f.request("DELETE", path, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	if _, exists := hosts.remote.definitions["openkvm-"+vm.ID]; exists {
		t.Fatal("remote domain still defined")
	}
	f.request("GET", nodePath, f.admin, "", 200, &view)
	if view.Reserved.VCPUs != 0 || view.Available.VCPUs != 2 {
		t.Fatal("reservation not released", view)
	}
	f.request("DELETE", f.base()+"networks/"+network.ID, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	if len(hosts.remote.definitions) != 0 || len(hosts.local.definitions) != 0 {
		t.Fatal("network replica leaked")
	}
	f.request("DELETE", nodePath, f.admin, "", 204, nil)
}

func TestConcurrentNodeReservations(t *testing.T) {
	f := makeFixture(t)
	net := f.create("networks", `{"name":"private"}`)
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	f.request("PUT", f.base()+"images/"+img.ID+"/data", f.admin, "boot", 200, nil)
	f.app.jobs.Reconcile(context.Background())
	body, _ := json.Marshal(map[string]any{"name": "request", "spec": domain.Spec{ImageID: img.ID, NetworkID: net.ID, VCPUs: 8, MemoryMiB: 512, DiskGiB: 1}})
	codes := make(chan int, 5)
	var wg sync.WaitGroup
	for range cap(codes) {
		wg.Add(1)
		go func() { defer wg.Done(); codes <- f.call("POST", f.base()+"servers", f.admin, string(body)).Code }()
	}
	wg.Wait()
	close(codes)
	accepted := 0
	for code := range codes {
		switch code {
		case http.StatusAccepted:
			accepted++
		case http.StatusConflict:
		default:
			t.Fatal(code)
		}
	}
	if accepted != 1 {
		t.Fatalf("%d accepted on an 8-vCPU host", accepted)
	}
}
