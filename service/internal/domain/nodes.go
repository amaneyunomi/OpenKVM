package domain

import (
	"slices"
	"time"
)

const LocalNode = "local"
const LocalURI = "qemu:///system"

type Node struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	URI      string `json:"uri"`
	HostUUID string `json:"host_uuid,omitempty"`
	Enabled  bool   `json:"enabled"`
}

// Existing v1 servers and networks were created on the controller's KVM host.
func (r Resource) Owner() string {
	if r.NodeID == "" {
		return LocalNode
	}
	return r.NodeID
}

func (r Resource) NetworkHosts() []string {
	// Legacy records omit the list. An explicit empty list is a ready
	// network whose final local replica was removed during node retirement.
	if r.NetworkNodes == nil {
		return []string{r.Owner()}
	}
	return r.NetworkNodes
}

func (st *State) NodeInUse(id string) bool {
	for _, r := range st.Resources {
		if r.reservesComputeNode(id) || (r.Kind == KindNetwork && slices.Contains(r.NetworkHosts(), id)) {
			return true
		}
	}
	return false
}

func (r Resource) reservesComputeNode(id string) bool {
	if r.Migrating() && r.Migration.TargetNodeID == id {
		return true
	}
	return r.Owner() == id && (r.Kind == KindServer || r.Operation == OperationSnapshot || r.Operation == OperationCancelSnapshot)
}

// NextIdleNetworkReplica refuses partial retirement while workload operations
// still own the node. Disabled nodes remain addressable for cleanup and retry.
func (st *State) NextIdleNetworkReplica(id string) (string, error) {
	var next string
	for _, r := range st.Resources {
		if r.reservesComputeNode(id) {
			return "", Conflict("node still owns a server, migration or snapshot")
		}
		if r.Kind != KindNetwork || !slices.Contains(r.NetworkHosts(), id) {
			continue
		}
		if r.Phase != PhaseReady {
			return "", Conflict("finish or retry the network operation before retiring the node")
		}
		if next == "" || r.ID < next {
			next = r.ID
		}
	}
	return next, nil
}

func (st *State) ForgetNetworkHost(networkID, nodeID string) {
	n, ok := st.Resources[networkID]
	if !ok || n.Kind != KindNetwork || !slices.Contains(n.NetworkHosts(), nodeID) {
		return
	}
	n.NetworkNodes = slices.DeleteFunc(n.NetworkHosts(), func(id string) bool { return id == nodeID })
	if n.Owner() == nodeID {
		n.NodeID = ""
		if len(n.NetworkNodes) > 0 {
			n.NodeID = n.NetworkNodes[0]
		}
	}
	st.Resources[networkID] = n
}

type ComputeCapacity struct {
	VCPUs     int `json:"vcpus"`
	MemoryMiB int `json:"memory_mib"`
}

type GuestAllocation struct {
	ComputeCapacity
	ResidentMiB int
}

type NodeSample struct {
	OVNChassis    string
	HostUUID      string
	Total         ComputeCapacity
	FreeMemoryMiB int
	Guests        map[string]GuestAllocation
	CheckedAt     time.Time
}

type DiskSample struct {
	FreeBytes int64
	// Physical blocks already allocated to this resource's primary file.
	Allocated map[string]int64
}

type Inventory struct {
	Nodes map[string]NodeSample
	Disk  DiskSample
}

func (i Inventory) chassisCounts() map[string]int {
	counts := make(map[string]int)
	for _, sample := range i.Nodes {
		if sample.OVNChassis != "" {
			counts[sample.OVNChassis]++
		}
	}
	return counts
}

type NodeView struct {
	OVNChassis string `json:"ovn_chassis,omitempty"`
	Node
	Online                 bool            `json:"online"`
	CheckedAt              time.Time       `json:"checked_at,omitempty"`
	Total                  ComputeCapacity `json:"total"`
	Reserved               ComputeCapacity `json:"reserved"`
	Available              ComputeCapacity `json:"available"`
	SharedDiskAvailableGiB int64           `json:"shared_disk_available_gib"`
}

func (st *State) NodeView(n Node, sample NodeSample, diskGiB int64) NodeView {
	return st.nodeView(n, sample, diskGiB, "")
}

