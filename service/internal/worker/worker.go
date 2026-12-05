package worker

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
	"openkvm/internal/store"
	"openkvm/internal/webhook"
)

// Worker resumes persisted resource operations and serializes host changes with the API.
type Worker struct {
	store         *store.Store
	host          *libvirt.Driver
	hostMu        *sync.Mutex
	wake          chan struct{}
	migrationWake chan struct{}
	snapshotWake  chan struct{}
	migrationMu   sync.Mutex
	snapshotMu    sync.Mutex
	// The ordinary worker checks existing router placements once per startup
	// and retains failed networks for the next pass. OVN handles live failover.
	gatewaysScanned bool
	gatewaysPending []string
	ownerWatch      atomic.Pointer[ownerWatch]
}

func New(metadata *store.Store, host *libvirt.Driver, hostMu *sync.Mutex) *Worker {
	return &Worker{store: metadata, host: host, hostMu: hostMu, wake: make(chan struct{}, 1), migrationWake: make(chan struct{}, 1), snapshotWake: make(chan struct{}, 1)}
}

func (w *Worker) Notify() {
	for _, wake := range []chan struct{}{w.wake, w.migrationWake, w.snapshotWake} {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}

// Snapshot conversions have a dedicated single consumer. The source VM is
// fenced by its persisted snapshot reference for the duration of the copy.
type queue int

const (
	resourceQueue queue = iota
	migrationQueue
	snapshotQueue
)

func operationQueue(operation string) queue {
	switch operation {
	case domain.OperationMigrate:
		return migrationQueue
	case domain.OperationSnapshot, domain.OperationCancelSnapshot:
		return snapshotQueue
	default:
		return resourceQueue
	}
}

func (w *Worker) Run(ctx context.Context) {
	var background sync.WaitGroup
	background.Go(func() { w.loop(ctx, migrationQueue, w.migrationWake) })
	background.Go(func() { w.loop(ctx, snapshotQueue, w.snapshotWake) })
	background.Go(func() { w.host.RunUplinkMonitor(ctx, w.store.RecordGatewaySamples) })
	if w.host.MonitorsGatewayUplinks() {
		background.Go(func() { w.watchGatewayPlacements(ctx) })
	}
	background.Go(func() { w.watchGatewayOwners(ctx) })
	background.Go(func() { webhook.Run(ctx, w.store) })
	w.loop(ctx, resourceQueue, w.wake)
	background.Wait()
}

func (w *Worker) loop(ctx context.Context, q queue, wake <-chan struct{}) {
	t := time.NewTicker(10 * time.Second)
	defer t.Stop()
	for {
		w.drain(ctx, q)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-wake:
		}
	}
}

func (w *Worker) Reconcile(ctx context.Context) {
	w.drain(ctx, resourceQueue)
	w.drain(ctx, migrationQueue)
	w.drain(ctx, snapshotQueue)
}

func (w *Worker) drain(ctx context.Context, q queue) {
	if q == resourceQueue {
		w.reconcileGateways(ctx)
	}
	var pending []string
	err := w.store.View(func(st *domain.State) error {
		for _, r := range st.Resources {
			if r.Phase == domain.PhasePending && operationQueue(r.Operation) == q {
				pending = append(pending, r.ID)
			}
		}
		return nil
	})
	if err != nil {
		slog.ErrorContext(ctx, "read pending operations", "error", err)
		return
	}
	for _, rid := range pending {
		if ctx.Err() != nil {
			return
		}
		switch q {
		case migrationQueue:
			w.migrationMu.Lock()
			err = w.processMigration(ctx, rid)
			w.migrationMu.Unlock()
		case snapshotQueue:
			w.snapshotMu.Lock()
			err = w.process(ctx, rid, q)
			w.snapshotMu.Unlock()
		default:
			w.hostMu.Lock()
			err = w.process(ctx, rid, q)
			w.hostMu.Unlock()
		}
		if err != nil {
			slog.ErrorContext(ctx, "reconcile resource", "resource_id", rid, "error", err)
		}
	}
}

func (w *Worker) reconcileGateways(ctx context.Context) {
	pool := w.host.FloatingPool()
	if pool == nil || !w.host.OVNEnabled() {
		return
	}
	w.hostMu.Lock()
	defer w.hostMu.Unlock()
	if !w.gatewaysScanned {
		var networks []string
		err := w.store.Update(func(st *domain.State) error {
			if st.FloatingPool == nil || !st.FloatingPool.SameExternalNetwork(*pool) {
				return nil
			}
			// Persist the desired placement for queued operations. Always scan:
			// a previous controller may have exited midway through the rollout.
			st.FloatingPool.Chassis = pool.Chassis
			for _, n := range st.Resources {
				if n.Kind == domain.KindNetwork && n.UplinkIPv4 != "" {
					networks = append(networks, n.ID)
				}
			}
			return nil
		})
		if err != nil {
			slog.ErrorContext(ctx, "load external gateway configuration", "error", err)
			return
		}
		w.gatewaysPending, w.gatewaysScanned = networks, true
	}
	retry := w.gatewaysPending[:0]
	for _, id := range w.gatewaysPending {
		if err := w.host.ReconcileGatewayPlacement(ctx, id, pool.Chassis); err != nil {
			slog.ErrorContext(ctx, "reconcile external gateway placement", "network_id", id, "error", err)
			retry = append(retry, id)
		}
	}
	w.gatewaysPending = retry
}

