package controlplane

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

// Two independent libvirt namespaces, with the real HTTP, bbolt, scheduler
// and worker layers. Inject failures on either side of the actual handover.
type migrationHosts struct {
	pair
	outcome   string
	transfers int
	lastArgs  []string
	busy      bool
}

func (h *migrationHosts) run(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
	if cmd != "virsh" {
		return h.pair.run(ctx, in, cmd, args...)
	}
	if args[2] == "event" {
		<-ctx.Done()
		return "", ctx.Err()
	}
	src, dst := h.local, h.remote
	if args[1] != domain.LocalURI {
		src, dst = dst, src
		if h.remoteDown {
			return "", errors.New("remote offline")
		}
	}
	last := args[len(args)-1]
	switch args[2] {
	case "dumpxml":
		if slices.Contains(args, "--migratable") {
			return src.definitions["openkvm-"+last], nil
		}
	case "domjobinfo":
		if h.busy {
			return "Job type: 1", nil
		}
		return "Job type: 0", nil
	case "undefine":
		if slices.Contains(args, "--domain") {
			name := "openkvm-" + last
			if h.outcome == "cleanup-busy" {
				return "", errors.New("definition currently locked")
			}
			if src.active[name] {
				return "", errors.New("unsafe removal of live domain")
			}
			delete(src.definitions, name)
			return "", nil
		}
	case "migrate":
		h.transfers++
		h.lastArgs = slices.Clone(args)
		name := "openkvm-" + args[slices.Index(args, "--domain")+1]
		live := slices.Contains(args, "--live")
		if h.outcome == "reject" {
			return "", errors.New("incompatible CPU")
		}
		dst.definitions[name] = src.definitions[name]
		if h.outcome == "partial" {
			return "", errors.New("partial prepare")
		}
		dst.active[name] = live
		src.active[name] = false
		switch h.outcome {
		case "disconnect":
			h.remoteDown = true
			return "", errors.New("connection lost after switchover")
		case "split":
			src.active[name] = true
			return "", errors.New("ambiguous response")
		}
		return "", nil
	}
	return h.pair.run(ctx, in, cmd, args...)
}

type migrationFixture struct {
	*fixture
	hosts   *migrationHosts
	vm, net domain.Resource
	target  domain.Node
	path    string
	driver  *libvirt.Driver
}

func newMigrationFixture(t *testing.T) *migrationFixture {
	return migrationFixtureWithFabric(t, nil)
}

func migrationFixtureWithFabric(t *testing.T, fabric *testOVN) *migrationFixture {
	t.Helper()
	f := makeFixture(t)
	h := &migrationHosts{pair: pair{local: f.host, remote: &testHost{definitions: map[string]string{}, active: map[string]bool{}}}}
	d := libvirt.New(f.dir, h.run)
	if fabric != nil {
		d = libvirt.New(f.dir, fabric.wrap(h.run)).WithOVN("unix:/test/nb").WithFloatingPool(fabric.pool)
	}
	f.app = New(f.app.store, d)
	f.http = f.app.Handler()
	net := f.create("networks", `{"name":"private"}`)
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	f.request("PUT", f.base()+"images/"+img.ID+"/data", f.admin, "boot", 200, nil)
	f.app.jobs.Reconcile(context.Background())
	body, _ := json.Marshal(map[string]any{"name": "vm", "spec": domain.Spec{ImageID: img.ID, NetworkID: net.ID, VCPUs: 2, MemoryMiB: 512, DiskGiB: 1}})
	vm := f.create("servers", string(body))
	f.app.jobs.Reconcile(context.Background())
	var node domain.Node
	f.request("POST", "/v1/nodes", f.admin, `{"name":"other","uri":"`+remoteURI+`"}`, 201, &node)
	return &migrationFixture{fixture: f, hosts: h, vm: vm, net: net, target: node, path: f.base() + "servers/" + vm.ID, driver: d}
}

