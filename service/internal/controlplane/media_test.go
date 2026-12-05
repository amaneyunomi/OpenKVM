package controlplane

import (
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"

	"openkvm/internal/domain"
)

func TestISOInstallationLifecycle(t *testing.T) {
	f := makeFixture(t)
	media := make([]byte, 17*2048)
	img := f.create("images", fmt.Sprintf(`{"name":"installer","spec":{"image_format":"iso","size_bytes":%d}}`, len(media)))
	path := f.base() + "images/" + img.ID
	f.request("PUT", path+"/data", f.admin, string(media), 400, nil)
	if f.read("images", img.ID).Phase != domain.PhaseAwaitingUpload {
		t.Fatal("invalid upload was published")
	}
	copy(media[16*2048:], "\x01CD001\x01")
	f.request("PUT", path+"/data", f.admin, string(media), 200, &img)
	got := f.call("GET", path+"/data", f.admin, "")
	if got.Body.String() != string(media) || !strings.Contains(got.Header().Get("Content-Disposition"), img.ID+".iso") {
		t.Fatal("download does not match the installation medium")
	}
	network := f.create("networks", `{"name":"private"}`)
	f.app.jobs.Reconcile(t.Context())
	vm := f.create("servers", fmt.Sprintf(`{"name":"install","spec":{"image_id":"%s","network_id":"%s","disk_gib":1,"vcpus":1,"memory_mib":512}}`, img.ID, network.ID))
	f.app.jobs.Reconcile(t.Context())
	server := f.base() + "servers/" + vm.ID
	def := f.host.definitions["openkvm-"+vm.ID]
	if !strings.Contains(def, `<boot dev="hd"/><boot dev="cdrom"/>`) || !strings.Contains(def, img.ID+".raw") || strings.Count(def, "<readonly/>") != 2 {
		t.Fatal(def)
	}
	f.request("GET", server+"/console", "", "", 401, nil)
	req := httptest.NewRequest("GET", "/v1/projects/"+domain.NewID()+"/servers/"+vm.ID+"/console", nil)
	req.Header.Set("Sec-WebSocket-Protocol", "binary, openkvm."+f.admin)
	rec := httptest.NewRecorder()
	f.http.ServeHTTP(rec, req)
	if rec.Code != 404 {
		t.Fatalf("wrong-project console returned %d", rec.Code)
	}
	f.request("DELETE", path, f.admin, "", 409, nil)
	f.request("DELETE", server+"/installation-media", f.admin, "", 409, nil)
	f.request("POST", server+"/snapshots", f.admin, `{"name":"bad","image_format":"iso"}`, 400, nil)
	f.request("POST", server+"/actions/shutdown", f.admin, "", 202, nil)
	f.request("DELETE", server+"/installation-media", f.admin, "", 202, nil)
	f.app.jobs.Reconcile(t.Context())
	gotVM := f.read("servers", vm.ID)
	def = f.host.definitions["openkvm-"+vm.ID]
	if gotVM.Phase != domain.PhaseReady || gotVM.Spec.ImageID != "" || strings.Contains(def, img.ID+".raw") || strings.Count(def, "<readonly/>") != 1 {
		t.Fatalf("eject did not preserve the seed: %v %s", gotVM, def)
	}
	f.request("DELETE", path, f.admin, "", 202, nil)
}
