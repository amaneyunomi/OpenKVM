package controlplane

import (
	"net/http"

	"openkvm/internal/domain"
)

func (a *App) allocateFloatingIP(w http.ResponseWriter, req *http.Request) error {
	var body struct {
		Name string `json:"name"`
	}
	if err := decode(w, req, &body); err != nil {
		return err
	}
	var out domain.Resource
	err := a.as(req, true, func(st *domain.State, u domain.User) error {
		project, err := st.ProjectFor(u, req.PathValue("project"))
		if err != nil {
			return err
		}
		pool := a.host.FloatingPool()
		if pool == nil || !a.host.OVNEnabled() {
			return problem(503, "external IPv4 pool is not configured")
		}
		out, err = st.AllocateFloatingIP(project.ID, body.Name, *pool)
		return err
	})
	if err == nil {
		reply(w, http.StatusCreated, out)
	}
	return err
}

func (a *App) releaseFloatingIP(w http.ResponseWriter, req *http.Request) error {
	err := a.access(req, domain.KindFloatingIP, true, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady || r.FloatingIP.ServerID != "" {
			return domain.Conflict("unbind the floating IP before releasing it")
		}
		delete(st.Resources, r.ID)
		return nil
	})
	if err == nil {
		w.WriteHeader(http.StatusNoContent)
	}
	return err
}

func (a *App) floatingBinding(w http.ResponseWriter, req *http.Request) error {
	bind := req.Method == http.MethodPut
	var body struct {
		ServerID string `json:"server_id"`
	}
	if bind {
		if err := decode(w, req, &body); err != nil {
			return err
		}
		if body.ServerID == "" {
			return domain.InvalidInput("server_id is required")
		}
	}
	// Serialize admission with last-binding gateway teardown. A new bind can
	// only observe the old complete uplink or reserve a new one after cleanup.
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	var out domain.Resource
	err := a.access(req, domain.KindFloatingIP, true, func(st *domain.State, r domain.Resource) error {
		out = r
		ip := r.FloatingIP
		if r.Phase == domain.PhasePending {
			if (bind && r.Operation == domain.OperationBindIP && ip.ServerID == body.ServerID) || (!bind && r.Operation == domain.OperationUnbindIP) {
				return nil
			}
			return domain.Conflict("floating IP operation is pending")
		}
		if bind {
			if ip.ServerID != "" {
				if ip.ServerID == body.ServerID && r.Phase == domain.PhaseReady {
					return nil
				}
				return domain.Conflict("unbind or retry the current floating IP association")
			}
			pool := a.host.FloatingPool()
			if pool == nil || !a.host.OVNEnabled() {
				return problem(503, "external IPv4 pool is not configured")
			}
			if err := st.BindFloatingIP(&r, body.ServerID, *pool); err != nil {
				return err
			}
		} else {
			if ip.ServerID == "" {
				return nil
			}
			r.Phase = domain.PhasePending
			r.Operation = domain.OperationUnbindIP
		}
		r.Error = ""
		st.Resources[r.ID] = r
		out = r
		return nil
	})
	if err == nil {
		code := http.StatusOK
		if out.Phase == domain.PhasePending {
			code = http.StatusAccepted
			a.jobs.Notify()
		}
		reply(w, code, out)
	}
	return err
}
