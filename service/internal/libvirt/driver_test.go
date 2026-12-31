package libvirt

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"openkvm/internal/domain"
)

func TestDefinitionEscapesDiskPath(t *testing.T) {
	h := Driver{dir: filepath.Join(t.TempDir(), "a&b")}
	vm := domain.Resource{Kind: "servers", ID: domain.NewID(), Spec: domain.Spec{NetworkID: domain.NewID(), MemoryMiB: 512, VCPUs: 1}}
	buf, e := h.definition(vm, "")
	if e != nil || !bytes.Contains(buf.Bytes(), []byte("a&amp;b")) || !bytes.Contains(buf.Bytes(), []byte(`<cpu mode="host-passthrough"/>`)) {
		t.Fatal(buf, e)
	}
}

func TestCPUModelDefinitionAndValidation(t *testing.T) {
	for _, bad := range []string{"-flag", "EPYC<bad>", "EPYC v1", strings.Repeat("a", 65)} {
		if _, err := ParseCPUModel(bad); err == nil {
			t.Fatalf("accepted invalid CPU model %q", bad)
		}
	}
	vm := domain.Resource{Kind: domain.KindServer, ID: domain.NewID(), Spec: domain.Spec{NetworkID: domain.NewID(), MemoryMiB: 512, VCPUs: 1}}
	for _, tc := range []struct{ raw, wantXML string }{
		{"", `<cpu mode="host-passthrough"/>`},
		{"host-passthrough", `<cpu mode="host-passthrough"/>`},
		{"host-model", `<cpu mode="host-model"/>`},
		{"EPYC", `<cpu mode="custom" match="exact"><model fallback="forbid">EPYC</model></cpu>`},
	} {
		model, err := ParseCPUModel(tc.raw)
		if err != nil {
			t.Fatal(tc.raw, err)
		}
		h := Driver{dir: t.TempDir()}
		buf, err := h.WithCPUModel(model).definition(vm, "")
		if err != nil || !bytes.Contains(buf.Bytes(), []byte(tc.wantXML)) {
			t.Fatalf("model %q produced %s (%v)", tc.raw, buf.String(), err)
		}
	}
}

func TestNoCloudSeedLifecycle(t *testing.T) {
	for _, tc := range []struct{ name, input, key string }{
		{"with-key", "ssh-ed25519  YWJjZGVm  operator", "ssh-ed25519 YWJjZGVm"},
		{"without-key", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			vm := domain.Resource{Kind: domain.KindServer, ID: domain.NewID(), Spec: domain.Spec{NetworkID: domain.NewID(), SSHPublicKey: tc.input}}
			h := Driver{dir: t.TempDir()}
			generated := 0
			var definition []byte
			h.run = func(_ context.Context, in io.Reader, cmd string, args ...string) (string, error) {
				switch cmd {
				case "qemu-img":
					return "", os.WriteFile(h.disk(vm.ID)+".tmp", nil, 0600)
				case "genisoimage":
					generated++
					if !slices.Equal(args[:7], []string{"-quiet", "-output", h.seed(vm.ID) + ".tmp", "-volid", "cidata", "-joliet", "-rock"}) {
						t.Fatalf("unexpected ISO options %v", args)
					}
					data, err := os.ReadFile(args[7])
					if err != nil {
						t.Fatal(err)
					}
					want := map[string]any{"instance-id": vm.ID, "local-hostname": "vm-" + vm.ID[:8]}
					wantUserData := "#cloud-config\n"
					if tc.key != "" {
						want["public-keys"] = map[string]any{"openkvm": tc.key}
						wantUserData += "ssh_authorized_keys:\n  - " + tc.key + "\n"
					}
					var meta map[string]any
					if err := json.Unmarshal(data, &meta); err != nil || !reflect.DeepEqual(meta, want) {
						t.Fatalf("invalid NoCloud metadata %s: %v", data, err)
					}
					userData, err := os.ReadFile(args[8])
					if err != nil || string(userData) != wantUserData {
						t.Fatalf("user-data %q: %v", userData, err)
					}
					return "", os.WriteFile(args[2], nil, 0600)
				case "virsh":
					switch args[2] {
					case "domstate":
						return "shut off", nil
					case "define":
						var err error
						definition, err = io.ReadAll(in)
						return "", err
					case "list", "start":
						return "", nil
					}
				}
				return "", fmt.Errorf("unexpected command %s %v", cmd, args)
			}
			if err := h.Create(t.Context(), vm, false); err != nil {
				t.Fatal(err)
			}
			if generated != 1 || !bytes.Contains(definition, []byte(h.seed(vm.ID))) {
				t.Fatal("new domain missing seed")
			}
			definition = nil
			if err := h.Reconfigure(t.Context(), vm); err != nil || !bytes.Contains(definition, []byte(h.seed(vm.ID))) {
				t.Fatal("reconfigure lost the seed", err)
			}
			if tc.key == "" {
				if err := os.Remove(h.seed(vm.ID)); err != nil {
					t.Fatal(err)
				}
				if err := h.Reconfigure(t.Context(), vm); err != nil || bytes.Contains(definition, []byte("cdrom")) {
					t.Fatal("legacy keyless domain with no seed", err)
				}
			}
		})
	}
}