func (st *State) nodeView(n Node, sample NodeSample, diskGiB int64, skipTargetReservation string) NodeView {
	v := NodeView{Node: n, CheckedAt: sample.CheckedAt, SharedDiskAvailableGiB: diskGiB}
	// Count database reservations even when the node is offline or a job failed.
	managed := make(map[string]ComputeCapacity)
	for _, r := range st.Resources {
		incoming := r.Migrating() && r.Migration.TargetNodeID == n.ID && r.ID != skipTargetReservation
		if r.Kind == KindServer && (r.Owner() == n.ID || incoming) {
			c := ComputeCapacity{VCPUs: r.Spec.VCPUs, MemoryMiB: r.Spec.MemoryMiB}
			managed["openkvm-"+r.ID] = c
			v.Reserved.VCPUs += c.VCPUs
			v.Reserved.MemoryMiB += c.MemoryMiB
		}
	}
	if sample.HostUUID == "" || (n.HostUUID != "" && n.HostUUID != sample.HostUUID) {
		return v
	}
	// A compute-only endpoint may have been enrolled while the local libvirt
	// service was offline. Never schedule the same hardware through both URIs.
	if n.ID == LocalNode && n.HostUUID == "" {
		for _, registered := range st.Nodes {
			if registered.ID != LocalNode && registered.HostUUID == sample.HostUUID {
				return v
			}
		}
	}
	v.Online = true
	v.OVNChassis = sample.OVNChassis
	v.HostUUID = sample.HostUUID
	v.Total = sample.Total
	committed := v.Reserved
	unbacked := v.Reserved.MemoryMiB
	for name, g := range sample.Guests {
		c := managed[name]
		// A managed guest can be visible in both snapshots. Count its larger
		// definition once; this also accounts for externally resized guests.
		extraCPU := max(0, g.VCPUs-c.VCPUs)
		extraRAM := max(0, g.MemoryMiB-c.MemoryMiB)
		committed.VCPUs += extraCPU
		committed.MemoryMiB += extraRAM
		unbacked += extraRAM - min(max(g.MemoryMiB, c.MemoryMiB), g.ResidentMiB)
	}
	v.Available = ComputeCapacity{
		VCPUs:     max(0, sample.Total.VCPUs-committed.VCPUs),
		MemoryMiB: max(0, min(sample.Total.MemoryMiB-committed.MemoryMiB, sample.FreeMemoryMiB-unbacked)),
	}
	return v
}

func (st *State) SharedAvailableGiB(sample DiskSample) int64 {
	return st.SharedAvailableBytes(sample) / GiB
}

func (st *State) SharedAvailableBytes(sample DiskSample) int64 {
	free := sample.FreeBytes
	for _, r := range st.Resources {
		var bytes int64
		switch r.Kind {
		case KindImage:
			bytes = r.imageReservation()
		case KindServer, KindVolume:
			bytes = int64(r.Spec.DiskGiB) * GiB
		default:
			continue
		}
		free -= max(0, bytes-sample.Allocated[r.ID])
		if free <= 0 {
			return 0
		}
	}
	return free
}

// Place runs inside the same write transaction as quota and resource insertion.
// Prefer the most remaining RAM, then vCPUs, then the stable node ID.
func (st *State) Place(r *Resource, inventory Inventory) error {
	availableDisk := st.SharedAvailableGiB(inventory.Disk)
	if r.Kind == KindServer && int64(r.Spec.DiskGiB) > availableDisk {
		return Conflict("insufficient shared disk capacity")
	}
	var best NodeView
	var chassisCount map[string]int
	if r.UsesOVN() {
		chassisCount = inventory.chassisCounts()
	}
	for _, n := range st.Nodes {
		v := st.NodeView(n, inventory.Nodes[n.ID], availableDisk)
		if r.UsesOVN() && chassisCount[v.OVNChassis] != 1 {
			continue
		}
		if !n.Enabled || !v.Online || v.Available.VCPUs < r.Spec.VCPUs || v.Available.MemoryMiB < r.Spec.MemoryMiB {
			continue
		}
		if best.ID == "" || v.Available.MemoryMiB > best.Available.MemoryMiB ||
			(v.Available.MemoryMiB == best.Available.MemoryMiB && (v.Available.VCPUs > best.Available.VCPUs ||
				(v.Available.VCPUs == best.Available.VCPUs && v.ID < best.ID))) {
			best = v
		}
	}
	if best.ID == "" {
		return Conflict("no online enabled KVM node fits the request")
	}
	r.NodeID = best.ID
	if r.Port != nil {
		r.Port.Chassis = best.OVNChassis
	}
	if n := st.Nodes[best.ID]; n.HostUUID == "" {
		n.HostUUID = best.HostUUID
		st.Nodes[n.ID] = n
	}
	if r.Kind == KindNetwork {
		r.NetworkNodes = []string{best.ID}
		return nil
	}
	st.TrackNetworkHost(r.Spec.NetworkID, best.ID)
	return nil
}

func (st *State) TrackNetworkHost(networkID, nodeID string) {
	network := st.Resources[networkID]
	hosts := network.NetworkHosts()
	if !slices.Contains(hosts, nodeID) {
		if len(hosts) == 0 {
			network.NodeID = nodeID
		}
		network.NetworkNodes = append(hosts, nodeID)
		st.Resources[network.ID] = network
	}
}
