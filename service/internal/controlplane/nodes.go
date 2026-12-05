package controlplane

import (
	"context"
	"log/slog"
	"net/http"
	"sort"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

// Probe outside the database transaction. Selection later checks current
// membership, administrative state, and all pending reservations atomically.
func (a *App) inventory(ctx context.Context, includeDisabled bool, target string) (domain.Inventory, error) {
	var nodes []domain.Node
	var resources map[string]domain.Resource
	err := a.store.View(func(st *domain.State) error {
		if target != "" {
			if _, ok := st.Nodes[target]; !ok {
				return domain.ErrNotFound
			}
		}
		resources = st.Resources
		for _, n := range st.Nodes {
			if (includeDisabled || n.Enabled) && (target == "" || n.ID == target) {
				nodes = append(nodes, n)
			}
		}
		return nil
	})
	if err != nil {
		return domain.Inventory{}, err
	}
	result, err := a.host.ProbeNodes(ctx, nodes)
	if err != nil {
		return result, err
	}
	result.Disk, err = a.host.SharedDisk(resources)
	return result, err
}

func (a *App) sharedDisk() (domain.DiskSample, error) {
	var resources map[string]domain.Resource
	if e := a.store.View(func(st *domain.State) error { resources = st.Resources; return nil }); e != nil {
		return domain.DiskSample{}, e
	}
	return a.host.SharedDisk(resources)
}

func (a *App) admin(req *http.Request) error {
	return a.as(req, false, func(_ *domain.State, u domain.User) error { return requireAdmin(u) })
}

func (a *App) nodes(w http.ResponseWriter, req *http.Request) error {
	if e := a.admin(req); e != nil {
		return e
	}
	target := req.PathValue("node")
	samples, e := a.inventory(req.Context(), true, target)
	if e != nil {
		return e
	}
	var list []domain.NodeView
	e = a.as(req, false, func(st *domain.State, u domain.User) error {
		if e := requireAdmin(u); e != nil {
			return e
		}
		disk := st.SharedAvailableGiB(samples.Disk)
		for _, n := range st.Nodes {
			if target == "" || target == n.ID {
				list = append(list, st.NodeView(n, samples.Nodes[n.ID], disk))
			}
		}
		return nil
	})
	if e != nil {
		return e
	}
	if target != "" {
		if len(list) == 0 {
			return domain.ErrNotFound
		}
		reply(w, 200, list[0])
		return nil
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	reply(w, 200, list)
	return nil
}

func (a *App) registerNode(w http.ResponseWriter, req *http.Request) error {
	if e := a.admin(req); e != nil {
		return e
	}
	var body struct {
		Name string `json:"name"`
		URI  string `json:"uri"`
	}
	if e := decode(w, req, &body); e != nil {
		return e
	}
	if !domain.ValidName(body.Name) {
		return problem(400, "invalid node name")
	}
	uri, e := libvirt.RemoteURI(body.URI)
	if e != nil {
		return problem(400, e.Error())
	}
	n := domain.Node{ID: domain.NewID(), Name: body.Name, URI: uri, Enabled: true}
	sample, e := a.host.Probe(req.Context(), n)
	if e != nil {
		slog.WarnContext(req.Context(), "registration probe failed", "error", e)
		return problem(422, "unable to verify KVM, shared storage or capacity; inspect controller log")
	}
	n.HostUUID = sample.HostUUID
	var local domain.Node
	if e = a.store.View(func(st *domain.State) error { local = st.Nodes[domain.LocalNode]; return nil }); e != nil {
		return e
	}
	if local.HostUUID == "" {
		local.HostUUID, e = a.host.Identity(req.Context())
		if req.Context().Err() != nil {
			return req.Context().Err()
		}
	}
	e = a.as(req, true, func(st *domain.State, u domain.User) error {
		if e := requireAdmin(u); e != nil {
			return e
		}
		current := st.Nodes[domain.LocalNode]
		if current.HostUUID == "" {
			if local.HostUUID == "" && st.NodeInUse(domain.LocalNode) {
				return problem(503, "unable to identify the node owning existing local resources")
			}
			alreadyRegistered := false
			for _, registered := range st.Nodes {
				if registered.ID != domain.LocalNode && registered.HostUUID == local.HostUUID {
					alreadyRegistered = true
					break
				}
			}
			if !alreadyRegistered && local.HostUUID != "" {
				current.HostUUID = local.HostUUID
				st.Nodes[current.ID] = current
			}
		}
		for _, existing := range st.Nodes {
			if existing.HostUUID == n.HostUUID || existing.Name == n.Name || existing.URI == uri {
				return problem(409, "node identity, name or endpoint already registered")
			}
		}
		st.Nodes[n.ID] = n
		return nil
	})
	if e == nil {
		reply(w, http.StatusCreated, n)
	}
	return e
}

func (a *App) changeNode(w http.ResponseWriter, req *http.Request) error {
	if req.Method == http.MethodDelete {
		return a.retireNode(w, req)
	}
	var body struct {
		Enabled *bool `json:"enabled"`
	}
	if e := decode(w, req, &body); e != nil {
		return e
	}
	if body.Enabled == nil {
		return problem(400, "enabled is required")
	}
	if err := a.admin(req); err != nil {
		return err
	}
	// Re-enabling a node must not overlap removal of its local network.
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	var n domain.Node
	err := a.as(req, true, func(st *domain.State, u domain.User) error {
		if e := requireAdmin(u); e != nil {
			return e
		}
		var ok bool
		n, ok = st.Nodes[req.PathValue("node")]
		if !ok {
			return domain.ErrNotFound
		}
		n.Enabled = *body.Enabled
		st.Nodes[n.ID] = n
		return nil
	})
	if err != nil {
		return err
	}
	reply(w, 200, n)
	return nil
}

func (a *App) owner(ctx context.Context, r domain.Resource) (*libvirt.Driver, error) {
	var node domain.Node
	e := a.store.View(func(st *domain.State) error {
		var ok bool
		node, ok = st.Nodes[r.Owner()]
		if !ok {
			return domain.ErrNotFound
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	return a.host.Bind(ctx, node)
}
