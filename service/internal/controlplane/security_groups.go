package controlplane

import (
	"net/http"

	"openkvm/internal/domain"
)

func (a *App) replaceRules(w http.ResponseWriter, req *http.Request) error {
	var body struct {
		Rules []domain.SecurityRule `json:"rules"`
	}
	if err := decode(w, req, &body); err != nil {
		return err
	}
	return a.queueSecurityChange(w, req, domain.KindSecurityGroup, domain.OperationRules, func(_ *domain.State, group *domain.Resource) error {
		if body.Rules == nil {
			return domain.InvalidInput("rules array required")
		}
		if err := domain.ValidateRules(body.Rules); err != nil {
			return err
		}
		group.Spec.Rules = body.Rules
		return nil
	})
}

func (a *App) replaceServerGroups(w http.ResponseWriter, req *http.Request) error {
	var body struct {
		IDs []string `json:"security_group_ids"`
	}
	if err := decode(w, req, &body); err != nil {
		return err
	}
	return a.queueSecurityChange(w, req, domain.KindServer, domain.OperationSecurityGroups, func(st *domain.State, vm *domain.Resource) error {
		if body.IDs == nil {
			return domain.InvalidInput("security_group_ids array required")
		}
		if vm.Port == nil {
			return domain.Conflict("security groups require an OVN port")
		}
		if err := st.CheckSecurityGroups(vm.ProjectID, vm.Port, body.IDs); err != nil {
			return err
		}
		vm.PendingSecurityGroupIDs = body.IDs
		return nil
	})
}

func (a *App) queueSecurityChange(w http.ResponseWriter, req *http.Request, kind, operation string, change func(*domain.State, *domain.Resource) error) error {
	var out domain.Resource
	err := a.access(req, kind, true, func(st *domain.State, r domain.Resource) error {
		if !a.host.OVNEnabled() {
			return problem(503, "OVN northbound database is not configured")
		}
		if r.Phase != domain.PhaseReady {
			return domain.Conflict("resource is busy or awaiting retry")
		}
		if err := change(st, &r); err != nil {
			return err
		}
		r.Operation = operation
		r.Phase = domain.PhasePending
		st.Resources[r.ID] = r
		out = r
		return nil
	})
	if err == nil {
		a.jobs.Notify()
		reply(w, http.StatusAccepted, out)
	}
	return err
}
