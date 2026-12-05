package domain

import (
	"fmt"
	"net/netip"
)

const NetworkOVN = "ovn"
const NetworkNAT = "nat"

// A port belongs to the VM for its entire lifetime, including failed jobs and
// migration recovery. Only the chassis changes on a confirmed handover.
type NetworkPort struct {
	IPv4    string `json:"ipv4"`
	MAC     string `json:"mac"`
	Chassis string `json:"chassis"`
}

func (r Resource) UsesOVN() bool {
	return r.Kind == KindNetwork && r.Spec.NetworkMode == NetworkOVN || r.Kind == KindServer && r.Port != nil
}

func (st *State) allocatePort(network Resource) (*NetworkPort, error) {
	prefix, err := netip.ParsePrefix(network.CIDR)
	if err != nil || prefix.Bits() != 24 || !prefix.Addr().Is4() {
		return nil, fmt.Errorf("invalid IPv4 subnet for network %s", network.ID)
	}
	used := map[string]bool{}
	for _, vm := range st.Resources {
		if vm.Spec.NetworkID == network.ID && vm.Port != nil {
			used[vm.Port.IPv4] = true
		}
	}
	addr := prefix.Masked().Addr().As4()
	for i := 10; i <= 254; i++ {
		addr[3] = byte(i)
		ip := netip.AddrFrom4(addr).String()
		if !used[ip] {
			return &NetworkPort{IPv4: ip, MAC: fmt.Sprintf("02:00:%02x:%02x:%02x:%02x", addr[0], addr[1], addr[2], addr[3])}, nil
		}
	}
	return nil, Conflict("network IPv4 address pool exhausted")
}
