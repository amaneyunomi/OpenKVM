package libvirt

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"openkvm/internal/domain"
)

//go:embed uplink_probe.sh
var uplinkProbe string

type GatewayUplink struct {
	Chassis   string `json:"chassis"`
	SSHHost   string `json:"ssh_host"` // empty runs the probe on the controller host
	Interface string `json:"interface"`
}

var interfaceName = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,14}$`)

func ParseGatewayUplinks(raw string, pool *domain.FloatingPool) ([]GatewayUplink, error) {
	if raw == "" {
		return nil, nil
	}
	if pool == nil {
		return nil, errors.New("gateway uplink checks require a floating pool")
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	var targets []GatewayUplink
	if err := decoder.Decode(&targets); err != nil {
		return nil, fmt.Errorf("invalid OPENKVM_GATEWAY_UPLINKS: %w", err)
	}
	if decoder.Decode(new(any)) != io.EOF {
		return nil, errors.New("unexpected data after gateway uplinks")
	}
	byName := make(map[string]GatewayUplink)
	for _, target := range targets {
		if !chassisName.MatchString(target.Chassis) || !interfaceName.MatchString(target.Interface) || (target.SSHHost != "" && !dnsName.MatchString(target.SSHHost)) {
			return nil, errors.New("invalid gateway chassis, interface or SSH host alias")
		}
		if _, exists := byName[target.Chassis]; exists {
			return nil, fmt.Errorf("duplicate uplink for chassis %s", target.Chassis)
		}
		byName[target.Chassis] = target
	}
	names := strings.Split(pool.Chassis, ",")
	if len(names) != len(targets) {
		return nil, errors.New("configure one uplink check per gateway candidate")
	}
	for i, name := range names {
		target, ok := byName[name]
		if !ok {
			return nil, fmt.Errorf("missing uplink for chassis %s", name)
		}
		targets[i] = target
	}
	return targets, nil
}

func (h *Driver) WithGatewayUplinks(targets []GatewayUplink) *Driver {
	configured := *h
	configured.uplinks = targets
	return &configured
}

func (h *Driver) MonitorsGatewayUplinks() bool { return len(h.uplinks) != 0 }

func (h *Driver) GatewayConfiguration() []domain.GatewayStatus {
	result := []domain.GatewayStatus{}
	if h.floatingPool == nil {
		return result
	}
	names := strings.Split(h.floatingPool.Chassis, ",")
	for i, name := range names {
		g := domain.GatewayStatus{Chassis: name, Priority: len(names) - i, Physnet: h.floatingPool.Physnet, Upstream: h.floatingPool.Gateway.Addr().String(), Health: "unknown", InterfaceState: "unknown", UpstreamState: "unknown"}
		if len(h.uplinks) != 0 {
			g.Interface = h.uplinks[i].Interface
		}
		result = append(result, g)
	}
	return result
}

func (h *Driver) probeUplink(ctx context.Context, u GatewayUplink, status *domain.GatewayStatus) error {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	args := []string{"-s", "--", u.Chassis, u.Interface, h.floatingPool.Physnet, h.floatingPool.Gateway.Addr().String()}
	command := "sh"
	if u.SSHHost != "" {
		command = "ssh"
		args = append([]string{"-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=3", u.SSHHost, "sh"}, args...)
	}
	out, err := h.run(ctx, strings.NewReader(uplinkProbe), command, args...)
	at := time.Now().UTC()
	status.CheckedAt = &at
	if err != nil {
		status.Reason = "probe_unavailable"
		return err
	}
	// SSH can emit banners or warnings on stderr, merged by the command runner.
	for line := range strings.SplitSeq(out, "\n") {
		if value, found := strings.CutPrefix(strings.TrimSpace(line), "OPENKVM_UPLINK="); found {
			status.Reason = value
		}
	}
	switch status.Reason {
	case "reachable":
		status.InterfaceState, status.UpstreamState = "up", "reachable"
		return nil
	case "interface_down":
		status.InterfaceState = "down"
	case "upstream_unreachable":
		status.InterfaceState, status.UpstreamState = "up", "unreachable"
	case "no_probe_address", "ping_error":
		status.InterfaceState = "up"
	case "chassis_mismatch", "bridge_mismatch":
	default:
		status.Reason = "probe_unavailable"
	}
	return errors.New(status.Reason)
}

func (h *Driver) uplinkGroup() string { return "openkvm-uplinks-" + h.floatingPool.Physnet }

// Replace the member references in one NB transaction. Superseded HA_Chassis
// rows are garbage-collected. The group's UUID and all router ports stay put.
func (h *Driver) writeUplinkGroup(ctx context.Context, names []string, create bool) error {
	var tx nbTransaction
	var refs []string
	for i, name := range names {
		ref := "@c" + strconv.Itoa(i)
		tx.add("--id="+ref, "create", "HA_Chassis", "chassis_name="+name, "priority="+strconv.Itoa(len(names)-i))
		refs = append(refs, ref)
	}
	members := "ha_chassis=" + strings.Join(refs, ",")
	if create {
		tx.add("create", "HA_Chassis_Group", "name="+h.uplinkGroup(), members)
	} else {
		tx.add("set", "HA_Chassis_Group", h.uplinkGroup(), members)
	}
	_, err := h.nb(ctx, tx...)
	return err
}

// Initial enrollment preserves static HA until probes converge. Reopening the
// group after a restart or a new bind must never restore an excluded primary.
func (h *Driver) ensureUplinkGroup(ctx context.Context) error {
	get := func() (string, error) {
		return h.nb(ctx, "--if-exists", "get", "HA_Chassis_Group", h.uplinkGroup(), "_uuid")
	}
	id, err := get()
	if err != nil || id != "" {
		return err
	}
	if err = h.writeUplinkGroup(ctx, strings.Split(h.floatingPool.Chassis, ","), true); err != nil {
		// A concurrent binding or monitor can win the unique group name.
		if id, lookupErr := get(); lookupErr == nil && id != "" {
			return nil
		}
	}
	return err
}

type uplinkSample struct {
	healthy, lastOK bool
	count           int
	confirmed       bool
	faultReason     string
}

type uplinkMonitor struct {
	host    *Driver
	samples []uplinkSample
	report  func([]domain.GatewayStatus) error
}

// Inspect only members referenced by this group's UUID set. HA_Chassis rows
// belonging to other groups can have the same chassis_name.
func (h *Driver) reconcileUplinkMembers(ctx context.Context, desired []string) (bool, error) {
	raw, err := h.nb(ctx, "--if-exists", "get", "HA_Chassis_Group", h.uplinkGroup(), "ha_chassis")
	if err != nil {
		return false, err
	}
	if raw == "" {
		// A concurrent bind may create the group first. In that case the next
		// probe reads the winner's configuration and corrects it if needed.
		return true, h.writeUplinkGroup(ctx, desired, true)
	}
	ids := strings.FieldsFunc(raw, func(r rune) bool { return strings.ContainsRune("[], \t\r\n", r) })
	if len(ids) == len(desired) {
		var tx nbTransaction
		for _, id := range ids {
			if !uuid.MatchString(id) {
				return false, errors.New("invalid uplink member UUID")
			}
			tx.add("get", "HA_Chassis", id, "chassis_name", "priority")
		}
		members, err := h.nb(ctx, tx...)
		if err != nil {
			return false, err
		}
		fields := strings.Split(members, "\n")
		if len(fields) != 2*len(ids) {
			return false, errors.New("incomplete uplink member data")
		}
		priorities := make(map[string]string, len(ids))
		for i := range ids {
			name := strings.Trim(strings.TrimSpace(fields[2*i]), "\"")
			priorities[name] = strings.TrimSpace(fields[2*i+1])
		}
		match := true
		for i, name := range desired {
			if priorities[name] != strconv.Itoa(len(desired)-i) {
				match = false
				break
			}
		}
		if match {
			return false, nil
		}
	}
	return true, h.writeUplinkGroup(ctx, desired, false)
}

func (s *uplinkSample) observe(ok bool) bool {
	if s.count == 0 || ok != s.lastOK {
		s.lastOK, s.count = ok, 1
		return false
	}
	if s.count == 1 {
		s.healthy, s.count = ok, 2
		s.confirmed = true
		return true
	}
	return false
}

// RunUplinkMonitor runs independently of long-running libvirt operations. OVN
// continues to apply the last published group while the control plane is down.
func (h *Driver) RunUplinkMonitor(ctx context.Context, report func([]domain.GatewayStatus) error) {
	h.monitorUplinks(ctx, 5*time.Second, report)
}

func (h *Driver) monitorUplinks(ctx context.Context, interval time.Duration, report func([]domain.GatewayStatus) error) {
	if len(h.uplinks) == 0 {
		return
	}
	monitor := uplinkMonitor{host: h, samples: make([]uplinkSample, len(h.uplinks)), report: report}
	for ctx.Err() == nil {
		monitor.check(ctx)
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}

func (m *uplinkMonitor) check(ctx context.Context) {
	h := m.host
	results := make([]error, len(h.uplinks))
	status := h.GatewayConfiguration()
	var probes sync.WaitGroup
	for i, u := range h.uplinks {
		probes.Go(func() { results[i] = h.probeUplink(ctx, u, &status[i]) })
	}
	probes.Wait()
	if ctx.Err() != nil {
		return
	}
	var healthy []string
	firstReachable := false
	for i, u := range h.uplinks {
		err := results[i]
		if m.samples[i].observe(err == nil) {
			if err != nil {
				m.samples[i].faultReason = status[i].Reason
				slog.WarnContext(ctx, "gateway uplink probe failed", "chassis", u.Chassis, "interface", u.Interface, "error", err)
			} else {
				slog.InfoContext(ctx, "gateway uplink reachable", "chassis", u.Chassis, "interface", u.Interface)
			}
		}
		if m.samples[i].healthy {
			status[i].Health = "healthy"
			if len(healthy) == 0 {
				firstReachable = err == nil
			}
			healthy = append(healthy, u.Chassis)
		} else if m.samples[i].confirmed {
			status[i].Health = "fault"
			status[i].FaultReason = m.samples[i].faultReason
		}
	}
	if m.report != nil {
		if err := m.report(status); err != nil {
			slog.ErrorContext(ctx, "record gateway probe results", "error", err)
		}
	}
	// A possible successor may have just missed its first probe. Keep the
	// current placement until the proposed first choice actually responds.
	if !firstReachable {
		return
	}
	changed, err := h.reconcileUplinkMembers(ctx, healthy)
	if err != nil {
		slog.ErrorContext(ctx, "update external uplink gateway group", "error", err)
	} else if changed {
		slog.InfoContext(ctx, "updated external uplink gateway group", "candidates", strings.Join(healthy, ","))
	}
}
