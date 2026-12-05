package controlplane

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
	"openkvm/internal/store"
	"openkvm/internal/testpostgres"
)

// The double implements the host command boundary. HTTP, database transactions,
// uploads, image files and worker transitions use the production implementation.
type testHost struct {
	definitions map[string]string
	active      map[string]bool
	failStart   bool
}

func (h *testHost) run(_ context.Context, in io.Reader, cmd string, args ...string) (string, error) {
	if cmd == "qemu-img" && args[0] == "create" {
		return "", os.WriteFile(args[len(args)-2], []byte("test disk"), 0600)
	}
	if cmd == "genisoimage" && len(args) > 2 && args[1] == "-output" {
		return "", os.WriteFile(args[2], []byte("test seed"), 0600)
	}
	if cmd != "virsh" {
		return "", errors.New("unexpected command: " + cmd)
	}
	op := args[2]
	name := args[len(args)-1]
	network := strings.HasPrefix(op, "net-")
	if (op == "destroy" || op == "undefine") && slices.Contains(args, "--domain") {
		for n, def := range h.definitions {
			if strings.Contains(def, "<uuid>"+name+"</uuid>") {
				name = n
				break
			}
		}
	}
	switch strings.TrimPrefix(op, "net-") {
	case "capabilities":
		return testCapabilities("aaaaaaaa-0000-4000-8000-000000000001"), nil
	case "nodeinfo":
		return "CPU(s): 8\nMemory size: 8388608 KiB", nil
	case "nodememstats":
		return "free: 7340032 KiB", nil
	case "domstats":
		return "", nil
	case "list":
		var names []string
		for n, def := range h.definitions {
			if strings.Contains(def, "<network>") != network {
				continue
			}
			if slices.Contains(args, "--all") || h.active[n] {
				if slices.Contains(args, "--uuid") {
					var d struct {
						UUID string `xml:"uuid"`
					}
					if err := xml.Unmarshal([]byte(def), &d); err != nil {
						return "", err
					}
					n = d.UUID
				}
				names = append(names, n)
			}
		}
		return strings.Join(names, "\n"), nil
	case "dominfo":
		var d struct {
			UUID string `xml:"uuid"`
		}
		if err := xml.Unmarshal([]byte(h.definitions[name]), &d); err != nil {
			return "", err
		}
		power := "shut off"
		if h.active[name] {
			power = "running"
		}
		return fmt.Sprintf("Name: %s\nUUID: %s\nState: %s\nPersistent: yes\nManaged save: no", name, d.UUID, power), nil
	case "define":
		body, e := io.ReadAll(in)
		if e != nil {
			return "", e
		}
		var x struct {
			Name string `xml:"name"`
		}
		if e = xml.Unmarshal(body, &x); e != nil {
			return "", e
		}
		h.definitions[x.Name] = string(body)
	case "autostart":
	case "start":
		if h.failStart {
			return "", errors.New("injected start error")
		}
		h.active[name] = true
	case "destroy", "shutdown":
		h.active[name] = false
	case "undefine":
		delete(h.definitions, name)
	case "domstate":
		if h.active[name] {
			return "running", nil
		}
		return "shut off", nil
	default:
		return "", errors.New("unexpected virsh operation: " + op)
	}
	return "", nil
}

func testCapabilities(id string) string {
	return "<capabilities><host><uuid>" + id + "</uuid></host><guest><arch name='x86_64'><domain type='kvm'/></arch></guest></capabilities>"
}

type fixture struct {
	t       *testing.T
	app     *App
	host    *testHost
	http    http.Handler
	admin   string
	project string
	dir     string
	dsn     string
}

