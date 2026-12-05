package controlplane

import (
	"errors"
	"strings"

	"openkvm/internal/domain"
)

type AdminPolicy int

const (
	BootstrapAdmin AdminPolicy = iota
	ConfigureAdmin
	// An automatically discovered default must not reset a legacy account
	// that has never been managed by the configuration file.
	ConfigureTrackedAdmin
)

func (a *App) Initialize(username, password string, policy AdminPolicy) error {
	err := a.store.Update(func(st *domain.State) error {
		for id, r := range st.Resources {
			legacyNetwork := r.Kind == domain.KindNetwork && r.NetworkNodes == nil
			if (r.Kind == domain.KindServer || legacyNetwork || r.Operation == domain.OperationSnapshot) && r.NodeID == "" {
				r.NodeID = domain.LocalNode
				if r.Kind == domain.KindNetwork {
					r.NetworkNodes = []string{domain.LocalNode}
				}
				st.Resources[id] = r
			}
		}
		if len(st.Users) > 0 && policy == BootstrapAdmin {
			return nil
		}
		if !domain.ValidName(username) || strings.TrimSpace(username) != username {
			return errors.New("invalid admin_username")
		}
		if len(password) == 0 || len(password) > 1024 {
			return errors.New("admin_password must be 1 to 1024 bytes")
		}
		if len(st.Users) > 0 {
			return updateConfiguredAdmin(st, username, password, policy)
		}
		admin := domain.Account{User: domain.User{ID: domain.NewID(), Name: username, Admin: true}}
		assignPassword(&admin, password)
		if policy != BootstrapAdmin {
			admin.ConfigPasswordHash = passwordHash(password, admin.ID)
		}
		st.Users[admin.ID] = admin
		p := domain.NewProject("default")
		for _, existing := range st.Projects {
			if existing.Name == "default" {
				p = existing
				break
			}
		}
		if p.Members == nil {
			p.Members = make(map[string]bool)
		}
		p.Members[admin.ID] = true
		st.Projects[p.ID] = p
		return nil
	})
	if err != nil {
		return err
	}
	return a.recoverUploads()
}

// Older stores created the initial administrator under the fixed name "admin".
func updateConfiguredAdmin(st *domain.State, username, password string, policy AdminPolicy) error {
	var admin domain.Account
	for _, u := range st.Users {
		if u.ConfigPasswordHash != "" {
			admin = u
			break
		}
		if u.Admin && u.Name == "admin" {
			admin = u
		}
	}
	if policy == ConfigureTrackedAdmin && admin.ConfigPasswordHash == "" {
		return nil
	}
	if admin.ID == "" {
		return errors.New("configured administrator is missing; omit admin_username to use existing database accounts")
	}
	for _, u := range st.Users {
		if u.Name == username && u.ID != admin.ID {
			return errors.New("admin_username is already in use")
		}
	}
	changed := admin.Name != username
	admin.Name = username
	// Compare the file with the last applied configuration so an ordinary
	// restart preserves a password set from the Web console.
	configured := passwordHash(password, admin.ID)
	if configured != admin.ConfigPasswordHash {
		if passwordHash(password, admin.Salt) != admin.Hash {
			assignPassword(&admin, password)
			changed = true
		}
		admin.ConfigPasswordHash = configured
	}
	st.Users[admin.ID] = admin
	if changed {
		revokeUserSessions(st, admin.ID)
	}
	return nil
}

func (a *App) recoverUploads() error {
	return a.store.Update(func(st *domain.State) error {
		for id, image := range st.Resources {
			if image.Kind != domain.KindImage || image.Phase != domain.PhaseUploading {
				continue
			}
			if err := a.host.DiscardUpload(id); err != nil {
				return err
			}
			image.Phase = domain.PhaseAwaitingUpload
			st.Resources[id] = image
		}
		return nil
	})
}