func TestSnapshotClonePublishesOnlyCleanOverlay(t *testing.T) {
	// Omitting a new key must still remove inherited grants.
	vm := domain.Resource{ID: domain.NewID(), Kind: domain.KindServer, Spec: domain.Spec{ImageID: domain.NewID(), DiskGiB: 2}}
	h := Driver{dir: t.TempDir()}
	disk := h.disk(vm.ID)
	tmp := disk + ".tmp"
	failCleanup := true
	cleanups := 0
	h.run = func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
		switch cmd {
		case "qemu-img":
			want := []string{"create", "-f", "qcow2", "-F", "raw", "-b", h.ImagePath(vm.Spec.ImageID), tmp, "2G"}
			if !slices.Equal(args, want) {
				t.Fatalf("unexpected backing file or target: %v", args)
			}
			return "", os.WriteFile(tmp, []byte("overlay"), 0600)
		case "virt-customize":
			cleanups++
			want := []string{"--no-network", "--format", "qcow2", "-a", tmp,
				"--delete", "/root/.ssh/authorized_keys", "--delete", "/root/.ssh/authorized_keys2",
				"--delete", "/home/*/.ssh/authorized_keys", "--delete", "/home/*/.ssh/authorized_keys2"}
			if !slices.Equal(args, want) {
				t.Fatalf("unexpected offline cleanup: %v", args)
			}
			if failCleanup {
				return "", errors.New("guest filesystem inaccessible")
			}
			return "", nil
		default:
			t.Fatalf("unexpected command %s", cmd)
			return "", nil
		}
	}
	if err := h.Create(t.Context(), vm, true); err == nil {
		t.Fatal("clone creation continued after cleanup failed")
	}
	for _, path := range []string{disk, tmp} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("unclean overlay retained", path, err)
		}
	}
	failCleanup = false
	for range 2 {
		if err := h.makeDisk(t.Context(), vm, true); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(disk); err != nil || cleanups != 2 {
		t.Fatal("retry must publish once, then preserve the provisioned disk", cleanups, err)
	}
}

func TestColdSnapshotFlattensOnlyRootDisk(t *testing.T) {
	dir := t.TempDir()
	source := domain.NewID()
	img := domain.Resource{ID: domain.NewID(), SourceServerID: source, Spec: domain.Spec{SizeBytes: 4}}
	h := Driver{dir: dir}
	conversions := 0
	h.run = func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
		if cmd == "virsh" && slices.Equal(args, []string{"--connect", "qemu:///system", "domstate", hostName(source)}) {
			return "shut off", nil
		}
		expected := []string{"convert", "-f", "qcow2", "-O", "raw", h.disk(source), h.ImagePath(img.ID) + ".tmp"}
		if cmd != "qemu-img" || !slices.Equal(args, expected) {
			return "", errors.New("unexpected snapshot command")
		}
		conversions++
		return "", os.WriteFile(args[len(args)-1], []byte("boot"), 0600)
	}
	for i := 0; i < 2; i++ {
		hash, e := h.Capture(context.Background(), img)
		if e != nil || hash != fmt.Sprintf("%x", sha256.Sum256([]byte("boot"))) {
			t.Fatal(hash, e)
		}
	}
	if conversions != 1 {
		t.Fatal("durable snapshot was recreated on retry")
	}
}

func TestRemoveVerifiesAbsenceAfterUndefine(t *testing.T) {
	vm := domain.Resource{ID: domain.NewID(), Kind: domain.KindServer}
	name := hostName(vm.ID)
	power := "running"
	present := true
	d := New(t.TempDir(), func(_ context.Context, _ io.Reader, command string, args ...string) (string, error) {
		if command == "virsh" {
			switch args[2] {
			case "list":
				if !present {
					return "", nil
				}
				return name, nil
			case "dominfo":
				return fmt.Sprintf("Name: %s\nUUID: %s\nState: %s\nPersistent: yes", name, vm.ID, power), nil
			case "destroy", "undefine":
				if !slices.Equal(args[3:], []string{"--domain", vm.ID}) {
					t.Fatalf("destructive command did not select UUID: %v", args)
				}
				if args[2] == "destroy" {
					power = "shut off"
				}
				return "", nil
			}
		}
		return "", fmt.Errorf("unexpected command %s %v", command, args)
	})
	if err := os.WriteFile(d.disk(vm.ID), []byte("disk"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := d.Remove(t.Context(), vm); err == nil {
		t.Fatal("released a disk while its domain still existed")
	}
	if _, err := os.Stat(d.disk(vm.ID)); err != nil {
		t.Fatal(err)
	}
	present = false
	for range 2 {
		if err := d.Remove(t.Context(), vm); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := os.Stat(d.disk(vm.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("disk was not removed after the domain disappeared", err)
	}
}
