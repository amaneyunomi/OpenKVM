package libvirt

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"openkvm/internal/domain"
)

func (h *Driver) WithSouthbound(db string) *Driver {
	configured := *h
	configured.sbDB = db
	return &configured
}

func (h *Driver) ObservesGatewayOwners() bool {
	return h.floatingPool != nil && h.sbDB != "" && h.OVNEnabled()
}

// Subscribe to changes, including intermediate handovers between probe rounds.
// ovsdb-client emits one JSON table per transaction. "new" rows contain the
// full post-update record. UUIDs and optional references use OVSDB JSON atoms.
func (h *Driver) WatchGatewayOwners(ctx context.Context, record func(map[string]domain.GatewayBindingChange, time.Time) error, ready func()) error {
	watch, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(watch, "ovsdb-client", "--timestamp", "--format=json", "monitor", h.sbDB, "OVN_Southbound", "Port_Binding", "logical_port,type,chassis")
	cmd.Env = append(os.Environ(), "TZ=UTC", "LC_ALL=C")
	cmd.Stderr = os.Stderr
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return err
	}
	defer func() { cancel(); _ = cmd.Wait() }()
	if h.run != nil {
		if out, probeErr := h.run(watch, nil, "ovn-sbctl", "--timeout=5", "--db="+h.sbDB, "--bare", "--no-heading", "--columns=_uuid", "list", "Port_Binding"); probeErr == nil && strings.TrimSpace(out) == "" {
			ready()
		}
	}
	decoder := json.NewDecoder(stdout)
	chassisNames := map[string]string{}
	tracked := map[string]string{}
	for {
		var batch struct {
			Headings []string
			Data     [][]json.RawMessage
			Time     string
		}
		if err := decoder.Decode(&batch); err != nil {
			return fmt.Errorf("read southbound binding monitor: %w", err)
		}
		if !slices.Equal(batch.Headings, []string{"row", "action", "logical_port", "type", "chassis"}) {
			return errors.New("unexpected binding monitor columns")
		}
		at, err := time.Parse("2006-01-02 15:04:05", batch.Time)
		if err != nil {
			return fmt.Errorf("southbound observation time: %w", err)
		}
		var updatedRow string
		deleted := map[string]bool{}
		changes := map[string]domain.GatewayBindingChange{}
		for _, row := range batch.Data {
			if len(row) != 5 {
				return errors.New("incomplete binding monitor row")
			}
			var id, action, port, kind string
			for i, dst := range []*string{&id, &action, &port, &kind} {
				if err := json.Unmarshal(row[i], dst); err != nil {
					return err
				}
			}
			switch action {
			case "old":
				updatedRow = id
				continue
			case "new":
				id = updatedRow
			case "delete", "insert", "initial":
			default:
				return fmt.Errorf("unexpected binding action %q", action)
			}
			var network string
			switch kind {
			case "chassisredirect":
				if strings.HasPrefix(port, "cr-gw-public-") {
					network = strings.TrimPrefix(port, "cr-gw-public-")
				}
			case "l3gateway":
				if strings.HasPrefix(port, "gw-public-") {
					network = strings.TrimPrefix(port, "gw-public-")
				}
			}
			if old, ok := tracked[id]; ok && (action == "delete" || old != network) {
				deleted[old] = true
				delete(tracked, id)
			}
			if action == "delete" || !uuid.MatchString(network) {
				continue
			}
			tracked[id] = network
			var ref [2]json.RawMessage
			if err := json.Unmarshal(row[4], &ref); err != nil {
				return err
			}
			var name string
			switch string(ref[0]) {
			case `"uuid"`:
				var key string
				if err := json.Unmarshal(ref[1], &key); err != nil {
					return err
				}
				name = chassisNames[key]
				if name == "" {
					out, err := h.run(ctx, nil, "ovn-sbctl", "--timeout=5", "--db="+h.sbDB, "--if-exists", "get", "Chassis", key, "name")
					if err != nil {
						return err
					}
					name = strings.Trim(strings.TrimSpace(out), "\"")
					if name == "" {
						return errors.New("bound chassis disappeared during lookup")
					}
					chassisNames[key] = name
				}
			case `"set"`:
				var set []json.RawMessage
				if err := json.Unmarshal(ref[1], &set); err != nil || len(set) != 0 {
					return errors.New("invalid optional chassis reference")
				}
			default:
				return errors.New("invalid chassis reference")
			}
			changes[network] = domain.GatewayBindingChange{Chassis: name}
		}
		for network := range deleted {
			if _, exists := changes[network]; !exists {
				changes[network] = domain.GatewayBindingChange{Removed: true}
			}
		}
		if len(changes) != 0 {
			if err := record(changes, at); err != nil {
				return err
			}
		}
		ready()
	}
}
