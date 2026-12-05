package domain

import (
	"encoding/base64"
	"errors"
	"fmt"
	"slices"
	"strings"
)

func KnownKind(k string) bool {
	return k == KindServer || k == KindNetwork || k == KindVolume || k == KindImage || k == KindSecurityGroup || k == KindFloatingIP
}

func DiskFormat(format string) string {
	if format == "" {
		return "raw"
	}
	return format
}

func ValidDiskFormat(format string) bool {
	switch DiskFormat(format) {
	case "raw", "qcow2", "vhdx", "vmdk":
		return true
	}
	return false
}

func (st *State) Lookup(p, k, rid string) (Resource, error) {
	r, ok := st.Resources[rid]
	if !ok || r.ProjectID != p || r.Kind != k {
		return Resource{}, ErrNotFound
	}
	return r, nil
}

func (st *State) References(rid string) bool {
	for _, r := range st.Resources {
		if slices.Contains(r.Spec.SecurityGroupIDs, rid) || slices.Contains(r.PendingSecurityGroupIDs, rid) {
			return true
		}
		if r.Spec.ImageID == rid || r.Spec.NetworkID == rid || r.ChangeVolumeID == rid ||
			(r.SourceServerID == rid && (r.Operation == OperationSnapshot || r.Operation == OperationCancelSnapshot)) {
			return true
		}
		for _, v := range r.Spec.VolumeIDs {
			if v == rid {
				return true
			}
		}
	}
	return false
}

func validKey(key string) bool {
	if key == "" {
		return true
	}
	if len(key) > 8192 || strings.ContainsAny(key, "\r\n") {
		return false
	}
	fields := strings.Fields(key)
	if len(fields) < 2 {
		return false
	}
	switch fields[0] {
	case "ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521":
	default:
		return false
	}
	data, e := base64.StdEncoding.DecodeString(fields[1])
	return e == nil && len(data) > 4
}

func (st *State) Prepare(p Project, r *Resource) error {
	s := r.Spec
	if s.VirtualSizeBytes != 0 || (s.ImageFormat != "" && r.Kind != KindImage) {
		return InvalidInput("image format on a server and virtual size are assigned by the control plane")
	}
	if r.Kind != KindSecurityGroup && s.Rules != nil {
		return InvalidInput("rules require a security group")
	}
	if r.Kind != KindServer && s.SecurityGroupIDs != nil {
		return InvalidInput("security_group_ids require a server")
	}
	if s.NetworkMode != "" && (r.Kind != KindNetwork || (s.NetworkMode != NetworkOVN && s.NetworkMode != NetworkNAT)) {
		return InvalidInput("network_mode must be ovn or nat on a network")
	}
	if !ValidName(r.Name) {
		return InvalidInput("invalid resource name")
	}
	if r.Kind != KindServer && (s.VCPUs != 0 || s.MemoryMiB != 0 || s.ImageID != "" || s.NetworkID != "" || len(s.VolumeIDs) > 0 || s.SSHPublicKey != "") {
		return InvalidInput("server-only fields supplied")
	}
	if r.Kind != KindImage && s.SizeBytes != 0 {
		return InvalidInput("size_bytes is only valid for images")
	}
	if r.Kind != KindServer && r.Kind != KindVolume && s.DiskGiB != 0 {
		return InvalidInput("disk_GiB requires a volume or server")
	}
	if (r.Kind == KindServer || r.Kind == KindVolume) && (s.DiskGiB < 1 || s.DiskGiB > 65536) {
		return InvalidInput("disk_GiB outside 1..65536")
	}
	switch r.Kind {
	case KindSecurityGroup:
		return ValidateRules(s.Rules)
	case KindImage:
		if !ValidDiskFormat(s.ImageFormat) && s.ImageFormat != "iso" {
			return InvalidInput("unsupported image_format")
		}
		if s.SizeBytes < 1 || s.SizeBytes > 65536*GiB {
			return InvalidInput("invalid image file size")
		}
		r.Phase = PhaseAwaitingUpload
		r.Operation = ""
	case KindNetwork:
		cidr, e := subnetFor(st)
		if e != nil {
			return e
		}
		r.CIDR = cidr
	case KindServer:
		if s.VCPUs < 1 || s.VCPUs > 256 || s.MemoryMiB < 128 || s.MemoryMiB > 4194304 || len(s.VolumeIDs) > 24 || !validKey(s.SSHPublicKey) {
			return InvalidInput("invalid server sizing or SSH public key")
		}
		img, e := st.Lookup(p.ID, KindImage, s.ImageID)
		if e != nil || img.Phase != PhaseReady {
			return Conflict("ready project image required")
		}
		r.Spec.ImageFormat = img.Spec.ImageFormat
		required := img.Spec.VirtualSizeBytes
		if required == 0 {
			required = img.Spec.SizeBytes
		}
		if img.Spec.ImageFormat != "iso" && int64(s.DiskGiB)*GiB < required {
			return InvalidInput("root disk smaller than virtual image size")
		}
		net, e := st.Lookup(p.ID, KindNetwork, s.NetworkID)
		if e != nil || net.Phase != PhaseReady {
			return Conflict("ready project network required")
		}
		if net.UsesOVN() {
			r.Port, e = st.allocatePort(net)
			if e != nil {
				return e
			}
		}
		if err := st.CheckSecurityGroups(p.ID, r.Port, s.SecurityGroupIDs); err != nil {
			return err
		}
		seen := map[string]bool{}
		for _, v := range s.VolumeIDs {
			vol, e := st.Lookup(p.ID, KindVolume, v)
			if e != nil || vol.Phase != PhaseReady || seen[v] || st.References(v) {
				return Conflict("volume unavailable for attachment")
			}
			seen[v] = true
		}
	}
	return nil
}

func subnetFor(st *State) (string, error) {
	used := map[string]bool{}
	for _, r := range st.Resources {
		used[r.CIDR] = true
	}
	for i := 0; i < 4096; i++ {
		cidr := fmt.Sprintf("10.%d.%d.0/24", 96+i/256, i%256)
		if !used[cidr] {
			return cidr, nil
		}
	}
	return "", errors.New("managed subnet pool exhausted")
}

func ChangedVolumes(r Resource) []string {
	volumes := slices.Clone(r.Spec.VolumeIDs)
	if r.Operation == OperationAttach {
		return append(volumes, r.ChangeVolumeID)
	}
	return slices.DeleteFunc(volumes, func(v string) bool { return v == r.ChangeVolumeID })
}
