package controlplane

import (
	"encoding/json"
	"slices"
	"testing"

	"openkvm/internal/domain"
)

func TestSecurityGroupLifecycle(t *testing.T) {
	fabric := &testOVN{}
	f := migrationFixtureWithFabric(t, fabric)
	sg := f.create("security-groups", `{"name":"web"}`)
	base := f.base() + "security-groups/" + sg.ID
	path := f.path + "/security-groups"
	binding := `{"security_group_ids":["` + sg.ID + `"]}`
	f.request("PUT", path, f.admin, binding, 409, nil)
	f.app.jobs.Reconcile(t.Context())
	rules := `{"rules":[{"direction":"egress","protocol":"udp","remote_cidr":"192.0.2.8/32","port_min":53,"port_max":53}]}`
	for _, bad := range []string{
		`{}`, `{"rules":null}`, `{"rules":[{"direction":"foo","protocol":"any"}]}`,
		`{"rules":[{"direction":"ingress","protocol":"tcp","port_min":0,"port_max":0}]}`,
		`{"rules":[{"direction":"ingress","protocol":"tcp","port_max":443}]}`,
		`{"rules":[{"direction":"ingress","protocol":"icmp","port_min":1,"port_max":2}]}`,
		`{"rules":[{"direction":"ingress","protocol":"any","remote_cidr":"::/0"}]}`,
		`{"rules":[{"direction":"ingress","protocol":"any"},{"direction":"ingress","protocol":"any","remote_cidr":"0.0.0.0/0"}]}`,
	} {
		f.request("PUT", base+"/rules", f.admin, bad, 400, nil)
	}
	f.request("PUT", base+"/rules", f.admin, rules, 202, nil)
	f.app.jobs.Reconcile(t.Context())
	if g := f.read("security-groups", sg.ID); g.Phase != domain.PhaseReady || len(g.Spec.Rules) != 1 || g.Spec.Rules[0].PortMin != 53 {
		t.Fatal(g)
	}
	f.request("PUT", path, f.admin, `{}`, 400, nil)
	f.request("PUT", path, f.admin, binding, 202, nil)
	f.request("DELETE", base, f.admin, "", 409, nil)
	fabric.failMembership = true
	f.app.jobs.Reconcile(t.Context())
	vm := f.read("servers", f.vm.ID)
	if vm.Phase != domain.PhaseError || len(vm.Spec.SecurityGroupIDs) != 0 || !slices.Equal(vm.PendingSecurityGroupIDs, []string{sg.ID}) {
		t.Fatal(vm)
	}
	f.request("DELETE", base, f.admin, "", 409, nil)
	f.request("POST", f.path+"/actions/retry", f.admin, "", 202, nil)
	f.app.store.Close()
	db, err := f.openStore()
	if err != nil {
		t.Fatal(err)
	}
	f.app = New(db, f.driver)
	f.http = f.app.Handler()
	fabric.failMembership = false
	f.app.jobs.Reconcile(t.Context())
	vm = f.read("servers", f.vm.ID)
	if vm.Phase != domain.PhaseReady || !slices.Equal(vm.Spec.SecurityGroupIDs, []string{sg.ID}) || len(vm.PendingSecurityGroupIDs) != 0 {
		t.Fatal(vm)
	}

	var project domain.Project
	f.request("POST", "/v1/projects", f.admin, `{"name":"other-project"}`, 201, &project)
	foreignPath := "/v1/projects/" + project.ID + "/security-groups"
	var foreign domain.Resource
	f.request("POST", foreignPath, f.admin, `{"name":"web"}`, 202, &foreign)
	f.app.jobs.Reconcile(t.Context())
	f.request("GET", foreignPath+"/"+sg.ID, f.admin, "", 404, nil)
	f.request("PUT", foreignPath+"/"+sg.ID+"/rules", f.admin, rules, 404, nil)
	f.request("PUT", path, f.admin, `{"security_group_ids":["`+foreign.ID+`"]}`, 409, nil)
	var user domain.User
	f.request("POST", "/v1/users", f.admin, `{"name":"member","password":"private-test-pass"}`, 201, &user)
	member := f.login("member", "private-test-pass")
	f.request("GET", base, member, "", 404, nil)
	f.request("PUT", f.base()+"members/"+user.ID, f.admin, "", 204, nil)
	f.request("GET", base, member, "", 200, nil)
	f.request("GET", foreignPath, member, "", 404, nil)

	nat := f.create("networks", `{"name":"legacy","spec":{"network_mode":"nat"}}`)
	f.app.jobs.Reconcile(t.Context())
	spec := vm.Spec
	spec.NetworkID = nat.ID
	body, _ := json.Marshal(map[string]any{"name": "nat", "spec": spec})
	f.request("POST", f.base()+"servers", member, string(body), 409, nil)
	spec.NetworkID = f.net.ID
	body, _ = json.Marshal(map[string]any{"name": "protected", "spec": spec})
	var protected domain.Resource
	f.request("POST", f.base()+"servers", member, string(body), 202, &protected)
	f.app.jobs.Reconcile(t.Context())
	if f.read("servers", protected.ID).Phase != domain.PhaseReady {
		t.Fatal("protected create failed")
	}
	f.request("PUT", path, member, `{"security_group_ids":[]}`, 202, nil)
	f.app.jobs.Reconcile(t.Context())
	f.request("DELETE", base, member, "", 409, nil)
	f.request("DELETE", f.base()+"servers/"+protected.ID, member, "", 202, nil)
	f.app.jobs.Reconcile(t.Context())
	f.request("DELETE", base, member, "", 202, nil)
	f.app.jobs.Reconcile(t.Context())
	f.request("GET", base, member, "", 404, nil)
}
