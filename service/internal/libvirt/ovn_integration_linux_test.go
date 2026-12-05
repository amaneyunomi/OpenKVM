package libvirt

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/store"
	"openkvm/internal/webhook"
)

// Runs against private NB/SB databases. No system sockets or privileged ports.
func TestOVNLogicalFlows(t *testing.T) {
	if os.Getenv("OPENKVM_TEST_OVN") != "1" {
		t.Skip("set OPENKVM_TEST_OVN=1 to run with local OVN binaries")
	}
	dir := t.TempDir()
	t.Setenv("OVN_RUNDIR", dir)
	t.Setenv("OVS_RUNDIR", dir)
	schemas := os.Getenv("OVN_PKGDATADIR")
	if schemas == "" {
		schemas = "/usr/share/ovn"
	}
	run := func(cmd string, args ...string) string {
		t.Helper()
		out, err := Exec(t.Context(), nil, cmd, args...)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	start := func(name string, args ...string) {
		t.Helper()
		cmd := exec.Command(name, args...)
		cmd.Stderr = os.Stderr
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	}
	nb := "unix:" + filepath.Join(dir, "nb.sock")
	sb := "unix:" + filepath.Join(dir, "sb.sock")
	for _, kind := range []string{"nb", "sb"} {
		run("ovsdb-tool", "create", filepath.Join(dir, kind+".db"), filepath.Join(schemas, "ovn-"+kind+".ovsschema"))
	}
	start("ovsdb-server", "--remote=p"+nb, "--remote=p"+sb, "--unixctl="+filepath.Join(dir, "db.ctl"), filepath.Join(dir, "nb.db"), filepath.Join(dir, "sb.db"))
	for deadline := time.Now().Add(5 * time.Second); ; {
		if _, err := os.Stat(filepath.Join(dir, "nb.sock")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("private OVSDB socket did not appear")
		}
		time.Sleep(20 * time.Millisecond)
	}
	run("ovn-nbctl", "--timeout=5", "--db="+nb, "init")
	run("ovn-sbctl", "--timeout=5", "--db="+sb, "init")
	start("ovn-northd", "--ovnnb-db="+nb, "--ovnsb-db="+sb, "--unixctl="+filepath.Join(dir, "northd.ctl"))
	pool, err := domain.ParseFloatingPool("198.51.100.96/28", "198.51.100.1/24", "public", "compute-a")
	if err != nil {
		t.Fatal(err)
	}
	host := func(chassis string) *Driver {
		return New(dir, func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
			switch cmd {
			case "ovs-vsctl":
				return chassis, nil
			case "ovn-appctl":
				return "connected", nil
			}
			return Exec(ctx, in, cmd, args...)
		}).WithOVN(nb).WithFloatingPool(pool)
	}
	a, b := host("compute-a"), host("compute-b")
	c := host("compute-c")
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	network := func(cidr string) domain.Resource {
		n := domain.Resource{ID: domain.NewID(), ProjectID: domain.NewID(), Kind: domain.KindNetwork, CIDR: cidr, Spec: domain.Spec{NetworkMode: domain.NetworkOVN}}
		check(a.ensureSwitch(ctx, n))
		check(a.ensureSwitch(ctx, n))
		return n
	}
	ours, other := network("10.96.0.0/24"), network("10.96.1.0/24")
	ours.UplinkIPv4 = "198.51.100.97"
	sg := domain.Resource{Kind: domain.KindSecurityGroup, ID: domain.NewID(), ProjectID: ours.ProjectID}
	check(a.ApplySecurityGroup(ctx, sg))
	sg.Spec.Rules = []domain.SecurityRule{
		{Direction: "ingress", Protocol: "icmp"}, {Direction: "egress", Protocol: "icmp"},
		{Direction: "ingress", Protocol: "tcp", RemoteCIDR: "10.96.0.11/32", PortMin: 8080, PortMax: 8080},
		{Direction: "egress", Protocol: "tcp", RemoteCIDR: "10.96.0.11/32", PortMin: 8443, PortMax: 8444},
		{Direction: "ingress", Protocol: "tcp", RemoteCIDR: "203.0.113.8/32", PortMin: 8080, PortMax: 8080},
		{Direction: "egress", Protocol: "tcp", RemoteCIDR: "203.0.113.8/32", PortMin: 8443, PortMax: 8443},
	}
	check(a.ApplySecurityGroup(ctx, sg))
	port := func(d *Driver, n domain.Resource, chassis, ip, mac string) domain.Resource {
		vm := domain.Resource{ID: domain.NewID(), Kind: domain.KindServer, ProjectID: n.ProjectID, Spec: domain.Spec{NetworkID: n.ID}, Port: &domain.NetworkPort{Chassis: chassis, IPv4: ip, MAC: mac}}
		if chassis == "compute-a" {
			vm.Spec.SecurityGroupIDs = []string{sg.ID}
		}
		check(d.EnsurePort(ctx, n, vm))
		return vm
	}
	vm := port(a, ours, "compute-a", "10.96.0.10", "02:00:0a:60:00:0a")
	peer := port(c, ours, "compute-c", "10.96.0.11", "02:00:0a:60:00:0b")
	tenant := port(c, other, "compute-c", "10.96.1.10", "02:00:0a:60:01:0a")
	if err := b.EnsurePort(ctx, ours, tenant); err == nil {
		t.Fatal("cross-project attachment accepted")
	}
	groupIDs := vm.Spec.SecurityGroupIDs
	toggleGroup := func(ids []string) {
		vm.PendingSecurityGroupIDs = ids
		check(a.UpdatePortGroups(ctx, vm))
		vm.Spec.SecurityGroupIDs = ids
		vm.PendingSecurityGroupIDs = nil
	}
	fip := domain.Resource{ID: domain.NewID(), Kind: domain.KindFloatingIP, ProjectID: vm.ProjectID, Operation: domain.OperationBindIP, FloatingIP: &domain.FloatingIP{Address: "198.51.100.100", NetworkID: ours.ID, ServerID: vm.ID}}
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	// Upgrade an already-bound centralized router, then change its ordered
	// candidate list. Both transactions must preserve the original NAT row.
	publicPort := "gw-public-" + ours.ID
	natRow := func() string {
		return run("ovn-nbctl", "--db="+nb, "get", "Logical_Router", "openkvm-gw-"+ours.ID, "nat")
	}
	before := natRow()
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, "retired,compute-b,compute-a"))
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, "compute-b"))
	if candidates := run("ovn-nbctl", "--db="+nb, "lrp-get-gateway-chassis", publicPort); strings.TrimSpace(candidates) != "" {
		t.Fatal("single-gateway rollback retained candidates", candidates)
	}
	pool.Chassis = "compute-a,compute-b"
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, pool.Chassis))
	gateways := strings.Fields(run("ovn-nbctl", "--db="+nb, "lrp-get-gateway-chassis", publicPort))
	if strings.Join(gateways, " ") != publicPort+"-compute-a 2 "+publicPort+"-compute-b 1" || before != natRow() {
		t.Fatal("gateway update changed NAT or retained incorrect candidates", gateways)
	}
	// Existing bindings and startup replay must keep the persisted healthy
	// subset even before a restarted monitor has collected fresh samples.
	monitored := a.WithGatewayUplinks([]GatewayUplink{{Chassis: "compute-a"}, {Chassis: "compute-b"}})
	check(monitored.ensureUplinkGroup(ctx))
	check(monitored.writeUplinkGroup(ctx, []string{"compute-b"}, false))
	members := func() string {
		return run("ovn-nbctl", "--db="+nb, "get", "HA_Chassis_Group", monitored.uplinkGroup(), "ha_chassis")
	}
	standby := members()
	check(monitored.ReconcileGatewayPlacement(ctx, ours.ID, pool.Chassis))
	check(monitored.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	if members() != standby || before != natRow() {
		t.Fatal("binding replay replaced uplink membership or NAT")
	}
	changed, err := monitored.reconcileUplinkMembers(ctx, []string{"compute-b"})
	check(err)
	if changed || members() != standby {
		t.Fatal("healthy gateway group rewritten")
	}
	check(monitored.writeUplinkGroup(ctx, []string{"compute-a", "compute-b"}, false))
	changed, err = monitored.reconcileUplinkMembers(ctx, []string{"compute-b"})
	check(err)
	if !changed || before != natRow() {
		t.Fatal("membership drift repair did not preserve the existing NAT row")
	}
	changed, err = monitored.reconcileUplinkMembers(ctx, []string{"compute-b"})
	check(err)
	if changed {
		t.Fatal("repaired group not stable")
	}
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, pool.Chassis))
	if group := run("ovn-nbctl", "--db="+nb, "get", "Logical_Router_Port", publicPort, "ha_chassis_group"); group != "[]" {
		t.Fatal("disabling probes left a dynamic group attached", group)
	}
	run("ovn-nbctl", "--db="+nb, "ha-chassis-group-del", monitored.uplinkGroup())
	// Restore a static router configuration, then let the health monitor
	// recreate the missing group. The original port needs the new group UUID.
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, "compute-a"))
	_, err = monitored.reconcileUplinkMembers(ctx, []string{"compute-b"})
	check(err)
	check(monitored.AuditGatewayPlacements(ctx, []string{ours.ID}))
	groupID := run("ovn-nbctl", "--db="+nb, "get", "HA_Chassis_Group", monitored.uplinkGroup(), "_uuid")
	linked := run("ovn-nbctl", "--db="+nb, "get", "Logical_Router_Port", publicPort, "ha_chassis_group")
	if strings.Trim(linked, "[]") != groupID || before != natRow() {
		t.Fatal("restored group was not linked to the original router and NAT", linked)
	}
	if static := run("ovn-nbctl", "--db="+nb, "--if-exists", "get", "Logical_Router", "openkvm-gw-"+ours.ID, "options:chassis"); static != "" {
		t.Fatal("static gateway still active", static)
	}
	check(a.ReconcileGatewayPlacement(ctx, ours.ID, pool.Chassis))
	run("ovn-nbctl", "--db="+nb, "ha-chassis-group-del", monitored.uplinkGroup())
	other.UplinkIPv4 = "198.51.100.98"
	tenantPublic := domain.Resource{Kind: domain.KindFloatingIP, ProjectID: other.ProjectID, Operation: domain.OperationBindIP, FloatingIP: &domain.FloatingIP{Address: "198.51.100.102", NetworkID: other.ID, ServerID: tenant.ID}}
	check(a.ReconcileFloatingIP(ctx, tenantPublic, tenant, other, *pool, false))
	if os.Getenv("OPENKVM_TEST_OVN_DATAPLANE") == "1" {
		observations, err := store.Open(t.TempDir())
		check(err)
		t.Cleanup(func() { _ = observations.Close() })
		received := startGatewayWebhook(t, observations)
		check(observations.Update(func(st *domain.State) error {
			st.Resources[ours.ID], st.Resources[other.ID] = ours, other
			return nil
		}))
		targets := []GatewayUplink{{Chassis: "compute-a", Interface: "ext-wire"}, {Chassis: "compute-b", Interface: "ext-wire"}}
		watcher := a.WithGatewayUplinks(targets).WithSouthbound(sb)
		config := watcher.GatewayConfiguration()
		watchCtx, stopWatch := context.WithCancel(ctx)
		ready := make(chan struct{})
		var once sync.Once
		done := make(chan struct{})
		var watchErr error
		go func() {
			defer close(done)
			watchErr = watcher.WatchGatewayOwners(watchCtx, func(changes map[string]domain.GatewayBindingChange, at time.Time) error {
				return observations.RecordGatewayOwners("live", changes, at, config)
			}, func() { once.Do(func() { close(ready) }) })
		}()
		defer func() { stopWatch(); <-done }()
		select {
		case <-ready:
		case <-done:
			t.Fatal(watchErr)
		case <-time.After(10 * time.Second):
			t.Fatal("no initial gateway observations")
		}
		cmd := exec.CommandContext(ctx, "bash", "testdata/ovn_ping.sh", sb, vm.ID, peer.ID, tenant.ID, nb, publicPort)
		cmd.Stderr = os.Stderr
		monitorCtx, cancel := context.WithCancel(ctx)
		var monitorDone chan struct{}
		stopMonitor := func() {
			cancel()
			if monitorDone != nil {
				<-monitorDone
			}
		}
		defer stopMonitor()
		trafficWithUnbind(t, cmd, func(runDir string) error {
			// Only transport is substituted: execute the shipped probe and all
			// its tools inside the same namespace as the candidate's controller.
			prefix := "okvm-" + strings.TrimPrefix(filepath.Base(runDir), "ping.") + "-"
			probeHost := New(dir, func(ctx context.Context, in io.Reader, cmd string, args ...string) (string, error) {
				if cmd == "sh" {
					node := strings.TrimPrefix(args[2], "compute-")
					args = append([]string{"netns", "exec", prefix + node, "env", "OVS_RUNDIR=" + filepath.Join(runDir, node), "sh"}, args...)
					cmd = "ip"
				}
				return Exec(ctx, in, cmd, args...)
			}).WithOVN(nb).WithFloatingPool(pool).WithGatewayUplinks(targets)
			for _, network := range []domain.Resource{ours, other} {
				if err := probeHost.ReconcileGatewayPlacement(ctx, network.ID, pool.Chassis); err != nil {
					return err
				}
			}
			monitorDone = make(chan struct{})
			go func() {
				defer close(monitorDone)
				probeHost.monitorUplinks(monitorCtx, 300*time.Millisecond, observations.RecordGatewaySamples)
			}()
			return nil
		}, func() error {
			fip.Operation = domain.OperationUnbindIP
			return a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, true)
		})
		stopMonitor()
		select {
		case <-done:
			t.Fatal(watchErr)
		default:
		}
		events, err := observations.GatewayEvents(0, 200)
		check(err)
		expected := map[uint64]domain.GatewayEvent{}
		for _, e := range events {
			switch e.Type {
			case "gateway_fault", "gateway_recovered", "failover", "failback", "gateway_changed":
				expected[e.ID] = e
			}
		}
		deadline := time.After(10 * time.Second)
		for len(expected) > 0 {
			select {
			case e := <-received:
				if want, ok := expected[e.ID]; !ok || e != want {
					t.Fatalf("unexpected webhook event: %+v", e)
				}
				delete(expected, e.ID)
			case <-deadline:
				t.Fatalf("missing webhook events: %+v", expected)
			}
		}
		for _, network := range []string{ours.ID, other.ID} {
			causes := map[string]bool{}
			failbacks := 0
			for _, e := range events {
				if e.NetworkID != network {
					continue
				}
				if e.Type == "failover" && e.From == "compute-a" && e.To == "compute-b" {
					causes[e.Reason] = true
				}
				if e.Type == "failback" && e.To == "compute-a" {
					failbacks++
				}
			}
			if !causes["interface_down"] || !causes["upstream_unreachable"] || failbacks < 2 {
				t.Fatalf("incomplete gateway history for %s: %+v", network, events)
			}
		}
		stopWatch()
		<-done
		for _, c := range []string{"compute-a", "compute-b", "compute-c"} {
			run("ovn-sbctl", "--db="+sb, "--if-exists", "chassis-del", c)
		}
	}
	fip.Operation = domain.OperationUnbindIP
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, true))
	tenantPublic.Operation = domain.OperationUnbindIP
	check(a.ReconcileFloatingIP(ctx, tenantPublic, tenant, other, *pool, true))
	// With two mappings the first unbind must only withdraw that VM's address.
	fip.Operation = domain.OperationBindIP
	secondIP := domain.Resource{Kind: domain.KindFloatingIP, ProjectID: peer.ProjectID, Operation: domain.OperationBindIP, FloatingIP: &domain.FloatingIP{Address: "198.51.100.101", ServerID: peer.ID, NetworkID: ours.ID}}
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	check(a.ReconcileFloatingIP(ctx, secondIP, peer, ours, *pool, false))
	fip.Operation = domain.OperationUnbindIP
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	check(a.ReconcileFloatingIP(ctx, fip, vm, ours, *pool, false))
	list := run("ovn-nbctl", "--db="+nb, "lr-nat-list", "openkvm-gw-"+ours.ID)
	if strings.Contains(list, fip.FloatingIP.Address) || !strings.Contains(list, secondIP.FloatingIP.Address) {
		t.Fatalf("incorrect remaining NAT mappings: %s", list)
	}
	secondIP.Operation = domain.OperationUnbindIP
	check(a.ReconcileFloatingIP(ctx, secondIP, peer, ours, *pool, true))
	for i, c := range []string{"compute-a", "compute-b", "compute-c"} {
		run("ovn-sbctl", "--db="+sb, "--may-exist", "chassis-add", c, "geneve", fmt.Sprintf("192.0.2.%d", i+1))
	}
	bind := func(p domain.Resource, c string) { run("ovn-sbctl", "--db="+sb, "lsp-bind", p.ID, c) }
	bind(vm, "compute-a")
	bind(peer, "compute-c")
	bind(tenant, "compute-c")
	tcp := func(src, dst domain.Resource, port int, allow bool) {
		t.Helper()
		pkt := fmt.Sprintf("inport == %q && eth.src == %s && eth.dst == %s && ip4.src == %s && ip4.dst == %s && ip.ttl == 64 && tcp.src == 50000 && tcp.dst == %d && tcp.flags == 2", src.ID, src.Port.MAC, dst.Port.MAC, src.Port.IPv4, dst.Port.IPv4, port)
		out := run("ovn-trace", "--db="+sb, "--ct=new", "--minimal", "--no-friendly-names", switchName(ours), pkt)
		if strings.Contains(out, fmt.Sprintf("output(%q)", dst.ID)) != allow {
			t.Fatalf("tcp/%d allow=%v: %s", port, allow, out)
		}
	}
	testPolicy := func() {
		t.Helper()
		tcp(peer, vm, 8080, true)
		tcp(peer, vm, 8081, false)
		tcp(vm, peer, 8443, true)
		tcp(vm, peer, 8444, true)
		tcp(vm, peer, 8445, false)
	}
	testPolicy()
	// Removing the old group and adding a missing group must fail atomically.
	vm.PendingSecurityGroupIDs = []string{domain.NewID()}
	if err := a.UpdatePortGroups(ctx, vm); err == nil {
		t.Fatal("unknown group accepted")
	}
	testPolicy()
	second := sg
	second.ID = domain.NewID()
	second.Spec.Rules = []domain.SecurityRule{{Direction: "ingress", Protocol: "tcp", PortMin: 8081, PortMax: 8081}}
	check(a.ApplySecurityGroup(ctx, second))
	toggleGroup([]string{sg.ID, second.ID})
	tcp(peer, vm, 8080, true)
	tcp(peer, vm, 8081, true)
	second.Spec.Rules = nil
	check(a.ApplySecurityGroup(ctx, second))
	testPolicy()
	toggleGroup(nil)
	check(a.RemoveSecurityGroup(ctx, second))
	trace := func(srcMAC, srcIP, dstMAC, dstIP string) string {
		flow := fmt.Sprintf("inport == %q && eth.src == %s && eth.dst == %s && ip4.src == %s && ip4.dst == %s && ip.ttl == 64", vm.ID, srcMAC, dstMAC, srcIP, dstIP)
		return run("ovn-trace", "--db="+sb, "--minimal", "--no-friendly-names", switchName(ours), flow)
	}
	forward := func() {
		t.Helper()
		out := trace(vm.Port.MAC, vm.Port.IPv4, peer.Port.MAC, peer.Port.IPv4)
		if !strings.Contains(out, fmt.Sprintf("output(%q)", peer.ID)) {
			t.Fatal(out)
		}
	}
	forward()
	for _, pkt := range [][4]string{
		{vm.Port.MAC, vm.Port.IPv4, tenant.Port.MAC, tenant.Port.IPv4},
		{vm.Port.MAC, "10.96.0.123", peer.Port.MAC, peer.Port.IPv4},
		{"02:ff:ff:ff:ff:ff", vm.Port.IPv4, peer.Port.MAC, peer.Port.IPv4},
	} {
		if out := trace(pkt[0], pkt[1], pkt[2], pkt[3]); strings.Contains(out, "output(") {
			t.Fatal(out)
		}
	}
	broadcast := trace(vm.Port.MAC, vm.Port.IPv4, "ff:ff:ff:ff:ff:ff", "255.255.255.255")
	if !strings.Contains(broadcast, peer.ID) || strings.Contains(broadcast, tenant.ID) {
		t.Fatal(broadcast)
	}
	nbctl := func(args ...string) string { return run("ovn-nbctl", append([]string{"--db=" + nb}, args...)...) }
	fields := []string{"get", "Logical_Switch_Port", vm.ID, "_uuid", "addresses", "port_security", "dhcpv4_options"}
	identity := nbctl(fields...)
	toggleGroup(groupIDs)
	vm.Migration = &domain.Migration{Mode: domain.MigrationLive}
	check(a.MovePort(ctx, vm, "compute-b", true))
	testPolicy()
	options := nbctl("lsp-get-options", vm.ID)
	if options != "requested-chassis=compute-a,compute-b" {
		t.Fatal(options)
	}
	check(a.MovePort(ctx, vm, "compute-b", false))
	if options = nbctl("lsp-get-options", vm.ID); options != "requested-chassis=compute-b" {
		t.Fatal(options)
	}
	run("ovn-sbctl", "--db="+sb, "lsp-unbind", vm.ID)
	bind(vm, "compute-b")
	testPolicy()
	toggleGroup(nil)
	check(a.RemoveSecurityGroup(ctx, sg))
	check(a.RemoveSecurityGroup(ctx, sg))
	forward()
	if after := nbctl(fields...); after != identity {
		t.Fatalf("port changed: %s => %s", identity, after)
	}
	check(a.RemoveSwitch(ctx, ours))
	row, err := a.dhcpRow(ctx, ours)
	check(err)
	if row != "" {
		t.Fatal("DHCP row survived deletion", row)
	}
	if out := nbctl("lsp-list", switchName(other)); !strings.Contains(out, tenant.ID) {
		t.Fatal(out)
	}
}

