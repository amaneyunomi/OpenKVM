package libvirt

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"openkvm/internal/domain"
)

var chassisName = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$`)

// Arguments used over SSH are constants or validated, controller-generated UUIDs.
func (h *Driver) hostCommand(ctx context.Context, name string, args ...string) (string, error) {
	return h.hostInput(ctx, nil, name, args...)
}

func (h *Driver) hostInput(ctx context.Context, in io.Reader, name string, args ...string) (string, error) {
	name, args, err := h.hostInvocation(name, args...)
	if err != nil {
		return "", err
	}
	return h.run(ctx, in, name, args...)
}

func (h *Driver) hostInvocation(name string, args ...string) (string, []string, error) {
	if h.uri == "" || h.uri == domain.LocalURI {
		return name, args, nil
	}
	u, err := url.Parse(h.uri)
	if err != nil {
		return "", nil, err
	}
	ssh := sshArgs(u)
	return "ssh", append(ssh, u.Hostname(), strings.Join(append([]string{name}, args...), " ")), nil
}

func (h *Driver) chassis(ctx context.Context) (string, error) {
	if _, err := h.hostCommand(ctx, "ovs-vsctl", "--timeout=4", "br-exists", "br-int"); err != nil {
		return "", err
	}
	status, err := h.hostCommand(ctx, "ovn-appctl", "-t", "ovn-controller", "connection-status")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(status) != "connected" {
		return "", errors.New("ovn-controller disconnected")
	}
	id, err := h.hostCommand(ctx, "ovs-vsctl", "--timeout=4", "get", "Open_vSwitch", ".", "external_ids:system-id")
	if err != nil {
		return "", err
	}
	id = strings.Trim(strings.TrimSpace(id), "\"")
	if !chassisName.MatchString(id) {
		return "", errors.New("invalid OVN chassis system-id")
	}
	return id, nil
}

func (h *Driver) nb(ctx context.Context, args ...string) (string, error) {
	return h.nbWait(ctx, "sb", args...)
}

func (h *Driver) nbWait(ctx context.Context, wait string, args ...string) (string, error) {
	if !h.OVNEnabled() {
		return "", errors.New("OVN northbound database not configured")
	}
	return h.run(ctx, nil, "ovn-nbctl", append([]string{"--db=" + h.ovnDB, "--timeout=10", "--wait=" + wait}, args...)...)
}

func switchName(network domain.Resource) string {
	return "openkvm-" + network.ProjectID + "-" + network.ID
}

func (h *Driver) dhcpRow(ctx context.Context, n domain.Resource) (string, error) {
	out, err := h.nb(ctx, "--bare", "--no-heading", "--columns=_uuid", "find", "DHCP_Options", "external_ids:openkvm_network="+n.ID, "external_ids:openkvm_project="+n.ProjectID)
	if err != nil {
		return "", err
	}
	row := strings.TrimSpace(out)
	if row != "" && !uuid.MatchString(row) {
		return "", errors.New("ambiguous DHCP options for network")
	}
	return row, nil
}

func (h *Driver) ensureSwitch(ctx context.Context, n domain.Resource) error {
	subnet, err := netip.ParsePrefix(n.CIDR)
	if err != nil {
		return err
	}
	if !subnet.Addr().Is4() || subnet.Bits() != 24 {
		return errors.New("invalid OVN IPv4 subnet")
	}
	addr := subnet.Masked().Addr().Next().As4()
	mac := fmt.Sprintf("06:00:%02x:%02x:%02x:%02x", addr[0], addr[1], addr[2], addr[3])
	row, err := h.dhcpRow(ctx, n)
	if err != nil {
		return err
	}
	sw := switchName(n)
	args := []string{"--may-exist", "ls-add", sw, "--", "set", "Logical_Switch", sw, "external_ids:openkvm_project=" + n.ProjectID, "--"}
	if row == "" {
		args = append(args, "create", "DHCP_Options", "external_ids:openkvm_project="+n.ProjectID, "external_ids:openkvm_network="+n.ID)
	} else {
		args = append(args, "set", "DHCP_Options", row)
	}
	args = append(args, "cidr="+strconv.Quote(n.CIDR), "options:server_id="+netip.AddrFrom4(addr).String(), "options:server_mac="+strconv.Quote(mac), "options:lease_time=3600", "options:mtu=1400")
	if h.floatingPool != nil {
		args = append(args, "options:router="+netip.AddrFrom4(addr).Next().String())
	}
	_, err = h.nb(ctx, args...)
	return err
}

func (h *Driver) RemoveSwitch(ctx context.Context, n domain.Resource) error {
	row, err := h.dhcpRow(ctx, n)
	if err != nil {
		return err
	}
	args := []string{"--if-exists", "ls-del", switchName(n)}
	if row != "" {
		args = append(args, "--", "--if-exists", "destroy", "DHCP_Options", row)
	}
	_, err = h.nb(ctx, args...)
	return err
}

// A stale interface must not receive traffic when the destination is added
// to requested-chassis. Include interfaces whose flows aren't installed yet.
func (h *Driver) CheckIncomingPort(ctx context.Context, id string) error {
	if !uuid.MatchString(id) {
		return errors.New("invalid logical port ID")
	}
	out, err := h.hostCommand(ctx, "ovs-vsctl", "--timeout=4", "--bare", "--columns=name", "find", "Interface", "external_ids:iface-id="+id)
	if err != nil {
		return err
	}
	if strings.TrimSpace(out) != "" {
		return errors.New("destination already has an interface for the logical port")
	}
	return nil
}

func (h *Driver) CheckPortBinding(ctx context.Context, vm domain.Resource, expected string, running bool) error {
	if vm.Port == nil {
		return nil
	}
	if !uuid.MatchString(vm.ID) {
		return errors.New("invalid logical port ID")
	}
	actual, err := h.chassis(ctx)
	if err != nil {
		return err
	}
	if actual != expected {
		return errors.New("scheduled chassis identity changed")
	}
	if running {
		out, err := h.hostCommand(ctx, "ovs-vsctl", "--timeout=4", "--bare", "--columns=name", "find", "Interface", "external_ids:iface-id="+vm.ID, "external_ids:ovn-installed=true")
		if err != nil {
			return err
		}
		if len(strings.Fields(out)) != 1 {
			return errors.New("waiting for OVN to install the guest interface flows")
		}
	}
	return nil
}

func (h *Driver) EnsurePort(ctx context.Context, n, vm domain.Resource) error {
	if vm.Port == nil {
		return nil
	}
	if n.ProjectID != vm.ProjectID || n.ID != vm.Spec.NetworkID || !n.UsesOVN() {
		return errors.New("logical port network ownership mismatch")
	}
	if err := h.CheckPortBinding(ctx, vm, vm.Port.Chassis, false); err != nil {
		return err
	}
	row, err := h.dhcpRow(ctx, n)
	if err != nil {
		return err
	}
	if row == "" {
		return errors.New("missing OVN DHCP options")
	}
	address := vm.Port.MAC + " " + vm.Port.IPv4
	args := []string{"--may-exist", "lsp-add", switchName(n), vm.ID,
		"--", "lsp-set-port-security", vm.ID, address,
		"--", "lsp-set-addresses", vm.ID, address,
		"--", "lsp-set-dhcpv4-options", vm.ID, row,
		"--", "lsp-set-options", vm.ID, "requested-chassis=" + vm.Port.Chassis,
		"--", "set", "Logical_Switch_Port", vm.ID, "external_ids:openkvm_project=" + vm.ProjectID, "external_ids:openkvm_network=" + n.ID}
	if groups := membershipCommands(vm, nil, vm.Spec.SecurityGroupIDs); len(groups) > 0 {
		args = append(args, "--")
		args = append(args, groups...)
	}
	_, err = h.nb(ctx, args...)
	return err
}

// Preserve the logical port, addresses, DHCP options and port security in place.
// Allow OVN to deliver to the incoming interface as soon as it binds.
// Waiting for the guest's first RARP drops packets during stop-and-copy.
func (h *Driver) MovePort(ctx context.Context, vm domain.Resource, chassis string, prepare bool) error {
	if vm.Port == nil {
		return nil
	}
	if !chassisName.MatchString(chassis) || !chassisName.MatchString(vm.Port.Chassis) {
		return errors.New("invalid port chassis")
	}
	args := []string{"lsp-set-options", vm.ID}
	if prepare {
		args = append(args, "requested-chassis="+vm.Port.Chassis+","+chassis)
	} else {
		args = append(args, "requested-chassis="+chassis)
	}
	_, err := h.nb(ctx, args...)
	return err
}
