package domain

import "time"

const GatewayProbeFreshness = 45 * time.Second

// Probe fields describe the latest measurement. Health and FaultSince reflect
// the monitor's debounced decision, which can span multiple measurements.
type GatewayStatus struct {
	Chassis        string     `json:"chassis"`
	Interface      string     `json:"interface,omitempty"`
	Physnet        string     `json:"physnet"`
	Upstream       string     `json:"upstream"`
	Priority       int        `json:"priority"`
	InterfaceState string     `json:"interface_state"`
	UpstreamState  string     `json:"upstream_state"`
	Health         string     `json:"health"`
	Reason         string     `json:"probe_reason,omitempty"`
	CheckedAt      *time.Time `json:"checked_at,omitempty"`
	FaultSince     *time.Time `json:"fault_since,omitempty"`
	FaultReason    string     `json:"fault_reason,omitempty"`
	RecoveredAt    *time.Time `json:"recovered_at,omitempty"`
	Stale          bool       `json:"stale"`
}

type GatewayOwner struct {
	NetworkID  string     `json:"network_id"`
	ProjectID  string     `json:"project_id"`
	State      string     `json:"state"`
	Active     string     `json:"active_chassis,omitempty"`
	ObservedAt *time.Time `json:"observed_at,omitempty"`
}

type GatewayBindingChange struct {
	Chassis string
	Removed bool
}

type GatewayEvent struct {
	ID        uint64    `json:"id"`
	At        time.Time `json:"observed_at"`
	Type      string    `json:"type"`
	Severity  string    `json:"severity"`
	Reason    string    `json:"reason"`
	Physnet   string    `json:"physnet"`
	Chassis   string    `json:"chassis,omitempty"`
	NetworkID string    `json:"network_id,omitempty"`
	ProjectID string    `json:"project_id,omitempty"`
	From      string    `json:"from_chassis,omitempty"`
	To        string    `json:"to_chassis,omitempty"`
}
