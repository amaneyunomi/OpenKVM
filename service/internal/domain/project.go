package domain

import (
	"crypto/rand"
	"encoding/hex"
)

func NewID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	s := hex.EncodeToString(b[:])
	return s[:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:]
}

const GiB = 1 << 30
const DefaultFloatingIPQuota = 16

// A snapshot reserves the source disk capacity throughout conversion and after
// publication. Uploaded images reserve the length of the submitted file.
func (r Resource) imageReservation() int64 {
	if r.SourceServerID != "" && r.Spec.VirtualSizeBytes > 0 {
		return r.Spec.VirtualSizeBytes
	}
	return r.Spec.SizeBytes
}

func (st *State) Usage(p string) (u Quota) {
	for _, r := range st.Resources {
		if r.ProjectID != p {
			continue
		}
		switch r.Kind {
		case KindServer:
			u.Servers++
			u.VCPUs += r.Spec.VCPUs
			u.MemoryMiB += r.Spec.MemoryMiB
			u.DiskGiB += r.Spec.DiskGiB
		case KindNetwork:
			u.Networks++
		case KindFloatingIP:
			u.FloatingIPs++
		case KindVolume:
			u.Volumes++
			u.DiskGiB += r.Spec.DiskGiB
		case KindImage:
			u.Images++
			u.DiskGiB += int((r.imageReservation() + GiB - 1) / GiB)
		}
	}
	return
}

func (q Quota) Fits(limit Quota) bool {
	return q.Servers <= limit.Servers &&
		q.VCPUs <= limit.VCPUs &&
		q.MemoryMiB <= limit.MemoryMiB &&
		q.DiskGiB <= limit.DiskGiB &&
		q.Networks <= limit.Networks &&
		q.Images <= limit.Images &&
		q.Volumes <= limit.Volumes &&
		q.FloatingIPs <= limit.FloatingIPs
}

func ValidName(s string) bool {
	if len(s) < 1 || len(s) > 100 {
		return false
	}
	for _, r := range s {
		if r < 32 || r == 127 {
			return false
		}
	}
	return true
}

func (st *State) ProjectFor(user User, pid string) (Project, error) {
	p, ok := st.Projects[pid]
	if !ok || (!user.Admin && !p.Members[user.ID]) {
		return Project{}, ErrNotFound
	}
	return p, nil
}

func NewProject(name string) Project {
	return Project{
		ID:      NewID(),
		Name:    name,
		Members: make(map[string]bool),
		Quota: Quota{
			Servers: 20, VCPUs: 64, MemoryMiB: 131072,
			DiskGiB: 1024, Networks: 16, Images: 32, Volumes: 64, FloatingIPs: DefaultFloatingIPQuota,
		},
	}
}
