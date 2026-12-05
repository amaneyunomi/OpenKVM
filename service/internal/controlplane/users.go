package controlplane

import (
	"net/http"
	"sort"

	"openkvm/internal/domain"
)

func (a *App) users(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		Name     string
		Password string
		Admin    bool
	}
	write := r.Method == "POST"
	var result any
	if write {
		if err := decode(w, r, &req); err != nil {
			return err
		}
	}
	err := a.as(r, write, func(st *domain.State, actor domain.User) error {
		if e := requireAdmin(actor); e != nil {
			return e
		}
		if !write {
			list := []domain.User{}
			for _, u := range st.Users {
				list = append(list, u.User)
			}
			sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
			result = list
			return nil
		}
		if !domain.ValidName(req.Name) {
			return problem(400, "invalid user name")
		}
		for _, u := range st.Users {
			if u.Name == req.Name {
				return problem(409, "user name already exists")
			}
		}
		u := domain.Account{User: domain.User{ID: domain.NewID(), Name: req.Name, Admin: req.Admin}}
		if e := setPassword(&u, req.Password); e != nil {
			return e
		}
		st.Users[u.ID] = u
		result = u.User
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

func (a *App) updateUser(w http.ResponseWriter, r *http.Request) error {
	var req struct {
		Password *string
		Disabled *bool
	}
	if err := decode(w, r, &req); err != nil {
		return err
	}
	var result domain.User
	err := a.as(r, true, func(st *domain.State, actor domain.User) error {
		uid := r.PathValue("user")
		if !actor.Admin && (uid != actor.ID || req.Disabled != nil) {
			return problem(403, "permission denied")
		}
		u, ok := st.Users[uid]
		if !ok {
			return domain.ErrNotFound
		}
		if req.Password == nil && req.Disabled == nil {
			return problem(400, "empty update")
		}
		if req.Disabled != nil {
			if actor.ID == uid && *req.Disabled {
				return problem(409, "cannot disable current administrator")
			}
			u.Disabled = *req.Disabled
		}
		if req.Password != nil {
			if e := setPassword(&u, *req.Password); e != nil {
				return e
			}
		}
		st.Users[uid] = u
		revokeUserSessions(st, uid)
		result = u.User
		return nil
	})
	if err == nil {
		reply(w, 200, result)
	}
	return err
}

func (a *App) deleteUser(w http.ResponseWriter, r *http.Request) error {
	err := a.as(r, true, func(st *domain.State, actor domain.User) error {
		if e := requireAdmin(actor); e != nil {
			return e
		}
		uid := r.PathValue("user")
		if uid == actor.ID {
			return problem(409, "cannot delete current administrator")
		}
		if _, ok := st.Users[uid]; !ok {
			return domain.ErrNotFound
		}
		delete(st.Users, uid)
		for _, p := range st.Projects {
			delete(p.Members, uid)
		}
		revokeUserSessions(st, uid)
		return nil
	})
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}

func revokeUserSessions(st *domain.State, uid string) {
	for k, s := range st.Sessions {
		if s.UserID == uid {
			delete(st.Sessions, k)
		}
	}
}
