package libvirt

import (
	"bufio"
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"openkvm/internal/domain"
)

// Linux interface names are limited to 15 bytes. Each migration gets a fresh
// name, verified unused on its destination. The nft table uses the full ID.
func handoverNames(id string) (tap, table string, err error) {
	if !uuid.MatchString(id) {
		return "", "", errors.New("invalid migration ID")
	}
	key := strings.ReplaceAll(id, "-", "")
	return "ok" + key[:13], "openkvm_m_" + key, nil
}

// Install both hooks in one transaction, before libvirt creates the TAP.
// The kernel opens delivery on QEMU's destination-side resume announcement.
// Rules act only on this TAP, after OVN's normal port security and ACLs.
func (h *Driver) PrepareUDPGuard(ctx context.Context, vm domain.Resource, checkOnly bool) error {
	tap, table, err := handoverNames(vm.Migration.ID)
	if err != nil {
		return err
	}
	mac, err := net.ParseMAC(vm.Port.MAC)
	if err != nil || len(mac) != 6 {
		return errors.New("invalid handover MAC address")
	}
	if checkOnly {
		raw, err := h.hostCommand(ctx, "ip", "-j", "link", "show")
		if err != nil {
			return err
		}
		var links []struct{ IfName string }
		if err := json.Unmarshal([]byte(raw), &links); err != nil {
			return err
		}
		for _, link := range links {
			if link.IfName == tap {
				return errors.New("incoming TAP name already in use")
			}
		}
	}
	rules := fmt.Sprintf(`create table netdev %[1]s
add set netdev %[1]s ready { type iface_index; flags dynamic; size 1; }
add chain netdev %[1]s from_guest { type filter hook ingress device "%[2]s" priority 0; policy accept; }
add chain netdev %[1]s to_guest { type filter hook egress device "%[2]s" priority 0; policy accept; }
add rule netdev %[1]s from_guest ether saddr %[3]s ether type 0x8035 add @ready { meta iif }
add rule netdev %[1]s to_guest meta oif @ready accept
add rule netdev %[1]s to_guest meta l4proto udp counter drop
`, table, tap, mac)
	args := []string{"-f", "-"}
	if checkOnly {
		// Check support for idempotent removal in the same dry run.
		rules += "destroy table netdev " + table + "\n"
		args = append([]string{"--check"}, args...)
	}
	_, err = h.hostInput(ctx, strings.NewReader(rules), "nft", args...)
	return err
}

func (h *Driver) RemoveUDPGuard(ctx context.Context, id string) error {
	_, table, err := handoverNames(id)
	if err != nil {
		return err
	}
	_, err = h.hostCommand(ctx, "nft", "destroy", "table", "netdev", table)
	return err
}

// This command can wait for the full duration of a live migration.
type udpHandoverInput struct{ *io.PipeReader }

// Read the event as a line. Waiting for virsh (and its remote connection)
// to exit before sending the command wastes the stop-and-copy window.
func streamLifecycle(parent context.Context, uri, id string, notify func(string)) {
	streamEvents(parent, "virsh", []string{"--connect", uri, "event", "--domain", id, "--event", "lifecycle", "--loop"}, func(line string) bool {
		if !migrationSuspended(line, id) {
			return false
		}
		notify(line)
		return true
	})
}

func streamEvents(parent context.Context, name string, args []string, consume func(string) bool) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	bindMigrationProcess(cmd)
	cmd.WaitDelay = 2 * time.Second
	// A remote source watcher uses stdin EOF to detach its probes if SSH closes.
	input, err := cmd.StdinPipe()
	if err != nil {
		return
	}
	defer input.Close()
	out, err := cmd.StdoutPipe()
	if err != nil || cmd.Start() != nil {
		return
	}
	// Closing our read end also wakes Scan if a remote helper inherits stdout.
	stop := context.AfterFunc(ctx, func() { out.Close() })
	reader := bufio.NewReader(out)
	for ctx.Err() == nil {
		line, err := reader.ReadSlice('\n')
		if err != nil || consume(string(line)) {
			break
		}
	}
	stop()
	out.Close()
	cancel()
	cmd.Wait()
}

const recoveryHelper = "/usr/local/lib/openkvm/udp-recovery/node-helper"

func (h *Driver) UDPRecoveryCommand(ctx context.Context, vm domain.Resource, action string) error {
	if !uuid.MatchString(vm.ID) || !uuid.MatchString(vm.Migration.ID) {
		return errors.New("invalid UDP recovery identity")
	}
	switch action {
	case "check", "prepare", "attach", "clean":
		_, err := h.hostCommand(ctx, recoveryHelper, action, vm.Migration.ID, vm.ID)
		return err
	default:
		return errors.New("invalid UDP recovery action")
	}
}

func qemuMigrationStatus(line, id string) string {
	// virsh --timestamp prepends the observation time to each QMP event.
	_, payload, ok := strings.Cut(line, ": event MIGRATION for domain '"+hostName(id)+"': ")
	var event struct{ Status string }
	if !ok || json.Unmarshal([]byte(payload), &event) != nil {
		return ""
	}
	return event.Status
}