func makeFixture(t *testing.T) *fixture {
	t.Helper()
	dir := t.TempDir()
	f := &fixture{t: t, dir: dir}
	if os.Getenv("OPENKVM_TEST_POSTGRES_URL") != "" {
		f.dsn = testpostgres.Database(t)
	}
	s, e := f.openStore()
	if e != nil {
		t.Fatal(e)
	}
	h := &testHost{definitions: map[string]string{}, active: map[string]bool{}}
	a := New(s, libvirt.New(dir, h.run))
	if e = a.Initialize("admin", "test-password-123", BootstrapAdmin); e != nil {
		t.Fatal(e)
	}
	f.app, f.host, f.http = a, h, a.Handler()
	t.Cleanup(func() { f.app.store.Close() })
	f.admin = f.login("admin", "test-password-123")
	var ps []domain.Project
	f.request("GET", "/v1/projects", f.admin, "", 200, &ps)
	f.project = ps[0].ID
	return f
}

func (f *fixture) openStore() (*store.Store, error) {
	if f.dsn != "" {
		return store.OpenPostgres(f.dsn)
	}
	return store.Open(f.dir)
}

func (f *fixture) call(method, path, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.http.ServeHTTP(w, r)
	return w
}

func (f *fixture) request(method, path, token, body string, code int, out any) {
	f.t.Helper()
	w := f.call(method, path, token, body)
	if w.Code != code {
		f.t.Fatalf("%s %s got %d, want %d: %s", method, path, w.Code, code, w.Body.String())
	}
	if out != nil {
		if e := json.Unmarshal(w.Body.Bytes(), out); e != nil {
			f.t.Fatal(e)
		}
	}
}

func (f *fixture) login(name, password string) string {
	var out struct{ Token string }
	body, _ := json.Marshal(map[string]string{"name": name, "password": password})
	f.request("POST", "/v1/sessions", "", string(body), 201, &out)
	return out.Token
}

func (f *fixture) base() string { return "/v1/projects/" + f.project + "/" }
func (f *fixture) create(kind, body string) domain.Resource {
	f.t.Helper()
	var r domain.Resource
	f.request("POST", f.base()+kind, f.admin, body, 202, &r)
	return r
}

func (f *fixture) read(kind, id string) domain.Resource {
	f.t.Helper()
	var r domain.Resource
	f.request("GET", f.base()+kind+"/"+id, f.admin, "", 200, &r)
	return r
}

