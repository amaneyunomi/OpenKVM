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

// Only the host command boundary is simulated. Logical forwarding and the
// database transactions issued to OVN are exercised in the Linux driver test.
type testOVN struct {
	pool             *domain.FloatingPool
	failWithdraw     bool
	natWrites        int
	bindings         []string
	failPin          bool
	delayInstall     bool
	incomingPort     string
	incomingError    error
	failMembership   bool
	guardInstalled   bool
	failGuardRemoval bool
	failGuardCheck   bool
	failPacingClean  bool
	pacingCleanCalls int
}

func (o *testOVN) wrap(next libvirt.Runner) libvirt.Runner {
	return func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
		name, words, chassis := cmd, args, "compute-a"
		if cmd == "ssh" {
			remote := strings.Fields(args[len(args)-1])
			name, words, chassis = remote[0], remote[1:], "compute-b"
		}
		switch name {
		case "/usr/local/lib/openkvm/udp-recovery/node-helper":
			if chassis != "compute-b" || words[0] != "clean" {
				return "", errors.New("unexpected pacing action")
			}
			o.pacingCleanCalls++
			if o.failPacingClean {
				return "", errors.New("pacing cleanup pending")
			}
			return "", nil
		case "ip":
			return "[]", nil
		case "nft":
			// The preconnected writer receives either the early handover
			// command or EOF when this fixture falls back to RARP.
			if chassis != "compute-b" {
				return "", errors.New("unexpected handover host")
			}
			if words[0] == "-f" {
				rules, err := io.ReadAll(in)
				if err != nil || !strings.HasPrefix(string(rules), "create table ") {
					return "", err
				}
			}
			if o.failGuardCheck && slices.Contains(words, "--check") {
				return "", errors.New("netdev hooks unavailable")
			}
			if words[0] == "destroy" {
				if o.failGuardRemoval {
					return "", errors.New("cannot remove handover rules")
				}
				o.guardInstalled = false
			} else if !slices.Contains(words, "--check") {
				o.guardInstalled = true
			}
			return "", nil
		case "ovn-appctl":
			return "connected", nil
		case "ovs-vsctl":
			switch {
			case slices.Contains(words, "Interface"):
				if !slices.Contains(words, "external_ids:ovn-installed=true") {
					if chassis == "compute-b" {
						return o.incomingPort, o.incomingError
					}
					return "", nil
				}
				if o.delayInstall && chassis == "compute-b" {
					return "", nil
				}
				return "vnet0", nil
			case slices.Contains(words, "external_ids:system-id"):
				return chassis, nil
			}
			return "", nil
		case "ovn-nbctl":
			if slices.Contains(args, "lr-nat-add") {
				o.natWrites++
			}
			if o.failWithdraw && slices.Contains(args, "--wait=hv") {
				return "", errors.New("gateway has not acknowledged withdrawal")
			}
			if o.failMembership && slices.Contains(args, "--id=@vif") {
				return "", errors.New("membership transaction unavailable")
			}
			if slices.Contains(args, "find") {
				return "f1d31412-b13c-472c-9963-c3ca4a9ed0ca", nil
			}
			if i := slices.Index(args, "lsp-set-options"); i >= 0 {
				end := args[i+2:]
				if j := slices.Index(end, "--"); j >= 0 {
					end = end[:j]
				}
				options := strings.Join(end, " ")
				if o.failPin && options == "requested-chassis=compute-b" {
					return "", errors.New("northbound unavailable")
				}
				o.bindings = append(o.bindings, options)
			}
			return "", nil
		}
		return next(ctx, in, cmd, args...)
	}
}