// Preconnect to the destination before stop-and-copy. A source subscription
// scoped to this UUID fires once. Only a migration suspension may open the
// incoming TAP. A missed event or a failed command leaves RARP in control.
func (h *Driver) watchUDPHandover(parent context.Context, target *Driver, vm domain.Resource) func() {
	ctx, cancel := context.WithCancel(parent)
	reader, writer := io.Pipe()
	eventDone, targetDone := make(chan struct{}), make(chan struct{})
	var extra sync.WaitGroup
	go func() {
		defer close(targetDone)
		defer reader.Close()
		name, args := "nft", []string{"-f", "-"}
		if vm.Migration.UDPRecovery {
			name, args = recoveryHelper, []string{"signal", vm.Migration.ID, vm.ID}
		}
		if _, err := target.hostInput(ctx, udpHandoverInput{reader}, name, args...); err != nil && ctx.Err() == nil {
			slog.DebugContext(ctx, "UDP handover retained RARP fallback", "migration_id", vm.Migration.ID, "error", err)
		}
	}()
	go func() {
		defer close(eventDone)
		defer writer.Close()
		tap, table, err := handoverNames(vm.Migration.ID)
		if err != nil {
			return
		}
		var once sync.Once
		open := func(reason string) {
			once.Do(func() {
				_, err := fmt.Fprintf(writer, "add element netdev %s ready { %q }\n", table, tap)
				writer.Close() // nft commits on EOF, before the event client exits.
				if err == nil {
					slog.InfoContext(ctx, "UDP handover signal sent", "migration_id", vm.Migration.ID, "trigger", reason)
				}
			})
		}
		deliver := func(event string) {
			if migrationSuspended(event, vm.ID) {
				open("libvirt-suspended-migrated")
			}
		}
		uri := h.uri
		if uri == "" {
			uri = domain.LocalURI
		}
		if vm.Migration.UDPRecovery {
			if h.lifecycle != nil && uuid.MatchString(vm.ID) {
				extra.Go(func() {
					name, args, err := h.hostInvocation("/usr/local/lib/openkvm/udp-recovery/source-watch", vm.Migration.ID, vm.ID)
					if err != nil {
						return
					}
					streamEvents(ctx, name, args, func(line string) bool {
						if line != "detached "+vm.Migration.ID+" "+vm.ID+"\n" {
							return false
						}
						open("source-vhost-detached")
						return false // keep probes attached until the transfer finishes
					})
				})
			}
			extra.Go(func() {
				if err := target.UDPRecoveryCommand(ctx, vm, "attach"); err != nil && ctx.Err() == nil {
					slog.WarnContext(ctx, "UDP recovery pacing unavailable", "migration_id", vm.Migration.ID, "error", err)
				}
			})
			extra.Go(func() {
				active := false
				streamEvents(ctx, "virsh", []string{"--connect", uri, "qemu-monitor-event", "--domain", vm.ID, "--event", "MIGRATION", "--timestamp", "--loop"}, func(line string) bool {
					switch qemuMigrationStatus(line, vm.ID) {
					case "active":
						active = true
					case "pre-switchover":
						if active {
							open("qemu-pre-switchover")
							return true
						}
					case "failed", "cancelled", "completed":
						return true
					}
					return false
				})
			})
			// Don't close the shared writer when only one subscription exits.
			defer extra.Wait()
		}
		if h.lifecycle != nil {
			h.lifecycle(ctx, uri, vm.ID, deliver)
		} else if event, err := h.virsh(ctx, "event", "--domain", vm.ID, "--event", "lifecycle"); err == nil {
			deliver(event)
		}
	}()
	return func() {
		cancel()
		reader.Close()
		writer.Close()
		<-eventDone
		<-targetDone
	}
}

func migrationSuspended(output, id string) bool {
	line, _, _ := strings.Cut(output, "\n")
	return strings.TrimSpace(line) == "event 'lifecycle' for domain '"+hostName(id)+"': Suspended Migrated"
}

// Change only the target device of the validated OpenKVM interface. In
// particular, keep namespaced QEMU extensions and all other XML verbatim.
func incomingXML(raw string, vm domain.Resource) (string, error) {
	tap, _, err := handoverNames(vm.Migration.ID)
	if err != nil {
		return "", err
	}
	d := xml.NewDecoder(strings.NewReader(raw))
	var path []string
	var id, mac, portType string
	var start, end int64
	var customTarget bool
	first, last := int64(-1), int64(-1)
	const iface = "domain/devices/interface"
	for {
		pos := d.InputOffset()
		tok, err := d.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
		switch el := tok.(type) {
		case xml.StartElement:
			path = append(path, el.Name.Local)
			switch strings.Join(path, "/") {
			case iface:
				id, mac, portType = "", "", ""
				start, end = d.InputOffset(), d.InputOffset()
				customTarget = false
			case iface + "/mac":
				mac = xmlAttribute(el, "address")
			case iface + "/virtualport":
				portType = xmlAttribute(el, "type")
			case iface + "/virtualport/parameters":
				id = xmlAttribute(el, "interfaceid")
			case iface + "/target":
				// An omitted target is inserted immediately inside <interface>.
				// Replace an existing libvirt-managed target as a whole.
				if start != end {
					customTarget = true
				}
				start = pos
				for _, a := range el.Attr {
					if a.Name.Local != "dev" && !(a.Name.Local == "managed" && a.Value == "yes") {
						customTarget = true
					}
				}
			}
		case xml.EndElement:
			switch strings.Join(path, "/") {
			case iface + "/target":
				end = d.InputOffset()
			case iface:
				if strings.EqualFold(id, vm.ID) {
					if first >= 0 || customTarget || portType != "openvswitch" || !strings.EqualFold(mac, vm.Port.MAC) {
						return "", errors.New("ambiguous, unmanaged or mismatched incoming OVN interface")
					}
					first, last = start, end
				}
			}
			path = path[:len(path)-1]
		}
	}
	if first < 0 {
		return "", errors.New("incoming OVN interface not found")
	}
	return raw[:first] + "<target dev='" + tap + "'/>" + raw[last:], nil
}

func xmlAttribute(el xml.StartElement, name string) string {
	for _, a := range el.Attr {
		if a.Name.Space == "" && a.Name.Local == name {
			return a.Value
		}
	}
	return ""
}