func startGatewayWebhook(t *testing.T, metadata *store.Store) <-chan domain.GatewayEvent {
	t.Helper()
	received := make(chan domain.GatewayEvent, 256)
	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var e domain.GatewayEvent
		if err := json.NewDecoder(r.Body).Decode(&e); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		select {
		case received <- e:
			w.WriteHeader(http.StatusNoContent)
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(receiver.Close)
	if _, err := metadata.SetGatewayWebhook(receiver.URL); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { defer close(done); webhook.Run(ctx, metadata) }()
	t.Cleanup(func() { cancel(); <-done })
	return received
}

// The packet harness keeps its sockets and namespaces alive while the actual
// driver removes the binding, then tries a fresh external connection.
func trafficWithUnbind(t *testing.T, cmd *exec.Cmd, startMonitor func(string) error, unbind func() error) {
	t.Helper()
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	scanner := bufio.NewScanner(stdout)
	var opErr error
	didUnbind := false
	for scanner.Scan() {
		t.Log(scanner.Text())
		switch {
		case strings.HasPrefix(scanner.Text(), "monitor-uplinks "):
			opErr = startMonitor(strings.TrimPrefix(scanner.Text(), "monitor-uplinks "))
			if opErr == nil {
				_, opErr = fmt.Fprintln(stdin, "ok")
			}
			if opErr != nil {
				stdin.Close()
			}
		case scanner.Text() == "unbind-floating-ip":
			opErr = unbind()
			didUnbind = true
			if opErr == nil {
				_, opErr = fmt.Fprintln(stdin, "ok")
			}
			stdin.Close()
		}
	}
	stdin.Close()
	if err := cmd.Wait(); err != nil || opErr != nil || scanner.Err() != nil || !didUnbind {
		t.Fatalf("external traffic check: process=%v unbind=%v read=%v didUnbind=%v", err, opErr, scanner.Err(), didUnbind)
	}
}
