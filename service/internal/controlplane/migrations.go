package controlplane

import (
	"net/http"
	"time"

	"openkvm/internal/domain"
)

func (a *App) migrate(w http.ResponseWriter, req *http.Request) error {
	var body struct {
		Target string `json:"target_node_id"`
		Mode   string `json:"mode"`
	}
	if err := decode(w, req, &body); err != nil {
		return err
	}
	if body.Target == "" || (body.Mode != domain.MigrationCold && body.Mode != domain.MigrationLive) {
		return problem(400, "target_node_id and mode (cold or live) are required")
	}
	var vm domain.Resource
	var nodes map[string]domain.Node
	err := a.access(req, domain.KindServer, false, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady || st.References(r.ID) {
			return domain.Conflict("server is busy")
		}
		if r.Owner() == body.Target {
			return domain.Conflict("destination is the current host")
		}
		node, ok := st.Nodes[body.Target]
		if !ok {
			return domain.ErrNotFound
		}
		if !node.Enabled {
			return domain.Conflict("destination is disabled")
		}
		vm = r
		nodes = st.Nodes
		return nil
	})
	if err != nil {
		return err
	}
	ctx := req.Context()
	inventory, err := a.host.MigrationInventory(ctx, nodes, body.Target, vm.UsesOVN())
	if err != nil {
		return problem(503, "unable to verify migration hosts, shared storage or OVN chassis identity")
	}
	// Serialize admission with previously accepted power actions. The durable
	// pending state fences subsequent actions throughout the actual transfer.
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	src, err := a.owner(ctx, vm)
	if err != nil {
		return problem(503, "source unavailable")
	}
	state, err := src.Inspect(ctx, vm.ID)
	if err != nil {
		return problem(503, "unable to verify source domain")
	}
	if !state.ReadyFor(body.Mode) {
		return domain.Conflict("cold migration requires a shut-off server; live migration requires an idle running server")
	}
	err = a.access(req, domain.KindServer, true, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady || st.References(r.ID) || r.Owner() != vm.Owner() {
			return domain.Conflict("server changed during preflight")
		}
		if err := st.CheckMigrationTarget(r, body.Target, inventory); err != nil {
			return err
		}
		sample := inventory.Nodes[body.Target]
		if _, exists := sample.Guests["openkvm-"+r.ID]; exists {
			return domain.Conflict("destination already contains this server")
		}
		n := st.Nodes[body.Target]
		if n.HostUUID == "" {
			n.HostUUID = sample.HostUUID
			st.Nodes[n.ID] = n
		}
		r.Migration = &domain.Migration{ID: domain.NewID(), Mode: body.Mode, SourceNodeID: r.Owner(), TargetNodeID: n.ID, Stage: domain.MigrationQueued, CreatedAt: time.Now().UTC()}
		if r.Port != nil {
			r.Migration.TargetChassis = sample.OVNChassis
		}
		r.Operation = domain.OperationMigrate
		r.Phase = domain.PhasePending
		r.Error = ""
		st.Resources[r.ID] = r
		vm = r
		return nil
	})
	if err != nil {
		return err
	}
	a.jobs.Notify()
	reply(w, http.StatusAccepted, vm)
	return nil
}