func TestOVNMigrationRecovery(t *testing.T) {
	for _, scenario := range []string{"live", "cold", "rollback", "binding-retry", "flows-retry", "guard-removal-retry"} {
		t.Run(scenario, func(t *testing.T) {
			fabric := &testOVN{pool: testPublicPool(t)}
			f := migrationFixtureWithFabric(t, fabric)
			public := allocateTestIP(t, f)
			f.request("PUT", f.base()+"floating-ips/"+public.ID+"/binding", f.admin, `{"server_id":"`+f.vm.ID+`"}`, 202, nil)
			group := f.create("security-groups", `{"name":"web","spec":{"rules":[{"direction":"ingress","protocol":"tcp","port_min":443,"port_max":443}]}}`)
			f.app.jobs.Reconcile(t.Context())
			binding := `{"security_group_ids":["` + group.ID + `"]}`
			f.request("PUT", f.path+"/security-groups", f.admin, binding, 202, nil)
			f.app.jobs.Reconcile(t.Context())
			initial := f.vm.Port
			if initial == nil || initial.IPv4 != "10.96.0.10" || initial.Chassis != "compute-a" || f.net.Spec.NetworkMode != domain.NetworkOVN {
				t.Fatalf("unexpected network or port: %+v, %+v", f.net, initial)
			}
			def := f.hosts.local.definitions["openkvm-"+f.vm.ID]
			if !strings.Contains(def, initial.MAC) || !strings.Contains(def, `interfaceid="`+f.vm.ID+`"`) {
				t.Fatal(def)
			}
			mode := domain.MigrationLive
			switch scenario {
			case "cold":
				mode = domain.MigrationCold
				f.request("POST", f.path+"/actions/shutdown", f.admin, "", 202, nil)
			case "rollback":
				f.hosts.outcome = "reject"
			case "binding-retry":
				fabric.failPin = true
			case "flows-retry":
				fabric.delayInstall = true
			case "guard-removal-retry":
				fabric.failGuardRemoval = true
			}
			f.submit(mode, f.target.ID, 202)
			f.request("PUT", f.path+"/security-groups", f.admin, `{"security_group_ids":[]}`, 409, nil)
			f.app.jobs.Reconcile(t.Context())
			prepared := "requested-chassis=compute-a,compute-b"
			if !slices.Contains(fabric.bindings, prepared) {
				t.Fatal(fabric.bindings)
			}
			if fabric.failPin || fabric.delayInstall || fabric.failGuardRemoval {
				f.check(domain.MigrationCommitting, domain.LocalNode)
				if !fabric.guardInstalled || !f.read("servers", f.vm.ID).Migration.UDPGuard {
					t.Fatal("lost handover state before ownership/cleanup was confirmed")
				}
				for _, node := range []string{domain.LocalNode, f.target.ID} {
					var view domain.NodeView
					f.request("GET", "/v1/nodes/"+node, f.admin, "", 200, &view)
					if view.Reserved.VCPUs != 2 {
						t.Fatal("lost reservation", view)
					}
				}
				f.app.store.Close()
				db, err := f.openStore()
				if err != nil {
					t.Fatal(err)
				}
				f.app = New(db, f.driver)
				f.http = f.app.Handler()
				fabric.failPin = false
				fabric.delayInstall = false
				fabric.failGuardRemoval = false
				f.app.jobs.Reconcile(t.Context())
			}
			chassis := "compute-b"
			if scenario == "rollback" {
				chassis = "compute-a"
				f.check(domain.MigrationRolledBack, domain.LocalNode)
			} else {
				f.check(domain.MigrationSucceeded, f.target.ID)
			}
			moved := f.read("servers", f.vm.ID)
			if fabric.guardInstalled || moved.Migration.UDPGuard || slices.Contains(f.hosts.lastArgs, "--xml") != (mode == domain.MigrationLive) {
				t.Fatalf("incorrect handover lifecycle: %+v, %v", moved.Migration, f.hosts.lastArgs)
			}
			after := f.read("floating-ips", public.ID)
			if after.Phase != domain.PhaseReady || after.FloatingIP.ServerID != moved.ID || after.FloatingIP.Address != public.FloatingIP.Address || fabric.natWrites != 1 {
				t.Fatalf("floating IP changed during migration: %+v", after)
			}
			if !slices.Equal(moved.Spec.SecurityGroupIDs, []string{group.ID}) {
				t.Fatal("lost security group on migration", moved)
			}
			port := moved.Port
			if f.hosts.transfers != 1 || port == nil || port.MAC != initial.MAC || port.IPv4 != initial.IPv4 || port.Chassis != chassis || fabric.bindings[len(fabric.bindings)-1] != "requested-chassis="+chassis {
				t.Fatalf("unexpected port after migration: %+v, %v", port, fabric.bindings)
			}
		})
	}
}

