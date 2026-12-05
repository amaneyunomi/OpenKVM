package domain

import "time"

const (
	MigrationCold         = "cold"
	MigrationLive         = "live"
	MigrationQueued       = "queued"
	MigrationTransferring = "transferring"
	MigrationCommitting   = "committing"
	MigrationSucceeded    = "succeeded"
	MigrationRolledBack   = "rolled_back"
)

// The current or most recent attempt is kept on the server's durable record.
// Only OperationMigrate holds the additional reservation on the destination.
type Migration struct {
	// Persist cleanup intent before touching the target. Older transfers
	// never installed a guard and can reconcile without nft.
	UDPGuard      bool       `json:"udp_guard,omitempty"`
	UDPRecovery   bool       `json:"udp_recovery,omitempty"`
	TargetChassis string     `json:"target_chassis,omitempty"`
	ID            string     `json:"id"`
	Mode          string     `json:"mode"`
	SourceNodeID  string     `json:"source_node_id"`
	TargetNodeID  string     `json:"target_node_id"`
	Stage         string     `json:"stage"`
	Message       string     `json:"message,omitempty"`
	CreatedAt     time.Time  `json:"created_at"`
	FinishedAt    *time.Time `json:"finished_at,omitempty"`
}

func (r Resource) Migrating() bool { return r.Operation == OperationMigrate && r.Migration != nil }

func (st *State) CheckMigrationTarget(vm Resource, target string, inventory Inventory) error {
	if target == vm.Owner() {
		return Conflict("destination is the current host")
	}
	n, ok := st.Nodes[target]
	if !ok {
		return ErrNotFound
	}
	view := st.nodeView(n, inventory.Nodes[target], 0, vm.ID)
	if vm.Port != nil {
		for id := range st.Nodes {
			if _, sampled := inventory.Nodes[id]; !sampled {
				return Conflict("registered nodes changed during OVN preflight")
			}
		}
		if inventory.chassisCounts()[view.OVNChassis] != 1 || view.OVNChassis == vm.Port.Chassis ||
			(vm.Migrating() && vm.Migration.TargetChassis != view.OVNChassis) {
			return Conflict("destination OVN chassis unavailable, duplicated or changed")
		}
	}
	if !n.Enabled || !view.Online {
		return Conflict("destination is offline or disabled")
	}
	if source := st.Nodes[vm.Owner()]; source.HostUUID != "" && source.HostUUID == view.HostUUID {
		return Conflict("source and destination refer to the same KVM host")
	}
	if view.Available.VCPUs < vm.Spec.VCPUs || view.Available.MemoryMiB < vm.Spec.MemoryMiB {
		return Conflict("insufficient destination CPU or memory")
	}
	net, err := st.Lookup(vm.ProjectID, KindNetwork, vm.Spec.NetworkID)
	if err != nil || net.Phase != PhaseReady {
		return Conflict("project network unavailable")
	}
	return nil
}