func TestResourceLifecycleAndRecovery(t *testing.T) {
	f := makeFixture(t)
	ctx := context.Background()
	img := f.create("images", `{"name":"boot","spec":{"size_bytes":4}}`)
	ip := f.base() + "images/" + img.ID
	f.request("PUT", ip+"/data", f.admin, "123", 400, nil)
	f.request("PUT", ip+"/data", f.admin, "1234", 200, &img)
	if img.SHA256 != digest("1234") {
		t.Fatal(img)
	}
	f.request("PUT", ip+"/data", f.admin, "4321", 409, nil)
	if got := f.call("GET", ip+"/data", f.admin, ""); got.Code != 200 || got.Body.String() != "1234" {
		t.Fatal(got)
	}
	net := f.create("networks", `{"name":"private"}`)
	v := f.create("volumes", `{"name":"data","spec":{"disk_gib":2}}`)
	f.app.jobs.Reconcile(ctx)
	raw, _ := json.Marshal(map[string]any{"name": "vm", "spec": domain.Spec{ImageID: img.ID, NetworkID: net.ID, VolumeIDs: []string{v.ID}, DiskGiB: 1, VCPUs: 1, MemoryMiB: 512}})
	vm := f.create("servers", string(raw))
	vmPath := f.base() + "servers/" + vm.ID
	f.host.failStart = true
	f.app.jobs.Reconcile(ctx)
	if f.read("servers", vm.ID).Phase != "error" {
		t.Fatal("missing error")
	}
	f.host.failStart = false
	f.request("POST", vmPath+"/actions/retry", f.admin, "", 202, nil)
	// Reopen the database between enqueue and dispatch.
	f.app.store.Close()
	s, e := f.openStore()
	if e != nil {
		t.Fatal(e)
	}
	f.app = New(s, libvirt.New(f.dir, f.host.run))
	f.http = f.app.Handler()
	f.app.jobs.Reconcile(ctx)
	if f.read("servers", vm.ID).Phase != "ready" || !f.host.active["openkvm-"+vm.ID] {
		t.Fatal("pending operation did not resume")
	}
	if def := f.host.definitions["openkvm-"+vm.ID]; !strings.Contains(def, `dev="vdb"`) || !strings.Contains(def, `type="kvm"`) {
		t.Fatal(def)
	}
	vp := f.base() + "volumes/" + v.ID
	f.request("DELETE", vp, f.admin, "", 409, nil)
	f.request("DELETE", ip, f.admin, "", 409, nil)
	f.request("POST", vmPath+"/snapshots", f.admin, `{"name":"busy"}`, 409, nil)
	f.request("POST", vmPath+"/actions/shutdown", f.admin, "", 202, nil)
	f.request("DELETE", vmPath+"/volumes/"+v.ID, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	if len(f.read("servers", vm.ID).Spec.VolumeIDs) != 0 {
		t.Fatal("detach failed")
	}
	f.request("PUT", vmPath+"/volumes/"+v.ID, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	f.request("DELETE", vmPath, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(ctx)
	f.request("GET", vmPath, f.admin, "", 404, nil)
	if _, e = os.Stat(filepath.Join(f.dir, v.ID+".qcow2")); e != nil {
		t.Fatal("attached volume lost", e)
	}
	for _, p := range []string{vp, ip, f.base() + "networks/" + net.ID} {
		f.request("DELETE", p, f.admin, "", 202, nil)
	}
	f.app.jobs.Reconcile(ctx)
	var q struct{ Used domain.Quota }
	f.request("GET", f.base()+"quota", f.admin, "", 200, &q)
	if q.Used != (domain.Quota{}) {
		t.Fatal(q)
	}
}

func TestProjectIsolationRevocationAndQuota(t *testing.T) {
	f := makeFixture(t)
	var u domain.User
	f.request("POST", "/v1/users", f.admin, `{"name":"member","password":"test-password-456"}`, 201, &u)
	key := f.login("member", "test-password-456")
	f.request("GET", f.base()+"images", key, "", 404, nil)
	f.request("GET", "/v1/users", key, "", 403, nil)
	f.request("PUT", f.base()+"members/"+u.ID, f.admin, "", 204, nil)
	f.request("PUT", f.base()+"quota", f.admin, `{"images":1,"disk_gib":1}`, 200, nil)
	body := `{"name":"test","spec":{"size_bytes":1024}}`
	codes := make(chan int, 8)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); codes <- f.call("POST", f.base()+"images", key, body).Code }()
	}
	wg.Wait()
	close(codes)
	success := 0
	for code := range codes {
		switch code {
		case 202:
			success++
		case 409:
		default:
			t.Fatal(code)
		}
	}
	if success != 1 {
		t.Fatal(success)
	}
	var p domain.Project
	f.request("POST", "/v1/projects", f.admin, `{"name":"other"}`, 201, &p)
	var list []domain.Resource
	f.request("GET", f.base()+"images", key, "", 200, &list)
	f.request("GET", "/v1/projects/"+p.ID+"/images/"+list[0].ID, f.admin, "", 404, nil)
	f.request("PATCH", "/v1/users/"+u.ID, f.admin, `{"disabled":true}`, 200, nil)
	f.request("GET", "/v1/me", key, "", 401, nil)
	f.request("DELETE", "/v1/projects/"+f.project, f.admin, "", 409, nil)
	f.request("DELETE", "/v1/users/"+u.ID, f.admin, "", 204, nil)
}

func TestUploadRollback(t *testing.T) {
	f := makeFixture(t)
	img := f.create("images", `{"name":"raw","spec":{"size_bytes":4}}`)
	p := f.base() + "images/" + img.ID + "/data"
	req := httptest.NewRequest("PUT", p, strings.NewReader("12345"))
	req.ContentLength = -1
	req.Header.Set("Authorization", "Bearer "+f.admin)
	w := httptest.NewRecorder()
	f.http.ServeHTTP(w, req)
	if w.Code != 413 || f.read("images", img.ID).Phase != "awaiting_upload" {
		t.Fatal(w.Code)
	}
	if _, e := os.Stat(f.app.host.ImagePath(img.ID) + ".part"); !os.IsNotExist(e) {
		t.Fatal(e)
	}
}
