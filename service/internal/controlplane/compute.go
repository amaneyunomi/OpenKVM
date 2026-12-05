package controlplane

import (
	"log"
	"net/http"

	"openkvm/internal/domain"
)

func (a *App) hostInfo(w http.ResponseWriter, r *http.Request) error {
	if e := a.as(r, false, func(_ *domain.State, u domain.User) error { return requireAdmin(u) }); e != nil {
		return e
	}
	info, e := a.host.NodeInfo(r.Context())
	if e != nil {
		return problem(503, "libvirt unavailable")
	}
	reply(w, 200, info)
	return nil
}

func (a *App) action(w http.ResponseWriter, req *http.Request) error {
	op := req.PathValue("action")
	k := req.PathValue("kind")
	if op == "retry" {
		err := a.access(req, k, true, func(st *domain.State, r domain.Resource) error {
			if r.Phase != domain.PhaseError {
				return problem(409, "retry requires an error state")
			}
			r.Phase = domain.PhasePending
			r.Error = ""
			st.Resources[r.ID] = r
			return nil
		})
		if err == nil {
			a.jobs.Notify()
			w.WriteHeader(202)
		}
		return err
	}
	if k != domain.KindServer {
		return domain.ErrNotFound
	}
	switch op {
	case "start", "shutdown", "stop", "reboot", "suspend", "resume", "enable-console":
	default:
		return domain.ErrNotFound
	}
	a.hostMu.Lock()
	defer a.hostMu.Unlock()
	var res domain.Resource
	err := a.access(req, k, false, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady || st.References(r.ID) {
			return problem(409, "server not available")
		}
		res = r
		return nil
	})
	if err != nil {
		return err
	}
	driver, err := a.owner(req.Context(), res)
	if err != nil {
		return problem(503, "assigned KVM node unavailable")
	}
	if op == "enable-console" {
		err = driver.EnableConsole(req.Context(), res.ID)
	} else {
		err = driver.Power(req.Context(), res, op)
	}
	if err != nil {
		log.Print(err)
		return problem(409, "hypervisor rejected server action; inspect runtime state and host log")
	}
	w.WriteHeader(202)
	return nil
}

func (a *App) runtime(w http.ResponseWriter, req *http.Request) error {
	var res domain.Resource
	err := a.access(req, domain.KindServer, false, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady {
			return problem(409, "server not ready")
		}
		res = r
		return nil
	})
	if err != nil {
		return err
	}
	driver, err := a.owner(req.Context(), res)
	if err != nil {
		return problem(503, "assigned KVM node unavailable")
	}
	state, err := driver.PowerState(req.Context(), res.ID)
	if err != nil {
		log.Print(err)
		return problem(503, "unable to read hypervisor state")
	}
	reply(w, 200, map[string]string{"power_state": state})
	return nil
}
