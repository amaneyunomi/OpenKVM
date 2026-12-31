package worker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
	"openkvm/internal/store"
)

func openTestStore(t *testing.T) *store.Store {
	t.Helper()
	s, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestOperationQueueAndNotify(t *testing.T) {
	cases := map[string]queue{
		domain.OperationCreate:         resourceQueue,
		domain.OperationDelete:         resourceQueue,
		domain.OperationAttach:         resourceQueue,
		domain.OperationDetach:         resourceQueue,
		domain.OperationEjectISO:       resourceQueue,
		domain.OperationRules:          resourceQueue,
		domain.OperationSecurityGroups: resourceQueue,
		domain.OperationBindIP:         resourceQueue,
		domain.OperationUnbindIP:       resourceQueue,
		domain.OperationMigrate:        migrationQueue,
		domain.OperationSnapshot:       snapshotQueue,
		domain.OperationCancelSnapshot: snapshotQueue,
	}
	for op, want := range cases {
		if got := operationQueue(op); got != want {
			t.Errorf("operationQueue(%q) = %v, want %v", op, got, want)
		}
	}

	s := openTestStore(t)
	var mu sync.Mutex
	w := New(s, libvirt.New(t.TempDir(), nil), &mu)
	// Repeated notifications without a running consumer must not block.
	for range 5 {
		w.Notify()
	}
	if state, session := w.GatewayWatch(); state != "disabled" || session != "" {
		t.Fatalf("GatewayWatch() without OVN = (%q, %q), want (disabled, \"\")", state, session)
	}

	pool, err := domain.ParseFloatingPool("198.51.100.16/28", "198.51.100.1/24", "physnet1", "gw-a")
	if err != nil {
		t.Fatal(err)
	}
	ovnHost := libvirt.New(t.TempDir(), nil).WithOVN("unix:/tmp/nb.sock").WithFloatingPool(pool).WithSouthbound("unix:/tmp/sb.sock")
	w2 := New(s, ovnHost, &mu)
	if state, session := w2.GatewayWatch(); state != "connecting" || session != "" {
		t.Fatalf("GatewayWatch() with OVN+SB = (%q, %q), want (connecting, \"\")", state, session)
	}
}

func TestReconcileGatewaysRetriesOnlyFailedNetworks(t *testing.T) {
	s := openTestStore(t)
	pool, err := domain.ParseFloatingPool("198.51.100.16/28", "198.51.100.1/24", "physnet1", "gw-a,gw-b")
	if err != nil {
		t.Fatal(err)
	}
	oldPool := *pool
	oldPool.Chassis = "gw-a"

	net1 := domain.NewID()
	net2 := domain.NewID()
	netNoUplink := domain.NewID()
	if err := s.Update(func(st *domain.State) error {
		st.FloatingPool = &oldPool
		st.Resources[net1] = domain.Resource{ID: net1, Kind: domain.KindNetwork, Phase: domain.PhaseReady, UplinkIPv4: "198.51.100.17"}
		st.Resources[net2] = domain.Resource{ID: net2, Kind: domain.KindNetwork, Phase: domain.PhaseReady, UplinkIPv4: "198.51.100.18"}
		st.Resources[netNoUplink] = domain.Resource{ID: netNoUplink, Kind: domain.KindNetwork, Phase: domain.PhaseReady}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	var (
		mu       sync.Mutex
		failNet1 = true
		seen     = map[string]int{}
	)
	run := func(_ context.Context, _ io.Reader, name string, args ...string) (string, error) {
		if name != "ovn-nbctl" {
			return "", fmt.Errorf("unexpected command %s %v", name, args)
		}
		joined := strings.Join(args, " ")
		mu.Lock()
		defer mu.Unlock()
		for _, id := range []string{net1, net2, netNoUplink} {
			if strings.Contains(joined, "gw-public-"+id) {
				if strings.Contains(joined, "get Logical_Router_Port") {
					seen[id]++
					if id == net1 && failNet1 {
						return "", errors.New("temporary nb timeout")
					}
					return "11111111-1111-1111-1111-111111111111", nil
				}
				return "", nil
			}
		}
		return "", nil
	}

	host := libvirt.New(t.TempDir(), run).WithOVN("unix:/tmp/nb.sock").WithFloatingPool(pool)
	var hostMu sync.Mutex
	w := New(s, host, &hostMu)

	// First pass: net1 fails and stays queued, net2 succeeds, netNoUplink is ignored.
	w.Reconcile(t.Context())
	if seen[netNoUplink] != 0 || seen[net1] != 1 || seen[net2] != 1 {
		t.Fatalf("unexpected first-pass calls: %v", seen)
	}
	if len(w.gatewaysPending) != 1 || w.gatewaysPending[0] != net1 {
		t.Fatalf("expected only net1 pending, got %v", w.gatewaysPending)
	}
	// Desired chassis list must be persisted in store.
	if err := s.View(func(st *domain.State) error {
		if st.FloatingPool == nil || st.FloatingPool.Chassis != "gw-a,gw-b" {
			t.Fatalf("persisted chassis = %+v, want gw-a,gw-b", st.FloatingPool)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Second pass: net1 succeeds and net2 is not re-checked.
	mu.Lock()
	failNet1 = false
	mu.Unlock()
	w.Reconcile(t.Context())
	if seen[net1] != 2 || seen[net2] != 1 || len(w.gatewaysPending) != 0 {
		t.Fatalf("unexpected second-pass state: seen=%v pending=%v", seen, w.gatewaysPending)
	}
}

func TestProcessResourceEdgeCases(t *testing.T) {
	s := openTestStore(t)
	var mu sync.Mutex

	// Unknown operation, unknown security group operation, and floating IP without pool all transition to error.
	badOpID := domain.NewID()
	badSGID := domain.NewID()
	badFIPID := domain.NewID()
	if err := s.Update(func(st *domain.State) error {
		st.Nodes[domain.LocalNode] = domain.Node{ID: domain.LocalNode, URI: domain.LocalURI}
		st.Resources[badOpID] = domain.Resource{ID: badOpID, Kind: domain.KindVolume, Phase: domain.PhasePending, Operation: "unsupported_op"}
		st.Resources[badSGID] = domain.Resource{ID: badSGID, Kind: domain.KindSecurityGroup, Phase: domain.PhasePending, Operation: "unsupported_sg"}
		st.Resources[badFIPID] = domain.Resource{ID: badFIPID, Kind: domain.KindFloatingIP, Phase: domain.PhasePending, Operation: domain.OperationBindIP, FloatingIP: &domain.FloatingIP{Address: "198.51.100.17"}}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	w := New(s, libvirt.New(t.TempDir(), func(context.Context, io.Reader, string, ...string) (string, error) {
		return "", errors.New("should not invoke host")
	}), &mu)
	w.Reconcile(t.Context())

	if err := s.View(func(st *domain.State) error {
		for _, id := range []string{badOpID, badSGID, badFIPID} {
			r := st.Resources[id]
			if r.Phase != domain.PhaseError || r.Error == "" {
				t.Errorf("resource %s: got phase=%q err=%q, want error", id, r.Phase, r.Error)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Context cancellation during host execution must leave the resource pending for recovery.
	cancelID := domain.NewID()
	if err := s.Update(func(st *domain.State) error {
		st.Resources[cancelID] = domain.Resource{ID: cancelID, Kind: domain.KindSecurityGroup, Phase: domain.PhasePending, Operation: domain.OperationCreate}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancelHost := libvirt.New(t.TempDir(), func(context.Context, io.Reader, string, ...string) (string, error) {
		cancel()
		return "", context.Canceled
	}).WithOVN("unix:/tmp/nb.sock")
	wCancel := New(s, cancelHost, &mu)
	if err := wCancel.process(ctx, cancelID, resourceQueue); !errors.Is(err, context.Canceled) {
		t.Fatalf("got err=%v, want context.Canceled", err)
	}
	if err := s.View(func(st *domain.State) error {
		if got := st.Resources[cancelID]; got.Phase != domain.PhasePending || got.Operation != domain.OperationCreate {
			t.Fatalf("canceled operation mutated state: %+v", got)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Concurrent state change while host executes must not be overwritten on commit.
	staleID := domain.NewID()
	if err := s.Update(func(st *domain.State) error {
		st.Resources[staleID] = domain.Resource{ID: staleID, Kind: domain.KindSecurityGroup, Phase: domain.PhasePending, Operation: domain.OperationCreate}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	staleHost := libvirt.New(t.TempDir(), func(context.Context, io.Reader, string, ...string) (string, error) {
		// Simulate another handler changing the operation before commit.
		_ = s.Update(func(st *domain.State) error {
			r := st.Resources[staleID]
			r.Operation = domain.OperationDelete
			st.Resources[staleID] = r
			return nil
		})
		return "", nil
	}).WithOVN("unix:/tmp/nb.sock")
	wStale := New(s, staleHost, &mu)
	if err := wStale.process(t.Context(), staleID, resourceQueue); err != nil {
		t.Fatal(err)
	}
	if err := s.View(func(st *domain.State) error {
		if got := st.Resources[staleID]; got.Phase != domain.PhasePending || got.Operation != domain.OperationDelete {
			t.Fatalf("stale worker overwrote concurrent change: %+v", got)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

type fakeDomain struct {
	exists     bool
	persistent bool
	power      string
	busy       bool
	dropErr    error
}

type fakeMigrationCluster struct {
	mu       sync.Mutex
	vmID     string
	hostUUID map[string]string
	domains  map[string]*fakeDomain // keyed by base URI (without query)
	drops    []string
}

func (c *fakeMigrationCluster) run(_ context.Context, _ io.Reader, name string, args ...string) (string, error) {
	if name == "ssh" {
		return "", nil
	}
	if name != "virsh" || len(args) < 3 || args[0] != "--connect" {
		return "", fmt.Errorf("unexpected command: %s %v", name, args)
	}
	uri, _, _ := strings.Cut(args[1], "?")
	sub := args[2]
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.domains[uri]
	if d == nil {
		d = &fakeDomain{}
	}
	switch sub {
	case "capabilities":
		return fmt.Sprintf(`<capabilities><host><uuid>%s</uuid></host><guest><arch name="x86_64"><domain type="kvm"/></arch></guest></capabilities>`, c.hostUUID[uri]), nil
	case "list":
		for _, a := range args[3:] {
			if a == "--uuid" {
				if d.exists {
					return c.vmID, nil
				}
				return "", nil
			}
		}
		if d.exists {
			return "openkvm-" + c.vmID, nil
		}
		return "", nil
	case "dominfo":
		if !d.exists {
			return "", errors.New("domain not found")
		}
		pers := "no"
		if d.persistent {
			pers = "yes"
		}
		return fmt.Sprintf("Name: openkvm-%s\nUUID: %s\nState: %s\nPersistent: %s\nManaged save: no\n", c.vmID, c.vmID, d.power, pers), nil
	case "domjobinfo":
		if d.busy {
			return "Job type: 1\n", nil
		}
		return "Job type: 0\n", nil
	case "undefine":
		c.drops = append(c.drops, uri)
		if d.dropErr != nil {
			return "", d.dropErr
		}
		d.exists = false
		return "", nil
	default:
		return "", fmt.Errorf("unexpected virsh subcommand %s %v", sub, args)
	}
}

func TestMigrationVerificationEdgeCases(t *testing.T) {
	const targetURI = "qemu+ssh://compute-b/system"
	setup := func(t *testing.T, stage, mode string, srcDom, dstDom fakeDomain) (*store.Store, *Worker, *fakeMigrationCluster, string) {
		t.Helper()
		s := openTestStore(t)
		vmID := domain.NewID()
		netID := domain.NewID()
		migID := domain.NewID()
		targetID := "node-b"
		targetHostUUID := "22222222-2222-2222-2222-222222222222"
		now := time.Now().UTC()
		if err := s.Update(func(st *domain.State) error {
			st.Nodes[domain.LocalNode] = domain.Node{ID: domain.LocalNode, URI: domain.LocalURI}
			st.Nodes[targetID] = domain.Node{ID: targetID, URI: targetURI, HostUUID: targetHostUUID}
			st.Resources[netID] = domain.Resource{ID: netID, Kind: domain.KindNetwork, Phase: domain.PhaseReady}
			st.Resources[vmID] = domain.Resource{
				ID:        vmID,
				Kind:      domain.KindServer,
				NodeID:    domain.LocalNode,
				Phase:     domain.PhasePending,
				Operation: domain.OperationMigrate,
				Spec:      domain.Spec{NetworkID: netID},
				Migration: &domain.Migration{
					ID:           migID,
					Mode:         mode,
					Stage:        stage,
					SourceNodeID: domain.LocalNode,
					TargetNodeID: targetID,
					CreatedAt:    now,
				},
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		cluster := &fakeMigrationCluster{
			vmID: vmID,
			hostUUID: map[string]string{
				domain.LocalURI: "11111111-1111-1111-1111-111111111111",
				targetURI:       targetHostUUID,
			},
			domains: map[string]*fakeDomain{
				domain.LocalURI: &srcDom,
				targetURI:       &dstDom,
			},
		}
		var mu sync.Mutex
		w := New(s, libvirt.New(t.TempDir(), cluster.run), &mu)
		return s, w, cluster, vmID
	}

	readVM := func(t *testing.T, s *store.Store, id string) domain.Resource {
		t.Helper()
		var vm domain.Resource
		if err := s.View(func(st *domain.State) error { vm = st.Resources[id]; return nil }); err != nil {
			t.Fatal(err)
		}
		return vm
	}

	t.Run("busy libvirt job retains reservations", func(t *testing.T) {
		s, w, _, vmID := setup(t, domain.MigrationTransferring, domain.MigrationLive,
			fakeDomain{exists: true, persistent: true, power: "running", busy: true},
			fakeDomain{exists: false},
		)
		w.Reconcile(t.Context())
		vm := readVM(t, s, vmID)
		if vm.Phase != domain.PhasePending || vm.Migration.Stage != domain.MigrationTransferring || vm.Migration.Message != "libvirt job still active" {
			t.Fatalf("unexpected busy state: %+v %+v", vm, vm.Migration)
		}
	})

	t.Run("both running keeps ownership uncertain", func(t *testing.T) {
		s, w, _, vmID := setup(t, domain.MigrationTransferring, domain.MigrationLive,
			fakeDomain{exists: true, persistent: true, power: "running"},
			fakeDomain{exists: true, persistent: true, power: "running"},
		)
		w.Reconcile(t.Context())
		vm := readVM(t, s, vmID)
		if vm.Phase != domain.PhasePending || vm.Migration.Message != "ownership uncertain; both reservations retained" {
			t.Fatalf("unexpected split-brain state: %+v %+v", vm, vm.Migration)
		}
	})

	t.Run("acknowledged live migration commits even if guest shut off on target", func(t *testing.T) {
		s, w, _, vmID := setup(t, domain.MigrationCommitting, domain.MigrationLive,
			fakeDomain{exists: false},
			fakeDomain{exists: true, persistent: true, power: "shut off"},
		)
		w.Reconcile(t.Context())
		vm := readVM(t, s, vmID)
		if vm.Phase != domain.PhaseReady || vm.NodeID != "node-b" || vm.Migration.Stage != domain.MigrationSucceeded || vm.Migration.FinishedAt == nil {
			t.Fatalf("expected commit to target, got %+v %+v", vm, vm.Migration)
		}
	})

	t.Run("unacknowledged live migration promotes to committing and drops inactive source", func(t *testing.T) {
		s, w, cluster, vmID := setup(t, domain.MigrationTransferring, domain.MigrationLive,
			fakeDomain{exists: true, persistent: true, power: "shut off"},
			fakeDomain{exists: true, persistent: true, power: "running"},
		)
		w.Reconcile(t.Context())
		vm := readVM(t, s, vmID)
		if vm.Phase != domain.PhaseReady || vm.NodeID != "node-b" || vm.Migration.Stage != domain.MigrationSucceeded {
			t.Fatalf("expected commit after source drop, got %+v %+v", vm, vm.Migration)
		}
		if len(cluster.drops) != 1 || cluster.drops[0] != domain.LocalURI {
			t.Fatalf("expected drop on source only, got %v", cluster.drops)
		}
	})

	t.Run("cleanup failure retries cleanly on next reconcile", func(t *testing.T) {
		s, w, cluster, vmID := setup(t, domain.MigrationCommitting, domain.MigrationLive,
			fakeDomain{exists: true, persistent: true, power: "shut off", dropErr: errors.New("temporary undefine failure")},
			fakeDomain{exists: true, persistent: true, power: "running"},
		)
		w.Reconcile(t.Context())
		vm := readVM(t, s, vmID)
		if vm.Phase != domain.PhasePending || vm.Migration.Message != "awaiting inactive definition cleanup" {
			t.Fatalf("expected pending cleanup retry, got %+v %+v", vm, vm.Migration)
		}
		cluster.mu.Lock()
		cluster.domains[domain.LocalURI].dropErr = nil
		cluster.mu.Unlock()
		w.Reconcile(t.Context())
		vm = readVM(t, s, vmID)
		if vm.Phase != domain.PhaseReady || vm.NodeID != "node-b" || vm.Migration.Stage != domain.MigrationSucceeded {
			t.Fatalf("expected commit after retry, got %+v %+v", vm, vm.Migration)
		}
	})

	t.Run("unrecognized stage returns error", func(t *testing.T) {
		_, w, _, vmID := setup(t, "bogus-stage", domain.MigrationLive, fakeDomain{}, fakeDomain{})
		if err := w.processMigration(t.Context(), vmID); err == nil {
			t.Fatal("expected error for unrecognized migration stage")
		}
	})
}