func (f *migrationFixture) submit(mode, target string, code int) {
	f.t.Helper()
	body, _ := json.Marshal(map[string]string{"mode": mode, "target_node_id": target})
	f.request("POST", f.path+"/migrations", f.admin, string(body), code, nil)
}
func (f *migrationFixture) check(stage, owner string) {
	f.t.Helper()
	r := f.read("servers", f.vm.ID)
	if r.Migration == nil || r.Migration.Stage != stage || r.NodeID != owner {
		f.t.Fatalf("unexpected result %+v / %+v", r, r.Migration)
	}
	if (stage == domain.MigrationSucceeded || stage == domain.MigrationRolledBack) && (r.Phase != domain.PhaseReady || r.Migrating() || r.Migration.FinishedAt == nil) {
		f.t.Fatal("unfinished result", r)
	}
	if _, err := os.Stat(filepath.Join(f.dir, r.ID+".qcow2")); err != nil {
		f.t.Fatal("lost shared root disk", err)
	}
}

func TestMigrationRoundTrip(t *testing.T) {
	f := newMigrationFixture(t)
	f.submit("cold", f.target.ID, 409)
	f.submit("live", domain.LocalNode, 409)
	f.submit("live", f.target.ID, 202)
	f.request("DELETE", f.path, f.admin, "", 409, nil)
	f.request("POST", f.path+"/actions/stop", f.admin, "", 409, nil)
	f.submit("live", f.target.ID, 409)
	for _, id := range []string{domain.LocalNode, f.target.ID} {
		var n domain.NodeView
		f.request("GET", "/v1/nodes/"+id, f.admin, "", 200, &n)
		if n.Reserved.VCPUs != 2 {
			t.Fatal("missing reservation", n)
		}
	}
	f.app.jobs.Reconcile(context.Background())
	f.check(domain.MigrationSucceeded, f.target.ID)
	args := f.hosts.lastArgs
	if !slices.Contains(args, "--live") || !slices.Contains(args, "--persistent") || slices.Contains(args, "--unsafe") || slices.Contains(args, "--undefinesource") || args[len(args)-1] != remoteURI+"?no_tty=1" {
		t.Fatal(args)
	}
	name := "openkvm-" + f.vm.ID
	if _, ok := f.hosts.local.definitions[name]; ok || !f.hosts.remote.active[name] {
		t.Fatal("live handover not finalized")
	}
	f.request("POST", f.path+"/actions/shutdown", f.admin, "", 202, nil)
	f.submit("cold", domain.LocalNode, 202)
	f.app.jobs.Reconcile(context.Background())
	f.check(domain.MigrationSucceeded, domain.LocalNode)
	args = f.hosts.lastArgs
	if !slices.Contains(args, "--offline") || args[len(args)-1] != domain.LocalURI || f.hosts.local.active[name] {
		t.Fatal("cold handover changed guest power", args)
	}
	if _, ok := f.hosts.local.definitions[name]; !ok {
		t.Fatal("lost persistent definition")
	}
	if _, ok := f.hosts.remote.definitions[name]; ok {
		t.Fatal("old definition still present")
	}
	var n domain.NodeView
	f.request("GET", "/v1/nodes/"+f.target.ID, f.admin, "", 200, &n)
	if n.Reserved.VCPUs != 0 {
		t.Fatal("reservation leaked", n)
	}
}

func TestMigrationRecovery(t *testing.T) {
	for _, tc := range []struct{ mode, outcome, stage string }{
		{"live", "reject", domain.MigrationRolledBack},
		{"cold", "partial", domain.MigrationRolledBack},
		{"live", "partial", domain.MigrationRolledBack},
		{"live", "disconnect", domain.MigrationTransferring},
		{"live", "split", domain.MigrationTransferring},
	} {
		t.Run(tc.mode+"-"+tc.outcome, func(t *testing.T) {
			f := newMigrationFixture(t)
			f.hosts.outcome = tc.outcome
			if tc.mode == "cold" {
				f.request("POST", f.path+"/actions/shutdown", f.admin, "", 202, nil)
			}
			f.submit(tc.mode, f.target.ID, 202)
			f.app.jobs.Reconcile(context.Background())
			f.check(tc.stage, domain.LocalNode)
			name := "openkvm-" + f.vm.ID
			if tc.stage == domain.MigrationRolledBack {
				if _, ok := f.hosts.remote.definitions[name]; ok {
					t.Fatal("unexpected destination definition")
				}
				if f.hosts.local.active[name] != (tc.mode == "live") {
					t.Fatal("source power changed on rollback")
				}
				return
			}
			f.request("DELETE", f.path, f.admin, "", 409, nil)
			f.app.store.Close()
			db, err := f.openStore()
			if err != nil {
				t.Fatal(err)
			}
			f.app = New(db, f.driver)
			f.http = f.app.Handler()
			f.hosts.remoteDown = false
			if tc.outcome == "split" {
				f.app.jobs.Reconcile(context.Background())
				f.check(domain.MigrationTransferring, domain.LocalNode)
				if !f.hosts.local.active[name] || !f.hosts.remote.active[name] {
					t.Fatal("split-brain cleanup was destructive")
				}
				// Operator has established a single writer at the destination.
				f.hosts.local.active[name] = false
			}
			f.hosts.busy = true
			f.app.jobs.Reconcile(context.Background())
			f.check(domain.MigrationTransferring, domain.LocalNode)
			f.hosts.busy = false
			f.app.jobs.Reconcile(context.Background())
			f.check(domain.MigrationSucceeded, f.target.ID)
			if f.hosts.transfers != 1 {
				t.Fatal("replayed an already issued migration")
			}
		})
	}
}

