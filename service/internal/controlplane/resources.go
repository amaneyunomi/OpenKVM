package controlplane

import (
	"net/http"
	"sort"
	"time"

	"openkvm/internal/domain"
)

func (a *App) collection(w http.ResponseWriter, req *http.Request) error {
	k := req.PathValue("kind")
	if !domain.KnownKind(k) {
		return domain.ErrNotFound
	}
	write := req.Method == "POST"
	var body struct {
		Name string
		Spec domain.Spec
	}
	var result any
	var inventory domain.Inventory
	if write {
		if e := decode(w, req, &body); e != nil {
			return e
		}
		if k == domain.KindNetwork && body.Spec.NetworkMode == "" && a.host.OVNEnabled() {
			body.Spec.NetworkMode = domain.NetworkOVN
		}
		// Validate the request before probing hosts, then revalidate under the
		// write lock since resources and membership may change during I/O.
		requested := domain.Resource{Kind: k, Name: body.Name, Spec: body.Spec}
		err := a.as(req, false, func(st *domain.State, u domain.User) error {
			p, e := st.ProjectFor(u, req.PathValue("project"))
			if e != nil {
				return e
			}
			return st.Prepare(p, &requested)
		})
		if err != nil {
			return err
		}
		if (body.Spec.NetworkMode == domain.NetworkOVN || k == domain.KindSecurityGroup) && !a.host.OVNEnabled() {
			return problem(503, "OVN northbound database is not configured")
		}
		if k == domain.KindServer || k == domain.KindNetwork {
			inventory, err = a.inventory(req.Context(), requested.UsesOVN(), "")
		} else if k != domain.KindSecurityGroup {
			inventory.Disk, err = a.sharedDisk()
		}
		if err != nil {
			return err
		}
	}
	err := a.as(req, write, func(st *domain.State, u domain.User) error {
		p, e := st.ProjectFor(u, req.PathValue("project"))
		if e != nil {
			return e
		}
		if !write {
			list := []domain.Resource{}
			for _, r := range st.Resources {
				if r.Kind == k && r.ProjectID == p.ID {
					list = append(list, r)
				}
			}
			sort.Slice(list, func(i, j int) bool { return list[i].Created.Before(list[j].Created) })
			result = list
			return nil
		}
		r := domain.Resource{ID: domain.NewID(), Name: body.Name, ProjectID: p.ID, Kind: k, Spec: body.Spec, Phase: domain.PhasePending, Operation: domain.OperationCreate, Created: time.Now().UTC()}
		if e := st.Prepare(p, &r); e != nil {
			return e
		}
		if k == domain.KindServer || k == domain.KindNetwork {
			if e := st.Place(&r, inventory); e != nil {
				return e
			}
		} else if k != domain.KindSecurityGroup && max(r.Spec.SizeBytes, int64(r.Spec.DiskGiB)*domain.GiB) > st.SharedAvailableBytes(inventory.Disk) {
			return domain.Conflict("insufficient shared disk capacity")
		}
		st.Resources[r.ID] = r
		if !st.Usage(p.ID).Fits(p.Quota) {
			return problem(409, "project quota exceeded")
		}
		result = r
		return nil
	})
	if err == nil {
		code := 200
		if write {
			code = 202
			a.jobs.Notify()
		}
		reply(w, code, result)
	}
	return err
}

func (a *App) access(req *http.Request, k string, write bool, f func(*domain.State, domain.Resource) error) error {
	return a.as(req, write, func(st *domain.State, u domain.User) error {
		p, e := st.ProjectFor(u, req.PathValue("project"))
		if e != nil {
			return e
		}
		r, e := st.Lookup(p.ID, k, req.PathValue("id"))
		if e != nil {
			return e
		}
		return f(st, r)
	})
}

func (a *App) item(w http.ResponseWriter, req *http.Request) error {
	write := req.Method == "DELETE"
	var result domain.Resource
	err := a.access(req, req.PathValue("kind"), write, func(st *domain.State, r domain.Resource) error {
		if write {
			if st.References(r.ID) || r.Phase == domain.PhaseUploading || r.Migrating() || (r.Kind == domain.KindServer && st.HasFloatingIP(r.ID)) {
				return problem(409, "resource is in use")
			}
			// Cancellation shares the conversion queue. A running conversion
			// keeps the source fenced until its partial or final output is removed.
			cancelSnapshot := r.Operation == domain.OperationCancelSnapshot ||
				(r.Operation == domain.OperationSnapshot && r.Phase == domain.PhasePending)
			r.Phase = domain.PhasePending
			r.Operation = domain.OperationDelete
			if cancelSnapshot {
				r.Operation = domain.OperationCancelSnapshot
			}
			r.Error = ""
			st.Resources[r.ID] = r
		}
		result = r
		return nil
	})
	if err == nil {
		code := 200
		if write {
			code = 202
			a.jobs.Notify()
		}
		reply(w, code, result)
	}
	return err
}
