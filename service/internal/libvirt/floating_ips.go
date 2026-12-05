package libvirt

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strconv"
	"strings"

	"openkvm/internal/domain"
)

type nbTransaction []string

func (tx *nbTransaction) add(parts ...string) {
	if len(*tx) != 0 {
		*tx = append(*tx, "--")
	}
	*tx = append(*tx, parts...)
}

func setMonitoredPlacement(tx *nbTransaction, router, port, group string) {
	tx.add("remove", "Logical_Router", router, "options", "chassis")
	tx.add("clear", "Logical_Router_Port", port, "gateway_chassis")
	tx.add("set", "Logical_Router_Port", port, "ha_chassis_group="+group)
}

// Keep legacy centralized routers for single-gateway installations. With
// standbys, OVN elects the owner of the distributed router's external port.
func (h *Driver) gatewayPlacement(ctx context.Context, tx *nbTransaction, networkID, chassis string, replace, monitored bool) error {
	router, port := "openkvm-gw-"+networkID, "gw-public-"+networkID
	if monitored {
		if err := h.ensureUplinkGroup(ctx); err != nil {
			return err
		}
		tx.add("--id=@uplinks", "get", "HA_Chassis_Group", h.uplinkGroup())
		setMonitoredPlacement(tx, router, port, "@uplinks")
		return nil
	}
	tx.add("clear", "Logical_Router_Port", port, "ha_chassis_group")
	names := strings.Split(chassis, ",")
	if replace || len(names) == 1 {
		tx.add("clear", "Logical_Router_Port", port, "gateway_chassis")
	}
	if len(names) == 1 {
		tx.add("set", "Logical_Router", router, "options:chassis="+names[0])
		return nil
	}
	tx.add("remove", "Logical_Router", router, "options", "chassis")
	for i, name := range names {
		tx.add("lrp-set-gateway-chassis", port, name, strconv.Itoa(len(names)-i))
	}
	return nil
}

// A restored database can contain intact NAT rows and ports attached to a
// former group or static gateway. Only audit ports reserved in metadata.
func (h *Driver) AuditGatewayPlacements(ctx context.Context, networks []string) error {
	if len(networks) == 0 {
		return nil
	}
	group, err := h.nb(ctx, "--if-exists", "get", "HA_Chassis_Group", h.uplinkGroup(), "_uuid")
	if err != nil || group == "" {
		return err // The uplink monitor rebuilds missing groups after probing.
	}
	if !uuid.MatchString(group) {
		return errors.New("invalid uplink group UUID")
	}
	var failures []error
	for _, id := range networks {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := h.auditGatewayPort(ctx, id, group); err != nil {
			failures = append(failures, fmt.Errorf("network %s: %w", id, err))
		}
	}
	return errors.Join(failures...)
}

func (h *Driver) auditGatewayPort(ctx context.Context, networkID, group string) error {
	router, port := "openkvm-gw-"+networkID, "gw-public-"+networkID
	raw, err := h.nb(ctx, "--if-exists", "get", "Logical_Router_Port", port, "_uuid", "ha_chassis_group", "gateway_chassis",
		"--", "--if-exists", "get", "Logical_Router", router, "options:chassis")
	if err != nil {
		return err
	}
	// A pending first bind or concurrent last unbind may have no port. Each
	// existing port returns exactly three lines, followed by the optional
	// router chassis. Leave router creation and teardown to the binding job.
	rows := strings.Split(raw, "\n")
	if len(rows) < 3 {
		return nil
	}
	if len(rows) == 3 && strings.Trim(rows[1], "[]") == group && rows[2] == "[]" {
		return nil
	}
	var tx nbTransaction
	setMonitoredPlacement(&tx, router, port, group)
	_, err = h.nb(ctx, tx...)
	return err
}

// ReconcileGatewayPlacement also handles bindings written by older versions.
// A reservation can predate its router when a bind is pending or failed.
func (h *Driver) ReconcileGatewayPlacement(ctx context.Context, networkID, chassis string) error {
	row, err := h.nb(ctx, "--if-exists", "get", "Logical_Router_Port", "gw-public-"+networkID, "_uuid")
	if err != nil || strings.TrimSpace(row) == "" {
		return err
	}
	var tx nbTransaction
	if err := h.gatewayPlacement(ctx, &tx, networkID, chassis, true, len(h.uplinks) != 0); err != nil {
		return err
	}
	_, err = h.nb(ctx, tx...)
	return err
}

