package controlplane

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"net/http"
	"strings"
	"time"

	"openkvm/internal/domain"
)

func digest(s string) string { sum := sha256.Sum256([]byte(s)); return hex.EncodeToString(sum[:]) }
func token() string          { var b [32]byte; rand.Read(b[:]); return hex.EncodeToString(b[:]) }
func passwordHash(password, salt string) string {
	hash, err := pbkdf2.Key(sha256.New, password, []byte(salt), 600000, 32)
	if err != nil {
		panic(err)
	}
	return hex.EncodeToString(hash)
}

func setPassword(a *domain.Account, password string) error {
	if len(password) < 12 || len(password) > 1024 {
		return problem(400, "password must be 12 to 1024 bytes")
	}
	assignPassword(a, password)
	return nil
}

func assignPassword(a *domain.Account, password string) {
	a.Salt = token()
	a.Hash = passwordHash(password, a.Salt)
}

func bearer(r *http.Request) string {
	s := strings.Fields(r.Header.Get("Authorization"))
	if len(s) != 2 || !strings.EqualFold(s[0], "Bearer") || len(s[1]) != 64 {
		return ""
	}
	return digest(s[1])
}

func (a *App) as(r *http.Request, write bool, f func(*domain.State, domain.User) error) error {
	return a.asSession(bearer(r), write, f)
}

// asSession authorizes by the stored session digest. Download tickets keep
// only this digest, so logout or revocation also invalidates them.
func (a *App) asSession(key string, write bool, f func(*domain.State, domain.User) error) error {
	if key == "" {
		return problem(401, "valid bearer token required")
	}
	run := a.store.View
	if write {
		run = a.store.Update
	}
	return run(func(st *domain.State) error {
		s, ok := st.Sessions[key]
		u, found := st.Users[s.UserID]
		if !ok || !found || u.Disabled || !s.Expires.After(time.Now()) {
			return problem(401, "valid bearer token required")
		}
		return f(st, u.User)
	})
}

func requireAdmin(u domain.User) error {
	if !u.Admin {
		return problem(403, "administrator required")
	}
	return nil
}

func (a *App) login(w http.ResponseWriter, r *http.Request) error {
	select {
	case a.logins <- struct{}{}:
		defer func() { <-a.logins }()
	default:
		return problem(429, "login capacity exceeded")
	}
	var req struct {
		Name     string `json:"name"`
		Password string `json:"password"`
	}
	if err := decode(w, r, &req); err != nil {
		return err
	}
	if len(req.Password) > 1024 {
		return problem(400, "password too long")
	}
	found := domain.Account{Salt: strings.Repeat("0", 64)}
	err := a.store.View(func(st *domain.State) error {
		for _, u := range st.Users {
			if u.Name == req.Name {
				found = u
				break
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	hash := passwordHash(req.Password, found.Salt)
	if subtle.ConstantTimeCompare([]byte(found.Hash), []byte(hash)) != 1 || found.Disabled {
		return problem(401, "invalid credentials")
	}
	t := token()
	expires := time.Now().UTC().Add(12 * time.Hour)
	err = a.store.Update(func(st *domain.State) error {
		u := st.Users[found.ID]
		if u.Hash != found.Hash || u.Disabled {
			return problem(401, "invalid credentials")
		}
		for k, s := range st.Sessions {
			if !s.Expires.After(time.Now()) {
				delete(st.Sessions, k)
			}
		}
		st.Sessions[digest(t)] = domain.Session{UserID: found.ID, Expires: expires}
		return nil
	})
	if err == nil {
		reply(w, 201, map[string]any{"token": t, "expires_at": expires, "user": found.User})
	}
	return err
}
