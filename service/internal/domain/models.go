package domain

import "time"

type User struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Admin    bool   `json:"admin"`
	Disabled bool   `json:"disabled"`
}

type Account struct {
	User
	Hash               string
	Salt               string
	ConfigPasswordHash string `json:",omitempty"`
}

type Session struct {
	UserID  string
	Expires time.Time
}

type Quota struct {
	Servers     int `json:"servers"`
	VCPUs       int `json:"vcpus"`
	MemoryMiB   int `json:"memory_mib"`
	DiskGiB     int `json:"disk_gib"`
	Networks    int `json:"networks"`
	Images      int `json:"images"`
	Volumes     int `json:"volumes"`
	FloatingIPs int `json:"floating_ips"`
}

type Project struct {
	ID      string          `json:"id"`
	Name    string          `json:"name"`
	Members map[string]bool `json:"members"`
	Quota   Quota           `json:"quota"`
}

// Spec contains only validated inputs. Host paths and libvirt names are derived from IDs.
type Spec struct {
	Rules            []SecurityRule `json:"rules,omitempty"`
	SecurityGroupIDs []string       `json:"security_group_ids,omitempty"`
	NetworkMode      string         `json:"network_mode,omitempty"`
	SizeBytes        int64          `json:"size_bytes,omitempty"`
	ImageFormat      string         `json:"image_format,omitempty"`
	VirtualSizeBytes int64          `json:"virtual_size_bytes,omitempty"`
	DiskGiB          int            `json:"disk_gib,omitempty"`
	VCPUs            int            `json:"vcpus,omitempty"`
	MemoryMiB        int            `json:"memory_mib,omitempty"`
	ImageID          string         `json:"image_id,omitempty"`
	NetworkID        string         `json:"network_id,omitempty"`
	VolumeIDs        []string       `json:"volume_ids,omitempty"`
	SSHPublicKey     string         `json:"ssh_public_key,omitempty"`
}

type Resource struct {
	FloatingIP              *FloatingIP  `json:"floating_ip,omitempty"`
	UplinkIPv4              string       `json:"uplink_ipv4,omitempty"`
	PendingSecurityGroupIDs []string     `json:"pending_security_group_ids,omitempty"`
	Port                    *NetworkPort `json:"port,omitempty"`
	Migration               *Migration   `json:"migration,omitempty"`
	NodeID                  string       `json:"node_id,omitempty"`
	NetworkNodes            []string     `json:"network_nodes,omitzero"`
	ID                      string       `json:"id"`
	ProjectID               string       `json:"project_id"`
	Kind                    string       `json:"kind"`
	Name                    string       `json:"name"`
	Spec                    Spec         `json:"spec"`
	Phase                   string       `json:"status"`
	Operation               string       `json:"operation,omitempty"`
	Error                   string       `json:"error,omitempty"`
	SourceServerID          string       `json:"source_server_id,omitempty"`
	ChangeVolumeID          string       `json:"change_volume_id,omitempty"`
	CIDR                    string       `json:"cidr,omitempty"`
	SHA256                  string       `json:"sha256,omitempty"`
	Created                 time.Time    `json:"created_at"`
}

type State struct {
	FloatingPool *FloatingPool `json:",omitempty"`
	Nodes        map[string]Node
	Users        map[string]Account
	Sessions     map[string]Session
	Projects     map[string]Project
	Resources    map[string]Resource
}

// NewState initializes the maps stored in the v1 database record.
func NewState() State {
	return State{
		Nodes:     map[string]Node{LocalNode: {ID: LocalNode, Name: LocalNode, URI: LocalURI, Enabled: true}},
		Users:     make(map[string]Account),
		Sessions:  make(map[string]Session),
		Projects:  make(map[string]Project),
		Resources: make(map[string]Resource),
	}
}
