package controlplane

import (
	"net/http"
	"sort"

	"openkvm/internal/domain"
)

func (a *App) projects(w http.ResponseWriter, r *http.Request) error {
	var req struct{ Name string }
	write := r.Method == "POST"
	var result any
	if write {
		if e := decode(w, r, &req); e != nil {
			return e
		}
	}
	err := a.as(r, write, func(st *domain.State, u domain.User) error {
		if !write {
			list := []domain.Project{}
			for _, p := range st.Projects {
				if u.Admin || p.Members[u.ID] {
					list = append(list, p)
				}
			}
			sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
			result = list
			return nil
		}
		if e := requireAdmin(u); e != nil {
			return e
		}
		if !domain.ValidName(req.Name) {
			return problem(400, "invalid project name")
		}
		for _, p := range st.Projects {
			if p.Name == req.Name {
				return problem(409, "project name already exists")
			}
		}
		p := domain.NewProject(req.Name)
		st.Projects[p.ID] = p
		result = p
		return nil
	})
	if err == nil {
		code := 200
		if write {
			code = 201
		}
		reply(w, code, result)
	}
	return err
}

func (a *App) members(w http.ResponseWriter, r *http.Request) error {
	err := a.as(r, true, func(st *domain.State, u domain.User) error {
		if e := requireAdmin(u); e != nil {
			return e
		}
		p, ok := st.Projects[r.PathValue("project")]
		uid := r.PathValue("user")
		if _, exists := st.Users[uid]; !ok || !exists {
			return domain.ErrNotFound
		}
		if r.Method == "PUT" {
			p.Members[uid] = true
		} else {
			delete(p.Members, uid)
		}
		return nil
	})
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}

func (a *App) quota(w http.ResponseWriter, r *http.Request) error {
	// Older clients replace all the original fields without sending floating_ips.
	var body struct {
		domain.Quota
		FloatingIPs *int `json:"floating_ips"`
	}
	write := r.Method == "PUT"
	if write {
		if e := decode(w, r, &body); e != nil {
			return e
		}
	}
	var result map[string]domain.Quota
	err := a.as(r, write, func(st *domain.State, u domain.User) error {
		p, e := st.ProjectFor(u, r.PathValue("project"))
		if e != nil {
			return e
		}
		used := st.Usage(p.ID)
		if write {
			if e = requireAdmin(u); e != nil {
				return e
			}
			q := body.Quota
			q.FloatingIPs = p.Quota.FloatingIPs
			if body.FloatingIPs != nil {
				q.FloatingIPs = *body.FloatingIPs
			}
			if !used.Fits(q) {
				return problem(409, "limits below reserved usage")
			}
			p.Quota = q
			st.Projects[p.ID] = p
		}
		result = map[string]domain.Quota{"limit": p.Quota, "used": used}
		return nil
	})
	if err == nil {
		reply(w, 200, result)
	}
	return err
}

func (a *App) deleteProject(w http.ResponseWriter, r *http.Request) error {
	err := a.as(r, true, func(st *domain.State, u domain.User) error {
		if e := requireAdmin(u); e != nil {
			return e
		}
		pid := r.PathValue("project")
		if _, ok := st.Projects[pid]; !ok {
			return domain.ErrNotFound
		}
		for _, res := range st.Resources {
			if res.ProjectID == pid {
				return problem(409, "project still contains resources")
			}
		}
		delete(st.Projects, pid)
		return nil
	})
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}
