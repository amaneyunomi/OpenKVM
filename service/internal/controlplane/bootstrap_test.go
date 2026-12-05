package controlplane

import (
	"testing"

	"openkvm/internal/domain"
)

func TestConfiguredAdminCredentials(t *testing.T) {
	f := makeFixture(t)
	var original domain.User
	f.request("GET", "/v1/me", f.admin, "", 200, &original)
	if err := f.app.Initialize("admin", "admin", ConfigureTrackedAdmin); err != nil {
		t.Fatal(err)
	}
	f.request("GET", "/v1/me", f.admin, "", 200, nil)
	apply := func(name, password string) {
		t.Helper()
		if err := f.app.Initialize(name, password, ConfigureAdmin); err != nil {
			t.Fatal(err)
		}
	}
	apply("admin", "admin")
	f.request("GET", "/v1/me", f.admin, "", 401, nil)
	session := f.login("admin", "admin")
	f.request("PATCH", "/v1/users/"+original.ID, session, `{"password":"changed-in-console"}`, 200, nil)
	session = f.login("admin", "changed-in-console")
	apply("admin", "admin")
	f.request("GET", "/v1/me", session, "", 200, nil)
	f.request("POST", "/v1/users", session, `{"name":"occupied","password":"another-password"}`, 201, nil)
	if err := f.app.Initialize("occupied", "different", ConfigureAdmin); err == nil {
		t.Fatal("accepted a username collision")
	}
	f.request("GET", "/v1/me", session, "", 200, nil)
	apply("operator", "admin")
	f.request("GET", "/v1/me", session, "", 401, nil)
	session = f.login("operator", "changed-in-console")
	apply("operator", "new-password")
	f.request("GET", "/v1/me", session, "", 401, nil)
	session = f.login("operator", "new-password")
	var me domain.User
	f.request("GET", "/v1/me", session, "", 200, &me)
	if me.ID != original.ID || !me.Admin {
		t.Fatal("configured administrator lost identity")
	}
	var projects []domain.Project
	f.request("GET", "/v1/projects", session, "", 200, &projects)
	if len(projects) != 1 || !projects[0].Members[me.ID] {
		t.Fatal("administrator lost default project membership")
	}
}
