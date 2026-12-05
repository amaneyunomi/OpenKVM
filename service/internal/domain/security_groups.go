package domain

import (
	"encoding/json"
	"net/netip"
)

// An omitted bound is the zero value. Reject explicit zero so a client typo
// cannot silently turn a single-port rule into an all-ports rule.
type RulePort uint16

func (p *RulePort) UnmarshalJSON(raw []byte) error {
	var n uint16
	if err := json.Unmarshal(raw, &n); err != nil {
		return err
	}
	if n == 0 {
		return InvalidInput("destination port must be in 1..65535")
	}
	*p = RulePort(n)
	return nil
}

// Rules allow new IPv4 connections. Port bounds refer to the destination port.
type SecurityRule struct {
	Direction  string   `json:"direction"`
	Protocol   string   `json:"protocol"`
	RemoteCIDR string   `json:"remote_cidr,omitempty"`
	PortMin    RulePort `json:"port_min,omitempty"`
	PortMax    RulePort `json:"port_max,omitempty"`
}

func ValidateRules(rules []SecurityRule) error {
	seen := make(map[SecurityRule]bool)
	for _, r := range rules {
		if r.Direction != "ingress" && r.Direction != "egress" {
			return InvalidInput("direction must be ingress or egress")
		}
		switch r.Protocol {
		case "tcp", "udp":
			if (r.PortMin == 0) != (r.PortMax == 0) || r.PortMax < r.PortMin {
				return InvalidInput("specify both destination port bounds in 1..65535 or omit both")
			}
		case "any", "icmp":
			if r.PortMin != 0 || r.PortMax != 0 {
				return InvalidInput("port bounds require tcp or udp")
			}
		default:
			return InvalidInput("protocol must be any, tcp, udp or icmp")
		}
		if r.RemoteCIDR != "" {
			p, err := netip.ParsePrefix(r.RemoteCIDR)
			if err != nil || !p.Addr().Is4() || p != p.Masked() {
				return InvalidInput("remote_cidr must be an IPv4 network prefix")
			}
			if p.Bits() == 0 {
				r.RemoteCIDR = ""
			}
		}
		if seen[r] {
			return InvalidInput("duplicate security group rule")
		}
		seen[r] = true
	}
	return nil
}

func (st *State) CheckSecurityGroups(project string, port *NetworkPort, ids []string) error {
	if port == nil && len(ids) > 0 {
		return Conflict("security groups require an OVN port")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		if seen[id] {
			return InvalidInput("duplicate security group")
		}
		group, err := st.Lookup(project, KindSecurityGroup, id)
		if err != nil || group.Phase != PhaseReady {
			return Conflict("ready project security group required")
		}
		seen[id] = true
	}
	return nil
}
