package controlplane

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

type retirementHost struct {
	*pair
	failUndefine string
	onUndefine   func(string)
}

func (h *retirementHost) run(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
	if cmd != "virsh" || args[1] == domain.LocalURI || h.remoteDown {
		return h.pair.run(ctx, in, cmd, args...)
	}
	op, id := args[2], args[len(args)-1]
	name := "openkvm-" + id
	switch {
	case op == "net-list" && slices.Contains(args, "--uuid"):
		var ids []string
		for name, definition := range h.remote.definitions {
			if strings.Contains(definition, "<network>") && (slices.Contains(args, "--all") || h.remote.active[name]) {
				ids = append(ids, strings.TrimPrefix(name, "openkvm-"))
			}
		}
		return strings.Join(ids, "\n"), nil
	case op == "net-dumpxml":
		return h.remote.definitions[name], nil
	case op == "net-destroy":
		h.remote.active[name] = false
		return "", nil
	case op == "net-undefine":
		if h.onUndefine != nil {
			h.onUndefine(id)
		}
		if id == h.failUndefine {
			return "", errors.New("unable to remove persistent definition")
		}
		delete(h.remote.definitions, name)
		return "", nil
	}
	return h.pair.run(ctx, in, cmd, args...)
}

func TestRetireNodeKeepsProjectNetworksAndResumesPartialCleanup(t *testing.T) {
	f := makeFixture(t)
	h := &retirementHost{pair: &pair{local: f.host, remote: &testHost{definitions: map[string]string{}, active: map[string]bool{}}}}
	driver := libvirt.New(f.dir, h.run)
	f.app = New(f.app.store, driver)
	f.http = f.app.Handler()
	var n domain.Node
	f.request("POST", "/v1/nodes", f.admin, `{"name":"compute-b","uri":"`+remoteURI+`"}`, 201, &n)
	path := "/v1/nodes/" + n.ID
	ctx := context.Background()
	a := f.create("networks", `{"name":"application"}`)
	b := f.create("networks", `{"name":"management"}`)
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	f.request("PUT", f.base()+"images/"+img.ID+"/data", f.admin, "boot", 200, nil)
	f.app.jobs.Reconcile(ctx)
	if a.NodeID != n.ID || b.NodeID != n.ID {
		t.Fatal("expected both networks on remote host")
	}
	if b.ID < a.ID {
		a, b = b, a
	}
	h.failUndefine = b.ID
	started, release := make(chan struct{}), make(chan struct{})
	h.onUndefine = func(id string) {
		if id == a.ID {
			close(started)
			<-release
		}
	}
	done := make(chan int, 1)
	go func() { done <- f.call("DELETE", path, f.admin, "").Code }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("retirement did not start")
	}
	// A concurrent create must skip the draining node and its new local
	// replica must survive the retirement commit.
	body, _ := json.Marshal(map[string]any{"name": "service", "spec": domain.Spec{ImageID: img.ID, NetworkID: a.ID, VCPUs: 1, MemoryMiB: 128, DiskGiB: 1}})
	response := f.call("POST", f.base()+"servers", f.admin, string(body))
	close(release)
	if code := <-done; code != http.StatusServiceUnavailable {
		t.Fatalf("cleanup failure returned %d", code)
	}
	var vm domain.Resource
	if response.Code != 202 || json.Unmarshal(response.Body.Bytes(), &vm) != nil || vm.Owner() != domain.LocalNode {
		t.Fatal("new VM did not avoid retiring node", response.Body)
	}
	if net := f.read("networks", a.ID); net.NodeID != domain.LocalNode || !slices.Equal(net.NetworkNodes, []string{domain.LocalNode}) {
		t.Fatal("concurrent replica was lost", net)
	}
	if net := f.read("networks", b.ID); !slices.Contains(net.NetworkNodes, n.ID) {
		t.Fatal("failed removal lost its durable reference", net)
	}
	h.onUndefine = nil
	h.remoteDown = true
	f.request("DELETE", path, f.admin, "", 503, nil)
	var view domain.NodeView
	f.request("GET", path, f.admin, "", 200, &view)
	if view.Enabled || view.Online {
		t.Fatal("failed retirement reopened scheduling", view)
	}
	h.remoteDown, h.failUndefine = false, ""
	reopen := func() {
		if err := f.app.store.Close(); err != nil {
			t.Fatal(err)
		}
		db, err := f.openStore()
		if err != nil {
			t.Fatal(err)
		}
		f.app = New(db, driver)
		f.http = f.app.Handler()
		if err := f.app.Initialize("admin", "", BootstrapAdmin); err != nil {
			t.Fatal(err)
		}
	}
	reopen()
	f.request("DELETE", path, f.admin, "", 204, nil)
	f.request("GET", path, f.admin, "", 404, nil)
	reopen()
	f.app.jobs.Reconcile(ctx)
	if len(h.remote.definitions) != 0 || !h.local.active["openkvm-"+a.ID] || !h.local.active["openkvm-"+vm.ID] {
		t.Fatal("cleanup affected the wrong host or left replicas behind")
	}
	if net := f.read("networks", b.ID); net.Phase != domain.PhaseReady || net.NodeID != "" || net.NetworkHosts() == nil || len(net.NetworkHosts()) != 0 {
		t.Fatal("restart resurrected retired network replica", net)
	}
	body, _ = json.Marshal(map[string]any{"name": "recreate", "spec": domain.Spec{ImageID: img.ID, NetworkID: b.ID, VCPUs: 1, MemoryMiB: 128, DiskGiB: 1}})
	f.create("servers", string(body))
	f.app.jobs.Reconcile(ctx)
	if net := f.read("networks", b.ID); net.NodeID != domain.LocalNode || !slices.Equal(net.NetworkNodes, []string{domain.LocalNode}) || !h.local.active["openkvm-"+b.ID] {
		t.Fatal("network without replicas could not be used", net)
	}
}

