package libvirt

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"openkvm/internal/domain"
)

func installFakeOVSDBClient(t *testing.T, mode, payload string) {
	t.Helper()
	binDir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	name := "ovsdb-client"
	var content string
	if runtime.GOOS == "windows" {
		name = "ovsdb-client.cmd"
		content = fmt.Sprintf("@echo off\r\nset GO_WANT_OVSDB_HELPER=1\r\nset OVSDB_HELPER_MODE=%s\r\n\"%s\" -test.run=TestGatewayOwnersHelperProcess -- %%*\r\n", mode, exe)
	} else {
		content = fmt.Sprintf("#!/bin/sh\nexport GO_WANT_OVSDB_HELPER=1\nexport OVSDB_HELPER_MODE=%s\nexec \"%s\" -test.run=TestGatewayOwnersHelperProcess -- \"$@\"\n", mode, exe)
	}
	path := filepath.Join(binDir, name)
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("OVSDB_HELPER_PAYLOAD", payload)
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

func TestGatewayOwnersHelperProcess(t *testing.T) {
	if os.Getenv("GO_WANT_OVSDB_HELPER") != "1" {
		return
	}
	switch os.Getenv("OVSDB_HELPER_MODE") {
	case "empty":
		// ovsdb-client monitor emits nothing when Port_Binding is initially empty.
		time.Sleep(10 * time.Second)
	case "initial":
		_, _ = fmt.Fprint(os.Stdout, os.Getenv("OVSDB_HELPER_PAYLOAD"))
		_ = os.Stdout.Sync()
		time.Sleep(10 * time.Second)
	}
	os.Exit(0)
}

func TestWatchGatewayOwnersEmptyTableCallsReady(t *testing.T) {
	installFakeOVSDBClient(t, "empty", "")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var (
		mu         sync.Mutex
		readyCalls int
		probed     bool
	)
	readyCh := make(chan struct{}, 1)
	d := New(t.TempDir(), func(_ context.Context, _ io.Reader, name string, args ...string) (string, error) {
		if name == "ovn-sbctl" && strings.Contains(strings.Join(args, " "), "list Port_Binding") {
			mu.Lock()
			probed = true
			mu.Unlock()
			return "", nil
		}
		return "", fmt.Errorf("unexpected command: %s %v", name, args)
	}).WithSouthbound("unix:/tmp/sb.sock")

	done := make(chan error, 1)
	go func() {
		done <- d.WatchGatewayOwners(ctx, func(map[string]domain.GatewayBindingChange, time.Time) error {
			t.Error("unexpected binding change for empty table")
			return nil
		}, func() {
			mu.Lock()
			readyCalls++
			mu.Unlock()
			select {
			case readyCh <- struct{}{}:
			default:
			}
		})
	}()

	select {
	case <-readyCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for ready() with empty Port_Binding table")
	}
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if !probed {
		t.Fatal("expected ovn-sbctl list Port_Binding probe")
	}
	if readyCalls == 0 {
		t.Fatal("expected ready() to be called")
	}
}

func TestWatchGatewayOwnersInitialBatchRecordsChassis(t *testing.T) {
	netID := "11111111-2222-3333-4444-555555555555"
	chassisUUID := "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	payload := fmt.Sprintf(`{"time":"2026-12-29 01:02:03","headings":["row","action","logical_port","type","chassis"],"data":[["row-1","initial","cr-gw-public-%s","chassisredirect",["uuid","%s"]]]}`+"\n", netID, chassisUUID)
	installFakeOVSDBClient(t, "initial", payload)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	gotCh := make(chan map[string]domain.GatewayBindingChange, 1)
	readyCh := make(chan struct{}, 1)
	d := New(t.TempDir(), func(_ context.Context, _ io.Reader, name string, args ...string) (string, error) {
		joined := strings.Join(args, " ")
		if name == "ovn-sbctl" && strings.Contains(joined, "list Port_Binding") {
			return "row-1\n", nil
		}
		if name == "ovn-sbctl" && strings.Contains(joined, "get Chassis "+chassisUUID+" name") {
			return `"node-a"` + "\n", nil
		}
		return "", fmt.Errorf("unexpected command: %s %v", name, args)
	}).WithSouthbound("unix:/tmp/sb.sock")

	done := make(chan error, 1)
	go func() {
		done <- d.WatchGatewayOwners(ctx, func(changes map[string]domain.GatewayBindingChange, at time.Time) error {
			gotCh <- changes
			return nil
		}, func() {
			select {
			case readyCh <- struct{}{}:
			default:
			}
		})
	}()

	select {
	case changes := <-gotCh:
		if got := changes[netID]; got.Chassis != "node-a" || got.Removed {
			t.Fatalf("unexpected change for %s: %+v", netID, got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for recorded gateway binding change")
	}
	select {
	case <-readyCh:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for ready()")
	}
	cancel()
	<-done
}
