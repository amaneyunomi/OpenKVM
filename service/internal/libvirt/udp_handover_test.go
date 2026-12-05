package libvirt

import (
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"openkvm/internal/domain"
)

func TestStreamLifecycleDeliversBeforeClientExit(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("KVM host command test")
	}
	vm := handoverVM()
	for _, tc := range []struct {
		name, suffix string
		want         bool
	}{{"complete", "\\n", true}, {"partial", "", false}} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			line := "event 'lifecycle' for domain 'openkvm-" + vm.ID + "': Suspended Migrated"
			script := "#!/bin/sh\n[ \"$8\" = --loop ] || exit 1\n" +
				"printf '%s\\n' \"" + strings.Replace(line, "Suspended Migrated", "Suspended Paused", 1) + "\"\n" +
				"printf '%s" + tc.suffix + "' \"" + line + "\"\n"
			if tc.want {
				script += "exec sleep 15\n"
			}
			if err := os.WriteFile(filepath.Join(dir, "virsh"), []byte(script), 0755); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			called := false
			streamLifecycle(ctx, domain.LocalURI, vm.ID, func(event string) {
				if !migrationSuspended(event, vm.ID) {
					t.Errorf("unexpected lifecycle event %q", event)
				}
				called = migrationSuspended(event, vm.ID)
			})
			if ctx.Err() != nil || called != tc.want {
				t.Fatalf("deadline %v, delivered %t", ctx.Err(), called)
			}
		})
	}
}

func TestMultiFDOnlyForOptedInOVNLiveTransfer(t *testing.T) {
	for _, tc := range []struct {
		mode                     string
		guard, enabled, parallel bool
	}{
		{domain.MigrationLive, true, true, true},
		{domain.MigrationLive, true, false, false},
		{domain.MigrationLive, false, true, false},
		{domain.MigrationCold, false, true, false},
	} {
		vm := handoverVM()
		vm.Migration.Mode, vm.Migration.UDPGuard = tc.mode, tc.guard
		var migration []string
		source := New("", func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
			if cmd == "virsh" && args[2] == "dumpxml" {
				return "<domain><devices><interface><mac address='" + vm.Port.MAC + "'/><virtualport type='openvswitch'><parameters interfaceid='" + vm.ID + "'/></virtualport></interface></devices></domain>", nil
			}
			if cmd == "virsh" && args[2] == "migrate" {
				migration = slices.Clone(args)
			}
			return "", nil
		})
		source.ovnMultiFD = tc.enabled
		if err := source.Transfer(t.Context(), source, vm); err != nil {
			t.Fatal(err)
		}
		if len(migration) == 0 || slices.Contains(migration, "--parallel") != tc.parallel {
			t.Fatalf("%+v: %v", tc, migration)
		}
		if tc.parallel && !strings.Contains(strings.Join(migration, " "), "--parallel --parallel-connections 2") {
			t.Fatalf("unexpected channel count: %v", migration)
		}
	}
}

func TestEarlyUDPHandover(t *testing.T) {
	vm := handoverVM()
	prefix := "event 'lifecycle' for domain 'openkvm-" + vm.ID + "': "
	for _, tc := range []struct {
		name, event  string
		failed, open bool
	}{
		{name: "migration suspension", event: prefix + "Suspended Migrated\nevents received: 1", open: true},
		{name: "administrative pause", event: prefix + "Suspended Paused"},
		{name: "incoming guest started", event: prefix + "Started Migrated"},
		{name: "different VM", event: "event 'lifecycle' for domain 'openkvm-other': Suspended Migrated"},
		{name: "subscription failed", event: prefix + "Suspended Migrated", failed: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source := New("", func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
				if cmd != "virsh" || !slices.Equal(args, []string{"--connect", domain.LocalURI, "event", "--domain", vm.ID, "--event", "lifecycle"}) {
					t.Errorf("unexpected subscription: %s %v", cmd, args)
				}
				if tc.failed {
					return tc.event, errors.New("subscription interrupted")
				}
				return tc.event, nil
			})
			received := make(chan string, 1)
			target := New("", func(_ context.Context, in io.Reader, cmd string, args ...string) (string, error) {
				if cmd != "nft" || !slices.Equal(args, []string{"-f", "-"}) {
					t.Errorf("unexpected handover command: %s %v", cmd, args)
				}
				b, err := io.ReadAll(in)
				received <- string(b)
				return "", err
			})
			stop := source.watchUDPHandover(t.Context(), target, vm)
			defer stop()
			want := ""
			if tc.open {
				want = "add element netdev openkvm_m_124d72eb78084c23854b3773bad2901d ready { \"ok124d72eb78084\" }\n"
			}
			if got := <-received; got != want {
				t.Fatalf("destination received %q, want %q", got, want)
			}
		})
	}
}

func TestQEMUSwitchoverEventIdentity(t *testing.T) {
	vm := handoverVM()
	line := "2026-12-04 00:00:01.100+0000: event MIGRATION for domain '" + hostName(vm.ID) + "': {\"status\":\"pre-switchover\"}\n"
	if qemuMigrationStatus(line, vm.ID) != "pre-switchover" {
		t.Fatal("missed source switchover")
	}
	for _, invalid := range []string{
		strings.Replace(line, vm.ID, vm.Migration.ID, 1),
		strings.Replace(line, "MIGRATION", "STOP", 1),
		strings.Replace(line, "{", "[", 1),
	} {
		if qemuMigrationStatus(invalid, vm.ID) != "" {
			t.Fatal("accepted invalid QEMU notification")
		}
	}
}