// A tenant switch has its own gateway router and its own localnet switch.
// The only IP packets admitted on that localnet are active public addresses.
func (h *Driver) ReconcileFloatingIP(ctx context.Context, r, vm, n domain.Resource, pool domain.FloatingPool, last bool) error {
	f := r.FloatingIP
	if f == nil || vm.Port == nil || vm.ProjectID != r.ProjectID || n.ProjectID != r.ProjectID || vm.ID != f.ServerID || n.ID != f.NetworkID || vm.Spec.NetworkID != n.ID || !n.UsesOVN() {
		return errors.New("floating IP binding ownership mismatch")
	}
	router := "openkvm-gw-" + n.ID
	external := "openkvm-ext-" + n.ID
	tenantPort := "gw-tenant-" + n.ID
	publicPort := "gw-public-" + n.ID
	inside := "to-gw-" + n.ID
	outside := "to-public-" + n.ID
	localnet := "provider-" + n.ID
	var args nbTransaction
	command := args.add
	inbound := "inport == " + strconv.Quote(localnet) + " && ip4.dst == " + f.Address
	outbound := "inport == " + strconv.Quote(outside) + " && ip4.src == " + f.Address
	switch r.Operation {
	case domain.OperationUnbindIP:
		if last {
			command("--if-exists", "lsp-del", inside)
			command("--if-exists", "lr-del", router)
			command("--if-exists", "ls-del", external)
		} else {
			row, err := h.nb(ctx, "--if-exists", "get", "Logical_Router", router, "_uuid")
			if err != nil {
				return err
			}
			if strings.TrimSpace(row) != "" {
				command("--if-exists", "lr-nat-del", router, "dnat_and_snat", f.Address)
				command("acl-del", external, "from-lport", "2000", inbound)
				command("acl-del", external, "from-lport", "2000", outbound)
			}
		}
		// Also synchronize retries of an already committed withdrawal. Do not
		// recycle the address while an old datapath can still serve its owner.
		command("sync")
		_, err := h.nbWait(ctx, "hv", args...)
		return err
	case domain.OperationBindIP:
		private, err := netip.ParsePrefix(n.CIDR)
		if err != nil || !private.Addr().Is4() || private.Bits() != 24 {
			return errors.New("invalid private subnet")
		}
		uplink, err := netip.ParseAddr(n.UplinkIPv4)
		if err != nil || !uplink.Is4() || !pool.Prefix.Contains(uplink) {
			return errors.New("invalid reserved router uplink")
		}
		dhcp, err := h.dhcpRow(ctx, n)
		if err != nil {
			return err
		}
		if dhcp == "" {
			return errors.New("missing private network DHCP options")
		}
		gateway := private.Masked().Addr().Next().Next()
		mac := func(prefix string, a netip.Addr) string {
			b := a.As4()
			return fmt.Sprintf("%s:%02x:%02x:%02x:%02x", prefix, b[0], b[1], b[2], b[3])
		}
		command("--may-exist", "lr-add", router)
		command("set", "Logical_Router", router, "external_ids:openkvm_project="+r.ProjectID)
		command("--may-exist", "ls-add", external)
		command("--may-exist", "lsp-add", external, localnet)
		command("lsp-set-type", localnet, "localnet")
		command("lsp-set-addresses", localnet, "unknown")
		command("lsp-set-options", localnet, "network_name="+pool.Physnet)
		command("--may-exist", "lrp-add", router, tenantPort, mac("0a:01", gateway), netip.PrefixFrom(gateway, private.Bits()).String())
		command("--may-exist", "lrp-add", router, publicPort, mac("0a:02", uplink), netip.PrefixFrom(uplink, pool.Gateway.Bits()).String())
		monitored := len(h.uplinks) != 0 && h.floatingPool.SameExternalNetwork(pool)
		if err := h.gatewayPlacement(ctx, &args, n.ID, pool.Chassis, false, monitored); err != nil {
			return err
		}
		command("--may-exist", "lsp-add", switchName(n), inside)
		command("lsp-set-type", inside, "router")
		command("lsp-set-addresses", inside, "router")
		command("lsp-set-options", inside, "router-port="+tenantPort)
		command("--may-exist", "lsp-add", external, outside)
		command("lsp-set-type", outside, "router")
		command("lsp-set-addresses", outside, "router")
		command("lsp-set-options", outside, "router-port="+publicPort, "nat-addresses=router")
		command("--may-exist", "lr-route-add", router, "0.0.0.0/0", pool.Gateway.Addr().String(), publicPort)
		command("set", "DHCP_Options", dhcp, "options:router="+gateway.String())
		command("--may-exist", "acl-add", external, "from-lport", "1000", "ip", "drop")
		command("--may-exist", "acl-add", external, "from-lport", "2000", inbound, "allow-stateless")
		command("--may-exist", "acl-add", external, "from-lport", "2000", outbound, "allow-stateless")
		command("--may-exist", "--stateless", "lr-nat-add", router, "dnat_and_snat", f.Address, vm.Port.IPv4)
	default:
		return errors.New("unknown floating IP operation")
	}
	_, err := h.nb(ctx, args...)
	return err
}