func (w *Worker) process(ctx context.Context, rid string, q queue) error {
	var r domain.Resource
	var network domain.Resource
	var fromSnapshot bool
	var boundVM domain.Resource
	var pool *domain.FloatingPool
	lastBinding := true
	var nodes map[string]domain.Node
	if e := w.store.View(func(st *domain.State) error {
		r = st.Resources[rid]
		network = st.Resources[r.Spec.NetworkID]
		fromSnapshot = r.Kind == domain.KindServer && st.Resources[r.Spec.ImageID].SourceServerID != ""
		nodes = st.Nodes
		if f := r.FloatingIP; f != nil {
			pool = st.FloatingPool
			boundVM = st.Resources[f.ServerID]
			network = st.Resources[f.NetworkID]
			for _, other := range st.Resources {
				if other.ID != rid && other.FloatingIP != nil && other.FloatingIP.NetworkID == network.ID {
					lastBinding = false
					break
				}
			}
		}
		return nil
	}); e != nil {
		return e
	}
	if r.Phase != domain.PhasePending || operationQueue(r.Operation) != q {
		return nil
	}
	var err error
	if r.Kind == domain.KindFloatingIP {
		if pool == nil {
			err = errors.New("missing persisted floating IP pool")
		} else {
			err = w.host.ReconcileFloatingIP(ctx, r, boundVM, network, *pool, lastBinding)
		}
	} else {
		err = w.execute(ctx, &r, network, nodes, fromSnapshot)
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		slog.ErrorContext(ctx, "host operation failed", "project_id", r.ProjectID, "resource_id", r.ID, "kind", r.Kind, "operation", r.Operation, "error", err)
	}
	return w.store.Update(func(st *domain.State) error {
		current := st.Resources[rid]
		if current.Operation != r.Operation || current.Phase != domain.PhasePending {
			return nil
		}
		if err != nil {
			r.Phase = domain.PhaseError
			r.Error = "host operation failed; consult the host log with this resource ID"
		} else {
			if r.Operation == domain.OperationDelete || r.Operation == domain.OperationCancelSnapshot {
				delete(st.Resources, rid)
				return nil
			}
			if r.ChangeVolumeID != "" {
				r.Spec.VolumeIDs = domain.ChangedVolumes(r)
				r.ChangeVolumeID = ""
			}
			if r.Operation == domain.OperationSecurityGroups {
				r.Spec.SecurityGroupIDs = r.PendingSecurityGroupIDs
				r.PendingSecurityGroupIDs = nil
			}
			if r.Operation == domain.OperationUnbindIP {
				r.FloatingIP.ServerID = ""
				r.FloatingIP.NetworkID = ""
				if lastBinding {
					n := st.Resources[network.ID]
					n.UplinkIPv4 = ""
					st.Resources[n.ID] = n
				}
			}
			r.Phase = domain.PhaseReady
			r.Operation = ""
		}
		st.Resources[rid] = r
		return nil
	})
}

func (w *Worker) execute(ctx context.Context, r *domain.Resource, network domain.Resource, nodes map[string]domain.Node, fromSnapshot bool) error {
	if r.Kind == domain.KindSecurityGroup {
		switch r.Operation {
		case domain.OperationDelete:
			return w.host.RemoveSecurityGroup(ctx, *r)
		case domain.OperationCreate, domain.OperationRules:
			return w.host.ApplySecurityGroup(ctx, *r)
		default:
			return errors.New("unknown security group operation")
		}
	}
	if r.Kind == domain.KindServer && r.Operation == domain.OperationSecurityGroups {
		return w.host.UpdatePortGroups(ctx, *r)
	}
	bind := func(id string) (*libvirt.Driver, error) {
		n, ok := nodes[id]
		if !ok {
			return nil, errors.New("assigned KVM node missing")
		}
		return w.host.Bind(ctx, n)
	}
	if r.Kind == domain.KindNetwork && r.Operation == domain.OperationDelete {
		// Each network definition is independent. Remove is idempotent if the
		// controller restarts between two nodes.
		for _, id := range r.NetworkHosts() {
			d, e := bind(id)
			if e != nil {
				return e
			}
			if e = d.Remove(ctx, *r); e != nil {
				return e
			}
		}
		if r.UsesOVN() {
			return w.host.RemoveSwitch(ctx, *r)
		}
		return nil
	}
	d := w.host
	if r.Kind == domain.KindServer || r.Kind == domain.KindNetwork || r.Operation == domain.OperationSnapshot {
		var e error
		d, e = bind(r.Owner())
		if e != nil {
			return e
		}
	}
	switch r.Operation {
	case domain.OperationCreate:
		if r.Kind == domain.KindServer {
			if network.ID == "" || network.Phase != domain.PhaseReady {
				return errors.New("assigned project network unavailable")
			}
			if e := d.Create(ctx, network, false); e != nil {
				return e
			}
			if e := d.EnsurePort(ctx, network, *r); e != nil {
				return e
			}
		}
		return d.Create(ctx, *r, fromSnapshot)
	case domain.OperationDelete, domain.OperationCancelSnapshot:
		return d.Remove(ctx, *r)
	case domain.OperationAttach, domain.OperationDetach:
		return d.Reconfigure(ctx, *r)
	case domain.OperationEjectISO:
		next := *r
		next.Spec.ImageID, next.Spec.ImageFormat = "", ""
		if err := d.Reconfigure(ctx, next); err != nil {
			return err
		}
		r.Spec = next.Spec
		return nil
	case domain.OperationSnapshot:
		sum, e := d.Capture(ctx, *r)
		if e == nil {
			r.SHA256 = sum
			if r.Spec.VirtualSizeBytes != 0 {
				info, err := os.Stat(d.ImagePath(r.ID))
				if err != nil {
					return err
				}
				r.Spec.SizeBytes = info.Size()
			}
		}
		return e
	default:
		return errors.New("unknown host operation")
	}
}