func TestInterruptedColdCommit(t *testing.T) {
	f := newMigrationFixture(t)
	f.request("POST", f.path+"/actions/shutdown", f.admin, "", 202, nil)
	f.hosts.outcome = "cleanup-busy"
	f.submit("cold", f.target.ID, 202)
	f.app.jobs.Reconcile(context.Background())
	f.check(domain.MigrationCommitting, domain.LocalNode)
	f.app.store.Close()
	db, err := f.openStore()
	if err != nil {
		t.Fatal(err)
	}
	f.app = New(db, f.driver)
	f.http = f.app.Handler()
	f.hosts.outcome = ""
	f.app.jobs.Reconcile(context.Background())
	f.check(domain.MigrationSucceeded, f.target.ID)
	if f.hosts.transfers != 1 || f.hosts.remote.active["openkvm-"+f.vm.ID] {
		t.Fatal("repeated transfer or started cold guest")
	}
}

func TestMigrationAdmissionAndDrain(t *testing.T) {
	f := newMigrationFixture(t)
	body, _ := json.Marshal(map[string]string{"mode": "live", "target_node_id": f.target.ID})
	f.request("POST", f.path+"/migrations", "", string(body), 401, nil)
	f.request("POST", "/v1/users", f.admin, `{"name":"outsider","password":"test-password-456"}`, 201, nil)
	f.request("POST", f.path+"/migrations", f.login("outsider", "test-password-456"), string(body), 404, nil)
	f.submit("unknown", f.target.ID, 400)
	f.submit("live", "unregistered", 404)
	np := "/v1/nodes/" + f.target.ID
	f.request("PATCH", np, f.admin, `{"enabled":false}`, 200, nil)
	f.submit("live", f.target.ID, 409)
	f.request("PATCH", np, f.admin, `{"enabled":true}`, 200, nil)
	f.submit("live", f.target.ID, 202)
	// Make the target the only candidate. Its two cores are already promised
	// to the incoming VM, although libvirt has not created a destination yet.
	f.request("PATCH", "/v1/nodes/local", f.admin, `{"enabled":false}`, 200, nil)
	server, _ := json.Marshal(map[string]any{"name": "competitor", "spec": f.vm.Spec})
	f.request("POST", f.base()+"servers", f.admin, string(server), 409, nil)
	f.request("PATCH", np, f.admin, `{"enabled":false}`, 200, nil)
	f.app.jobs.Reconcile(context.Background())
	f.check(domain.MigrationRolledBack, domain.LocalNode)
	if f.hosts.transfers != 0 {
		t.Fatal("dispatched after target was drained")
	}
	f.request("PATCH", np, f.admin, `{"enabled":true}`, 200, nil)
	f.request("POST", f.base()+"servers", f.admin, string(server), 202, nil)
	f.submit("live", f.target.ID, 409)
}