func TestSourceDetachRequiresCurrentMigrationAndDomain(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("KVM host command test")
	}
	vm := handoverVM()
	vm.Migration.UDPRecovery = true
	prefix := "detached " + vm.Migration.ID + " "
	for _, tc := range []struct {
		name, output string
		wantOpen     bool
	}{
		{"matched", prefix + vm.ID + "\n", true},
		{"other domain", prefix + vm.Migration.ID + "\n", false},
		{"other migration", "detached " + vm.ID + " " + vm.ID + "\n", false},
		{"incomplete", prefix + vm.ID, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			for name, script := range map[string]string{
				"ssh":   "#!/bin/sh\nprintf '%s' \"$TEST_SIGNAL\"\n",
				"virsh": "#!/bin/sh\nexit 0\n",
			} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(script), 0755); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
			t.Setenv("TEST_SIGNAL", tc.output)
			source := NewSystem("", false, true)
			source.uri = "qemu+ssh://compute-a/system"
			source.lifecycle = func(context.Context, string, string, func(string)) {}
			received := make(chan string, 1)
			target := New("", func(_ context.Context, in io.Reader, cmd string, args ...string) (string, error) {
				if in != nil {
					line, err := io.ReadAll(in)
					received <- string(line)
					return "", err
				}
				return "", nil
			})
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			stop := source.watchUDPHandover(ctx, target, vm)
			defer stop()
			got := <-received
			if ctx.Err() != nil || (got != "") != tc.wantOpen {
				t.Fatalf("deadline %v, gate command %q", ctx.Err(), got)
			}
		})
	}
}

func TestCancelUDPHandoverBeforeSuspension(t *testing.T) {
	source := New("", func(ctx context.Context, _ io.Reader, _ string, _ ...string) (string, error) {
		<-ctx.Done()
		return "", ctx.Err()
	})
	target := New("", func(_ context.Context, in io.Reader, _ string, _ ...string) (string, error) {
		b, _ := io.ReadAll(in)
		if len(b) != 0 {
			t.Errorf("unexpected handover on cancellation: %q", b)
		}
		return "", nil
	})
	stop := source.watchUDPHandover(t.Context(), target, handoverVM())
	stop()
}

func handoverVM() domain.Resource {
	return domain.Resource{
		ID:        "eaac94f3-c68e-4e9e-9050-7837848b22dc",
		Port:      &domain.NetworkPort{MAC: "02:00:0a:60:00:0a"},
		Migration: &domain.Migration{ID: "124d72eb-7808-4c23-854b-3773bad2901d"},
	}
}

func TestIncomingTAPXML(t *testing.T) {
	vm := handoverVM()
	other := "<interface><target dev='other'/></interface>"
	nic := "<interface><mac address='" + vm.Port.MAC + "'/><virtualport type='openvswitch'><parameters interfaceid='" + vm.ID + "'/></virtualport>%s</interface>"
	prefix := "<domain xmlns:q='urn:q'><q:metadata value='&amp;'/><devices>" + other
	suffix := "</devices></domain>"
	for _, existing := range []string{"", "<target dev='old' managed='yes'></target>"} {
		raw := prefix + strings.Replace(nic, "%s", existing, 1) + suffix
		got, err := incomingXML(raw, vm)
		want := "<target dev='ok124d72eb78084'/>"
		if err != nil || !strings.Contains(got, want) || strings.Replace(got, want, "", 1) != prefix+strings.Replace(nic, "%s", "", 1)+suffix {
			t.Fatalf("incorrect XML change: %v %s", err, got)
		}
	}
	valid := strings.Replace(nic, "%s", "", 1)
	for _, body := range []string{other, valid + valid, strings.Replace(nic, "%s", "<target managed='no' dev='owned'/>", 1), strings.Replace(valid, vm.Port.MAC, "02:aa:bb:cc:dd:ee", 1)} {
		if _, err := incomingXML(prefix+body+suffix, vm); err == nil {
			t.Fatal("accepted missing, ambiguous or unmanaged port", body)
		}
	}
}

func TestUDPGuardUsesOnlyIncomingTAP(t *testing.T) {
	vm := handoverVM()
	var calls []string
	links := "[]"
	driver := New("", func(_ context.Context, in io.Reader, name string, args ...string) (string, error) {
		if name == "ip" {
			return links, nil
		}
		calls = append(calls, name+" "+strings.Join(args, " "))
		if in != nil {
			data, err := io.ReadAll(in)
			if err != nil {
				return "", err
			}
			rules := string(data)
			if strings.Count(rules, `device "ok124d72eb78084"`) != 2 || !strings.Contains(rules, "ether saddr "+vm.Port.MAC+" ether type 0x8035 add @ready") || !strings.Contains(rules, "meta l4proto udp counter drop") || strings.Contains(rules, "tcp") {
				t.Fatal(rules)
			}
		}
		return "", nil
	})
	for _, check := range []bool{true, false} {
		if err := driver.PrepareUDPGuard(t.Context(), vm, check); err != nil {
			t.Fatal(err)
		}
	}
	if err := driver.RemoveUDPGuard(t.Context(), vm.Migration.ID); err != nil {
		t.Fatal(err)
	}
	want := []string{"nft --check -f -", "nft -f -", "nft destroy table netdev openkvm_m_124d72eb78084c23854b3773bad2901d"}
	if !slices.Equal(calls, want) {
		t.Fatalf("commands: %v", calls)
	}
	links = `[{"ifname":"ok124d72eb78084"}]`
	if err := driver.PrepareUDPGuard(t.Context(), vm, true); err == nil || !slices.Equal(calls, want) {
		t.Fatal("did not reject a TAP collision")
	}
}