func TestRecoveryCleanupUsesPersistedMigrationFlag(t *testing.T) {
	fabric := &testOVN{failPin: true}
	f := migrationFixtureWithFabric(t, fabric)
	f.submit(domain.MigrationLive, f.target.ID, 202)
	f.app.jobs.Reconcile(t.Context())
	f.check(domain.MigrationCommitting, domain.LocalNode)
	// A controller resumed with pacing disabled still owns the IFB from
	// the previous process. Keep reservations until its cleanup succeeds.
	err := f.app.store.Update(func(st *domain.State) error {
		vm := st.Resources[f.vm.ID]
		vm.Migration.UDPRecovery = true
		st.Resources[vm.ID] = vm
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	fabric.failPin, fabric.failPacingClean = false, true
	f.app.jobs.Reconcile(t.Context())
	f.check(domain.MigrationCommitting, domain.LocalNode)
	if !fabric.guardInstalled || !f.read("servers", f.vm.ID).Migration.UDPRecovery {
		t.Fatal("forgot unfinished recovery cleanup")
	}
	fabric.failPacingClean = false
	f.app.jobs.Reconcile(t.Context())
	f.check(domain.MigrationSucceeded, f.target.ID)
	if fabric.pacingCleanCalls != 2 || f.read("servers", f.vm.ID).Migration.UDPRecovery {
		t.Fatal("incorrect recovery cleanup reconciliation")
	}
}

func TestLiveMigrationRequiresUnusedIncomingPort(t *testing.T) {
	for _, tc := range []struct {
		name    string
		port    string
		err     error
		noHooks bool
	}{
		{name: "stale interface", port: "vnet7"},
		{name: "destination OVS unavailable", err: errors.New("database unavailable")},
		{name: "UDP handover unsupported", noHooks: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fabric := &testOVN{incomingPort: tc.port, incomingError: tc.err, failGuardCheck: tc.noHooks}
			f := migrationFixtureWithFabric(t, fabric)
			bindings := slices.Clone(fabric.bindings)
			f.submit(domain.MigrationLive, f.target.ID, 202)
			f.app.jobs.Reconcile(t.Context())
			f.check(domain.MigrationRolledBack, domain.LocalNode)
			if f.hosts.transfers != 0 || !slices.Equal(bindings, fabric.bindings) {
				t.Fatal("modified guest or port before verifying the destination")
			}
		})
	}
}

func TestOVNNetworkAdmission(t *testing.T) {
	f := makeFixture(t)
	f.request("POST", f.base()+"networks", f.admin, `{"name":"test","spec":{"network_mode":"ovn"}}`, 503, nil)
	o := &testOVN{}
	f.app = New(f.app.store, libvirt.New(f.dir, o.wrap(f.host.run)).WithOVN("unix:/test/nb"))
	f.http = f.app.Handler()
	nat := f.create("networks", `{"name":"private","spec":{"network_mode":"nat"}}`)
	if nat.UsesOVN() {
		t.Fatal(nat)
	}
	var p domain.Project
	f.request("POST", "/v1/projects", f.admin, `{"name":"second"}`, 201, &p)
	var foreign domain.Resource
	f.request("POST", "/v1/projects/"+p.ID+"/networks", f.admin, `{"name":"private"}`, 202, &foreign)
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	f.request("PUT", f.base()+"images/"+img.ID+"/data", f.admin, "boot", 200, nil)
	f.app.jobs.Reconcile(t.Context())
	body, _ := json.Marshal(map[string]any{"name": "cross-tenant", "spec": domain.Spec{ImageID: img.ID, NetworkID: foreign.ID, VCPUs: 1, MemoryMiB: 512, DiskGiB: 1}})
	f.request("POST", f.base()+"servers", f.admin, string(body), 409, nil)
}

func TestOVNConcurrentPorts(t *testing.T) {
	f := migrationFixtureWithFabric(t, &testOVN{})
	spec := f.vm.Spec
	spec.VCPUs = 1
	body, err := json.Marshal(map[string]any{"name": "peer", "spec": spec})
	if err != nil {
		t.Fatal(err)
	}
	results := make(chan *httptest.ResponseRecorder, 4)
	for range cap(results) {
		go func() { results <- f.call("POST", f.base()+"servers", f.admin, string(body)) }()
	}
	usedIP := map[string]bool{f.vm.Port.IPv4: true}
	usedMAC := map[string]bool{f.vm.Port.MAC: true}
	for range cap(results) {
		resp := <-results
		var vm domain.Resource
		if resp.Code != 202 {
			t.Fatal(resp.Code, resp.Body.String())
		}
		if err := json.Unmarshal(resp.Body.Bytes(), &vm); err != nil {
			t.Fatal(err)
		}
		if vm.Port == nil || usedIP[vm.Port.IPv4] || usedMAC[vm.Port.MAC] {
			t.Fatal("duplicate or missing port", vm.Port)
		}
		usedIP[vm.Port.IPv4], usedMAC[vm.Port.MAC] = true, true
	}
}
