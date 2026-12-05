package controlplane

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

// Pause conversion at the real command boundary, then exercise the HTTP API
// and ordinary worker while the snapshot still holds its source reservation.
func TestSnapshotDoesNotBlockOtherWork(t *testing.T) {
	t.Run("complete", func(t *testing.T) { exerciseBlockedSnapshot(t, false) })
	t.Run("cancel", func(t *testing.T) { exerciseBlockedSnapshot(t, true) })
}

func exerciseBlockedSnapshot(t *testing.T, cancelImage bool) {
	f := makeFixture(t)
	entered := make(chan struct{}, 1)
	proceed := make(chan struct{})
	driver := libvirt.New(f.dir, func(ctx context.Context, in io.Reader, command string, args ...string) (string, error) {
		if command != "qemu-img" || args[0] != "convert" {
			return f.host.run(ctx, in, command, args...)
		}
		entered <- struct{}{}
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-proceed:
			return "", os.WriteFile(args[len(args)-1], []byte("copy"), 0600)
		}
	})
	f.app = New(f.app.store, driver)
	f.http = f.app.Handler()
	other := domain.NewProject("another-project")
	source := domain.Resource{ID: domain.NewID(), ProjectID: f.project, Kind: domain.KindServer, Phase: domain.PhaseReady}
	unrelated := domain.Resource{ID: domain.NewID(), ProjectID: other.ID, Kind: domain.KindServer, Phase: domain.PhaseReady}
	image := domain.Resource{ID: domain.NewID(), ProjectID: f.project, Kind: domain.KindImage, SourceServerID: source.ID,
		Spec: domain.Spec{SizeBytes: 4}, Operation: domain.OperationSnapshot, Phase: domain.PhasePending}
	if err := f.app.store.Update(func(st *domain.State) error {
		st.Projects[other.ID] = other
		for _, r := range []domain.Resource{source, unrelated, image} {
			st.Resources[r.ID] = r
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.app.RunWorker(ctx)
	}()
	defer func() { stop(); <-done }()
	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot conversion did not start")
	}

	otherPath := "/v1/projects/" + other.ID + "/servers/" + unrelated.ID
	status := make(chan int, 1)
	go func() { status <- f.call("POST", otherPath+"/actions/start", f.admin, "").Code }()
	select {
	case code := <-status:
		if code != 202 {
			t.Fatalf("unrelated power request returned %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("snapshot blocked another project's power request")
	}
	waitPhase := func(kind, id, want string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for {
			r := f.read(kind, id)
			if r.Phase == want {
				return
			}
			if r.Phase == domain.PhaseError || time.Now().After(deadline) {
				t.Fatalf("%s stayed in %s, wanted %s: %s", kind, r.Phase, want, r.Error)
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	volume := f.create("volumes", `{"name":"independent","spec":{"disk_gib":1}}`)
	waitPhase("volumes", volume.ID, domain.PhaseReady)
	f.request("POST", f.base()+"servers/"+source.ID+"/actions/start", f.admin, "", 409, nil)
	f.request("DELETE", f.base()+"servers/"+source.ID, f.admin, "", 409, nil)
	imagePath := f.base() + "images/" + image.ID
	if cancelImage {
		for range 2 {
			var result domain.Resource
			f.request("DELETE", imagePath, f.admin, "", 202, &result)
			if result.Operation != domain.OperationCancelSnapshot {
				t.Fatal("cancelled conversion lost its source reservation")
			}
		}
		f.request("POST", f.base()+"servers/"+source.ID+"/actions/start", f.admin, "", 409, nil)
	}
	close(proceed)
	if cancelImage {
		deadline := time.Now().Add(5 * time.Second)
		for f.call("GET", imagePath, f.admin, "").Code != 404 {
			if time.Now().After(deadline) {
				t.Fatal("cancelled snapshot was not removed")
			}
			time.Sleep(10 * time.Millisecond)
		}
		for _, suffix := range []string{".raw", ".raw.tmp"} {
			if _, err := os.Stat(filepath.Join(f.dir, image.ID+suffix)); !os.IsNotExist(err) {
				t.Fatalf("cancelled snapshot output remains: %v", err)
			}
		}
	} else {
		waitPhase("images", image.ID, domain.PhaseReady)
		if got := f.read("images", image.ID).SHA256; got != digest("copy") {
			t.Fatalf("incorrect snapshot digest %s", got)
		}
	}
	f.request("POST", f.base()+"servers/"+source.ID+"/actions/start", f.admin, "", 202, nil)
}
