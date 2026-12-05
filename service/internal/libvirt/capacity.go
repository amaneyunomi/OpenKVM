package libvirt

import (
	"errors"
	"os"

	"openkvm/internal/domain"
)

func (h *Driver) SharedDisk(resources map[string]domain.Resource) (domain.DiskSample, error) {
	s := domain.DiskSample{Allocated: make(map[string]int64)}
	for id, r := range resources {
		var path string
		switch r.Kind {
		case domain.KindImage:
			path = h.ImagePath(id)
		case domain.KindServer, domain.KindVolume:
			path = h.disk(id)
		default:
			continue
		}
		info, e := os.Stat(path)
		if errors.Is(e, os.ErrNotExist) {
			continue
		}
		if e != nil {
			return s, e
		}
		s.Allocated[id] = allocatedBytes(info)
	}
	free, e := freeBytes(h.dir)
	s.FreeBytes = free
	return s, e
}
