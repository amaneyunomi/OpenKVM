package domain

// These values are persisted in v1 metadata and returned by the HTTP API.
const (
	KindFloatingIP          = "floating-ips"
	OperationBindIP         = "bind_floating_ip"
	OperationUnbindIP       = "unbind_floating_ip"
	KindSecurityGroup       = "security-groups"
	OperationRules          = "update_rules"
	OperationSecurityGroups = "update_security_groups"
	KindServer              = "servers"
	KindImage               = "images"
	KindNetwork             = "networks"
	KindVolume              = "volumes"
	PhasePending            = "pending"
	PhaseReady              = "ready"
	PhaseError              = "error"
	PhaseAwaitingUpload     = "awaiting_upload"
	PhaseUploading          = "uploading"
	OperationCreate         = "create"
	OperationDelete         = "delete"
	OperationSnapshot       = "snapshot"
	OperationCancelSnapshot = "cancel_snapshot"
	OperationAttach         = "attach"
	OperationDetach         = "detach"
	OperationEjectISO       = "eject_iso"
	OperationMigrate        = "migrate"
)
