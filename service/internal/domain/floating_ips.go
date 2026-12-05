package domain

import (
	"encoding/binary"
	"errors"
	"net/netip"
	"regexp"
	"strings"
	"time"
)

type FloatingIP struct {
	Address   string `json:"address"`
	ServerID  string `json:"server_id,omitempty"`
	NetworkID string `json:"network_id,omitempty"`
}

type FloatingPool struct {
	Prefix              netip.Prefix
	Gateway             netip.Prefix // upstream router's address and physical subnet length
	Physnet             string
	Chassis             string // ordered, comma-separated OVN system IDs (legacy records have one)
	RouterUplinkReserve uint32 // minimum free addresses after a floating IP allocation
}

var providerName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,252}$`)

func ParseFloatingPool(cidr, gateway, physnet, chassis string) (*FloatingPool, error) {
	if cidr == "" && gateway == "" && physnet == "" && chassis == "" {
		return nil, nil
	}
	p, e := netip.ParsePrefix(cidr)
	g, ge := netip.ParsePrefix(gateway)
	if e != nil || ge != nil || !p.Addr().Is4() || !g.Addr().Is4() || p != p.Masked() || !providerName.MatchString(physnet) {
		return nil, errors.New("floating IP configuration requires an IPv4 allocation prefix, upstream gateway/prefix, physnet and gateway chassis")
	}
	if g.Bits() > p.Bits() || !g.Contains(p.Addr()) || !g.Addr().IsGlobalUnicast() || !p.Addr().IsGlobalUnicast() || g.Overlaps(netip.MustParsePrefix("10.96.0.0/12")) || g.Addr() == g.Masked().Addr() || !g.Contains(g.Addr().Next()) {
		return nil, errors.New("floating pool must lie within a usable external subnet distinct from tenant subnets")
	}
	names := strings.Split(chassis, ",")
	if len(names) > 32767 {
		return nil, errors.New("gateway chassis count exceeds the OVN priority range")
	}
	seen := make(map[string]bool, len(names))
	for i, name := range names {
		name = strings.TrimSpace(name)
		if !providerName.MatchString(name) || seen[name] {
			return nil, errors.New("gateway chassis must be distinct, nonempty OVN system IDs")
		}
		seen[name] = true
		names[i] = name
	}
	return &FloatingPool{Prefix: p, Gateway: g, Physnet: physnet, Chassis: strings.Join(names, ","), RouterUplinkReserve: 1}, nil
}

func (p FloatingPool) SameExternalNetwork(other FloatingPool) bool {
	return p.Prefix == other.Prefix && p.Gateway == other.Gateway && p.Physnet == other.Physnet
}

// Both floating IPs and router uplinks occupy the same operator-reserved range.
// Allocation and association run inside the same bbolt transaction as insertion.
func (st *State) nextPublicIPv4(pool FloatingPool, reserve uint32) (string, error) {
	used := map[string]bool{}
	for _, r := range st.Resources {
		if r.FloatingIP != nil {
			used[r.FloatingIP.Address] = true
		}
		if r.UplinkIPv4 != "" {
			used[r.UplinkIPv4] = true
		}
	}
	if len(used) > 0 && (st.FloatingPool == nil || !st.FloatingPool.SameExternalNetwork(pool)) {
		return "", Conflict("external network configuration differs from existing reservations")
	}
	subnet := pool.Gateway
	broadcast := subnet.Addr().As4()
	binary.BigEndian.PutUint32(broadcast[:], binary.BigEndian.Uint32(broadcast[:])|(^uint32(0)>>subnet.Bits()))
	for _, a := range []netip.Addr{subnet.Addr(), subnet.Masked().Addr(), netip.AddrFrom4(broadcast)} {
		if pool.Prefix.Contains(a) {
			used[a.String()] = true
		}
	}
	capacity := int64(1) << (32 - pool.Prefix.Bits())
	if reserve > 0 && capacity-int64(len(used)) <= int64(reserve) {
		return "", Conflict("remaining external IPv4 capacity reserved for router uplinks")
	}
	for a := pool.Prefix.Addr(); a.IsValid() && pool.Prefix.Contains(a); a = a.Next() {
		if !used[a.String()] {
			st.FloatingPool = &pool
			return a.String(), nil
		}
	}
	return "", Conflict("external IPv4 pool exhausted (the first binding on a network also needs a router uplink)")
}

func (st *State) AllocateFloatingIP(pid, name string, pool FloatingPool) (Resource, error) {
	if name == "" {
		name = "floating-ip"
	}
	if !ValidName(name) {
		return Resource{}, InvalidInput("invalid floating IP name")
	}
	p, ok := st.Projects[pid]
	if !ok {
		return Resource{}, ErrNotFound
	}
	if st.Usage(pid).FloatingIPs >= p.Quota.FloatingIPs {
		return Resource{}, Conflict("project floating IP quota exceeded")
	}
	addr, err := st.nextPublicIPv4(pool, max(1, pool.RouterUplinkReserve))
	if err != nil {
		return Resource{}, err
	}
	r := Resource{Kind: KindFloatingIP, ID: NewID(), ProjectID: pid, Name: name, Phase: PhaseReady, Created: time.Now().UTC(), FloatingIP: &FloatingIP{Address: addr}}
	st.Resources[r.ID] = r
	return r, nil
}

func (st *State) HasFloatingIP(server string) bool {
	for _, r := range st.Resources {
		if r.FloatingIP != nil && r.FloatingIP.ServerID == server {
			return true
		}
	}
	return false
}

func (st *State) BindFloatingIP(r *Resource, server string, pool FloatingPool) error {
	if st.FloatingPool == nil || !st.FloatingPool.SameExternalNetwork(pool) {
		return Conflict("external network configuration differs from the allocation")
	}
	vm, err := st.Lookup(r.ProjectID, KindServer, server)
	if err != nil {
		return err
	}
	if vm.Port == nil || vm.Phase != PhaseReady {
		return Conflict("a ready OVN server is required")
	}
	if st.HasFloatingIP(server) {
		return Conflict("server already has a floating IP reservation")
	}
	n, err := st.Lookup(r.ProjectID, KindNetwork, vm.Spec.NetworkID)
	if err != nil || !n.UsesOVN() || n.Phase != PhaseReady {
		return Conflict("project OVN network unavailable")
	}
	if n.UplinkIPv4 == "" {
		n.UplinkIPv4, err = st.nextPublicIPv4(pool, 0)
		if err != nil {
			return err
		}
		st.Resources[n.ID] = n
	}
	r.FloatingIP.ServerID = server
	r.FloatingIP.NetworkID = n.ID
	r.Phase = PhasePending
	r.Operation = OperationBindIP
	return nil
}
