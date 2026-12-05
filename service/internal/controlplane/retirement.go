package controlplane

import (
	"log/slog"
	"net/http"

	"openkvm/internal/domain"
)

func (a *App) retireNode(w http.ResponseWriter, req *http.Request) error {
	if err := a.admin(req); err != nil {
		return err
	}
	for first := true; ; first = false {
		if err := req.Context().Err(); err != nil {
			return err
		}
		done, err := a.retireNextReplica(req, first)
		if err != nil {
			return err
		}
		if done {
			w.WriteHeader(http.StatusNoContent)
			return nil
		}
	}
}

// Each confirmed local removal is committed separately. A retry after a
// disconnect resumes from the remaining replicas, including one removed just
// before a crash. Release the worker lock between networks.
func (a *App) retireNextReplica(req *http.Request, first bool) (bool, error) {
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	id := req.PathValue("node")
	var node domain.Node
	var networkID string
	err := a.as(req, true, func(st *domain.State, u domain.User) error {
		if err := requireAdmin(u); err != nil {
			return err
		}
		var ok bool
		node, ok = st.Nodes[id]
		if !ok && !first {
			return nil // A concurrent DELETE completed the retirement.
		}
		if !ok {
			return domain.ErrNotFound
		}
		if id == domain.LocalNode {
			return domain.Conflict("local node can be disabled")
		}
		if !first && node.Enabled {
			return domain.Conflict("node was re-enabled during retirement")
		}
		next, err := st.NextIdleNetworkReplica(id)
		if err != nil {
			return err
		}
		if next == "" {
			delete(st.Nodes, id)
			return nil
		}
		networkID = next
		node.Enabled = false
		st.Nodes[id] = node
		return nil
	})
	if err != nil {
		return false, err
	}
	if networkID == "" {
		return true, nil
	}
	d, err := a.host.Bind(req.Context(), node)
	if err == nil {
		err = d.RemoveNetworkReplica(req.Context(), networkID)
	}
	if err != nil {
		slog.WarnContext(req.Context(), "retire node network replica", "node_id", id, "network_id", networkID, "error", err)
		return false, problem(http.StatusServiceUnavailable, "network replica cleanup failed; node is disabled, retry DELETE after correcting the host")
	}
	// Scheduling on other nodes may have added replicas during host I/O.
	err = a.store.Update(func(st *domain.State) error {
		st.ForgetNetworkHost(networkID, id)
		return nil
	})
	return false, err
}
