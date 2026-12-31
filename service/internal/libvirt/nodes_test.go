package libvirt

import (
	"context"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"openkvm/internal/domain"
)

func TestRemoteConsoleSSHArgs(t *testing.T) {
	u, err := url.Parse("qemu+ssh://operator@[2001:db8::2]:2222/system?no_tty=1")
	if err != nil {
		t.Fatal(err)
	}
	sock := consoleSocket("12345678-1111-4222-8333-000000000001")
	args := consoleSSHArgs(u, sock)
	want := []string{
		"-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5",
		"-p", "2222", "-l", "operator", "-W", sock, "--", "2001:db8::2",
	}
	if !slices.Equal(args, want) {
		t.Fatalf("got %v, want %v", args, want)
	}
}

func TestRemoteNodeEndpoint(t *testing.T) {
	for _, uri := range []string{"qemu+ssh://node-a/system", "qemu+ssh://kvm@[::1]:2200/system"} {
		if _, e := RemoteURI(uri); e != nil {
			t.Fatal(uri, e)
		}
	}
	for _, uri := range []string{"qemu:///system", "qemu+ssh://host/session", "qemu+ssh://user:password@host/system", "qemu+ssh://host/system?no_verify=1", "qemu+ssh://-option/system", "qemu+ssh://host:65536/system"} {
		if _, e := RemoteURI(uri); e == nil {
			t.Fatalf("accepted invalid remote endpoint %q", uri)
		}
	}
}

func TestProbeChecksShareAndAccountsForOfflineGuests(t *testing.T) {
	dir := t.TempDir()
	const uuid = "12345678-1111-4222-8333-000000000001"
	node := domain.Node{ID: "b", URI: "qemu+ssh://operator@host:2222/system", HostUUID: uuid}
	shared := false
	d := New(dir, func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
		if cmd == "ssh" {
			markers, e := filepath.Glob(filepath.Join(dir, ".openkvm-probe-*"))
			if e != nil || len(markers) != 1 {
				t.Fatal(markers, e)
			}
			if !slices.Contains(args, "2222") || !slices.Contains(args, "operator") || !slices.Contains(args, "host") || !strings.Contains(args[len(args)-1], filepath.Base(markers[0])) {
				t.Fatal(args)
			}
			shared = true
			return "", nil
		}
		if args[1] != node.URI+"?no_tty=1" {
			t.Fatal(args)
		}
		switch args[2] {
		case "capabilities":
			return "<capabilities><host><uuid>" + uuid + "</uuid></host><guest><arch name='x86_64'><domain type='kvm'/></arch></guest></capabilities>", nil
		case "nodeinfo":
			return "CPU(s): 8\nMemory size: 8388608 KiB", nil
		case "nodememstats":
			return "free   : 4194304 KiB\ncached : 1048576 KiB", nil
		case "domstats":
			return "Domain: 'foreign'\n  vcpu.current=1\n  vcpu.maximum=2\n  balloon.maximum=1048576\n  balloon.rss=524288\n\nDomain: 'inactive'\n", nil
		case "dumpxml":
			return "<domain><vcpu>2</vcpu><memory unit='KiB'>524288</memory></domain>", nil
		default:
			return "", errors.New("unexpected virsh operation")
		}
	})
	s, e := d.Probe(context.Background(), node)
	if e != nil {
		t.Fatal(e)
	}
	if !shared || s.FreeMemoryMiB != 5120 || s.Guests["inactive"].MemoryMiB != 512 || s.Guests["foreign"].ResidentMiB != 512 || s.Guests["foreign"].VCPUs != 2 {
		t.Fatal(s)
	}
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 0 {
		t.Fatal(entries, e)
	}
	node.HostUUID = "ffffffff-0000-4000-8000-000000000002"
	if _, e = d.Bind(context.Background(), node); e == nil {
		t.Fatal("accepted replacement host for an existing assignment")
	}
}
