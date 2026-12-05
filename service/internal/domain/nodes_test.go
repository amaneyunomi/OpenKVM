package domain

import "testing"

func TestNodeRetirementFencesReservations(t *testing.T) {
	for label, blocker := range map[string]Resource{
		"queued server":   {Kind: KindServer, NodeID: "retiring", Phase: PhasePending},
		"snapshot":        {Kind: KindImage, NodeID: "retiring", Phase: PhasePending, Operation: OperationSnapshot},
		"cancel snapshot": {Kind: KindImage, NodeID: "retiring", Phase: PhasePending, Operation: OperationCancelSnapshot},
		"migration":       {Kind: KindServer, NodeID: LocalNode, Operation: OperationMigrate, Migration: &Migration{TargetNodeID: "retiring"}},
		"network job":     {Kind: KindNetwork, NodeID: "retiring", Phase: PhasePending, Operation: OperationCreate},
	} {
		t.Run(label, func(t *testing.T) {
			st := NewState()
			st.Resources["network"] = Resource{ID: "network", Kind: KindNetwork, NodeID: "retiring", Phase: PhaseReady}
			st.Resources["blocker"] = blocker
			if id, err := st.NextIdleNetworkReplica("retiring"); err == nil || id != "" {
				t.Fatalf("retirement admitted with %s still present", label)
			}
		})
	}
}

func TestNodeCapacityCountsGuestAndReservationOnce(t *testing.T) {
	st := NewState()
	st.Resources["vm"] = Resource{ID: "vm", Kind: KindServer, Spec: Spec{VCPUs: 4, MemoryMiB: 2048, DiskGiB: 5}}
	s := NodeSample{HostUUID: "physical", Total: ComputeCapacity{VCPUs: 12, MemoryMiB: 8192}, FreeMemoryMiB: 5500, Guests: map[string]GuestAllocation{
		"openkvm-vm": {ComputeCapacity: ComputeCapacity{VCPUs: 4, MemoryMiB: 2048}, ResidentMiB: 1024},
		"external":   {ComputeCapacity: ComputeCapacity{VCPUs: 2, MemoryMiB: 1024}, ResidentMiB: 512},
	}}
	view := st.NodeView(st.Nodes[LocalNode], s, 0)
	if view.Available.VCPUs != 6 || view.Available.MemoryMiB != 3964 || view.Reserved.VCPUs != 4 {
		t.Fatal(view)
	}
	disk := DiskSample{FreeBytes: 6 * GiB, Allocated: map[string]int64{"vm": 2 * GiB}}
	if n := st.SharedAvailableGiB(disk); n != 3 {
		t.Fatalf("shared free = %d", n)
	}
	r := Resource{Kind: KindServer, Spec: Spec{VCPUs: 1, MemoryMiB: 128, DiskGiB: 4}}
	if err := st.Place(&r, Inventory{Nodes: map[string]NodeSample{LocalNode: s}, Disk: disk}); err == nil {
		t.Fatal("overcommitted shared disk")
	}
}