func TestDeletePreservesDomainAndStorageOnIdentityConflict(t *testing.T) {
	for _, scenario := range []string{"renamed", "name-reused"} {
		t.Run(scenario, func(t *testing.T) {
			f := newMigrationFixture(t)
			h := f.hosts.local
			name := "openkvm-" + f.vm.ID
			original := h.definitions[name]
			key := name
			if scenario == "renamed" {
				key = "operator-renamed"
				delete(h.definitions, name)
				delete(h.active, name)
				h.definitions[key] = strings.Replace(original, "<name>"+name+"</name>", "<name>"+key+"</name>", 1)
			} else {
				h.definitions[name] = strings.Replace(original, "<uuid>"+f.vm.ID+"</uuid>", "<uuid>"+domain.NewID()+"</uuid>", 1)
			}
			h.active[key] = true
			f.request("DELETE", f.path, f.admin, "", 202, nil)
			f.app.jobs.Reconcile(t.Context())
			vm := f.read("servers", f.vm.ID)
			if vm.Phase != domain.PhaseError || vm.Operation != domain.OperationDelete || !h.active[key] || h.definitions[key] == "" {
				t.Fatal("conflicting domain was removed or stopped", vm)
			}
			if data, err := os.ReadFile(filepath.Join(f.dir, vm.ID+".qcow2")); err != nil || string(data) != "test disk" {
				t.Fatal("system disk changed during rejected deletion", err)
			}
			delete(h.definitions, key)
			delete(h.active, key)
			h.definitions[name], h.active[name] = original, true
			f.request("POST", f.path+"/actions/retry", f.admin, "", 202, nil)
			f.app.jobs.Reconcile(t.Context())
			f.request("GET", f.path, f.admin, "", 404, nil)
			if _, err := os.Stat(filepath.Join(f.dir, vm.ID+".qcow2")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("corrected domain's disk remains after retry", err)
			}
		})
	}
}

func TestMigrationRejectsDuplicateThirdChassis(t *testing.T) {
	fabric := &testOVN{}
	f := migrationFixtureWithFabric(t, fabric)
	const thirdURI = "qemu+ssh://operator@compute-c/system"
	chassis := "compute-c"
	peerReachable := true
	duplicateDuringPrepare := false
	fabricRun := fabric.wrap(f.hosts.run)
	run := func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
		if cmd == "ssh" && slices.Contains(args, "compute-c") {
			if !peerReachable {
				return "", errors.New("SSH connection failed")
			}
			if strings.Contains(args[len(args)-1], "external_ids:system-id") {
				return chassis, nil
			}
		}
		if cmd == "virsh" {
			if args[1] == thirdURI+"?no_tty=1" {
				if args[2] == "capabilities" {
					return testCapabilities("cccccccc-0000-4000-8000-000000000003"), nil
				}
				return f.hosts.remote.run(ctx, in, cmd, args...)
			}
			if duplicateDuringPrepare && args[1] == remoteURI+"?no_tty=1" && args[2] == "net-start" {
				chassis = "compute-b"
			}
		}
		return fabricRun(ctx, in, cmd, args...)
	}
	f.app = New(f.app.store, libvirt.New(f.dir, run).WithOVN("unix:/test/nb"))
	f.http = f.app.Handler()
	var third domain.Node
	f.request("POST", "/v1/nodes", f.admin, `{"name":"third","uri":"`+thirdURI+`"}`, 201, &third)
	f.request("PATCH", "/v1/nodes/"+third.ID, f.admin, `{"enabled":false}`, 200, nil)

	peerReachable = false
	f.submit("live", f.target.ID, 503)
	peerReachable = true
	chassis = "compute-b"
	f.submit("live", f.target.ID, 409)
	if vm := f.read("servers", f.vm.ID); vm.Migration != nil || vm.Phase != domain.PhaseReady {
		t.Fatal("admitted a migration to an ambiguous chassis", vm)
	}
	for _, duringPrepare := range []bool{false, true} {
		chassis = "compute-c"
		f.submit("live", f.target.ID, 202)
		if duringPrepare {
			duplicateDuringPrepare = true
		} else {
			chassis = "compute-b"
		}
		before := len(fabric.bindings)
		f.app.jobs.Reconcile(t.Context())
		f.check(domain.MigrationRolledBack, domain.LocalNode)
		if len(fabric.bindings) != before || f.hosts.transfers != 0 || !f.hosts.local.active["openkvm-"+f.vm.ID] {
			t.Fatal("migration changed the port or guest despite duplicate chassis", duringPrepare)
		}
	}
}