func TestRetireNodeSerializesReenableWithHostRemoval(t *testing.T) {
	f := makeFixture(t)
	h := &retirementHost{pair: &pair{local: f.host, remote: &testHost{definitions: map[string]string{}, active: map[string]bool{}}}}
	f.app = New(f.app.store, libvirt.New(f.dir, h.run))
	f.http = f.app.Handler()
	var n domain.Node
	f.request("POST", "/v1/nodes", f.admin, `{"name":"compute-b","uri":"`+remoteURI+`"}`, 201, &n)
	path := "/v1/nodes/" + n.ID
	net := f.create("networks", `{"name":"private"}`)
	f.app.jobs.Reconcile(t.Context())
	started, release := make(chan struct{}), make(chan struct{})
	h.failUndefine = net.ID
	h.onUndefine = func(string) { close(started); <-release }
	deleted := make(chan int, 1)
	go func() { deleted <- f.call("DELETE", path, f.admin, "").Code }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		close(release)
		t.Fatal("retirement did not start")
	}
	patchStarted := make(chan struct{})
	patched := make(chan int, 1)
	go func() {
		close(patchStarted)
		patched <- f.call("PATCH", path, f.admin, `{"enabled":true}`).Code
	}()
	<-patchStarted
	select {
	case code := <-patched:
		close(release)
		<-deleted
		t.Fatalf("PATCH finished during replica cleanup: %d", code)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	if code := <-deleted; code != 503 {
		t.Fatalf("expected cleanup failure, got %d", code)
	}
	if code := <-patched; code != 200 {
		t.Fatalf("failed to re-enable after cleanup stopped: %d", code)
	}
	var v domain.NodeView
	f.request("GET", path, f.admin, "", 200, &v)
	if !v.Enabled || !slices.Contains(f.read("networks", net.ID).NetworkHosts(), n.ID) {
		t.Fatal("failed cleanup lost the replica or prevented cancellation")
	}
}
