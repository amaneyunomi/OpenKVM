package libvirt

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"openkvm/internal/domain"
)

// Port group names also appear as identifiers inside OVN match expressions.
func portGroupName(id string) string { return "openkvm_sg_" + strings.ReplaceAll(id, "-", "") }

// Replace the entire ACL set in one NB transaction, preserving port membership.
func (h *Driver) ApplySecurityGroup(ctx context.Context, group domain.Resource) error {
	if err := domain.ValidateRules(group.Spec.Rules); err != nil {
		return err
	}
	pg := portGroupName(group.ID)
	row, err := h.nb(ctx, "--if-exists", "get", "Port_Group", pg, "_uuid")
	if err != nil {
		return err
	}
	var args []string
	if strings.TrimSpace(row) == "" {
		args = []string{"pg-add", pg, "--", "set", "Port_Group", pg, "external_ids:openkvm_project=" + group.ProjectID}
	} else {
		args = []string{"clear", "Port_Group", pg, "acls"}
	}
	add := func(direction, priority, condition, action string) {
		port, stage := "inport", "from-lport"
		if direction == "ingress" {
			port, stage = "outport", "to-lport"
		}
		match := port + " == @" + pg
		if condition != "" {
			match += " && (" + condition + ")"
		}
		args = append(args, "--", "--type=port-group", "acl-add", pg, stage, priority, match, action)
	}
	for _, direction := range []string{"ingress", "egress"} {
		add(direction, "1000", "", "drop")
		add(direction, "2000", "arp || eth.type == 0x8035", "allow-stateless")
	}
	// OVN's native DHCP server MAC uses the reserved 06:00 prefix. Guest
	// ports have enforced 02:00 MACs. Limit the DHCP exceptions to this path.
	serverMAC := "06:00:00:00:00:00/ff:ff:00:00:00:00"
	add("egress", "2000", "ip4 && udp.src == 68 && udp.dst == 67 && ((eth.bcast && ip4.dst == 255.255.255.255) || eth.dst == "+serverMAC+")", "allow-stateless")
	add("ingress", "2000", "ip4 && udp.src == 67 && udp.dst == 68 && eth.src == "+serverMAC, "allow-stateless")
	for _, r := range group.Spec.Rules {
		add(r.Direction, "1500", ruleMatch(r), "allow-related")
	}
	_, err = h.nb(ctx, args...)
	return err
}

func ruleMatch(r domain.SecurityRule) string {
	match := "ip4"
	if r.RemoteCIDR != "" && r.RemoteCIDR != "0.0.0.0/0" {
		field := "ip4.dst"
		if r.Direction == "ingress" {
			field = "ip4.src"
		}
		match += " && " + field + " == " + r.RemoteCIDR
	}
	switch r.Protocol {
	case "icmp":
		match += " && icmp4"
	case "tcp", "udp":
		match += " && " + r.Protocol
		if r.PortMin != 0 {
			field := r.Protocol + ".dst"
			if r.PortMin == r.PortMax {
				match += fmt.Sprintf(" && %s == %d", field, r.PortMin)
			} else {
				match += fmt.Sprintf(" && %s >= %d && %s <= %d", field, r.PortMin, field, r.PortMax)
			}
		}
	}
	return match
}

// 'ports' stores the NB row UUID, whereas libvirt's interfaceid is the LSP
// name. Resolve the name inside the same transaction as the membership change.
func membershipCommands(vm domain.Resource, oldIDs, newIDs []string) []string {
	if len(oldIDs)+len(newIDs) == 0 {
		return nil
	}
	args := []string{"--id=@vif", "get", "Logical_Switch_Port", vm.ID}
	for _, id := range oldIDs {
		if !slices.Contains(newIDs, id) {
			args = append(args, "--", "remove", "Port_Group", portGroupName(id), "ports", "@vif")
		}
	}
	for _, id := range newIDs {
		args = append(args, "--", "add", "Port_Group", portGroupName(id), "ports", "@vif")
	}
	return args
}

func (h *Driver) UpdatePortGroups(ctx context.Context, vm domain.Resource) error {
	args := membershipCommands(vm, vm.Spec.SecurityGroupIDs, vm.PendingSecurityGroupIDs)
	if len(args) == 0 {
		return nil
	}
	_, err := h.nb(ctx, args...)
	return err
}

func (h *Driver) RemoveSecurityGroup(ctx context.Context, group domain.Resource) error {
	_, err := h.nb(ctx, "--if-exists", "destroy", "Port_Group", portGroupName(group.ID))
	return err
}
