package libvirt

import (
	"os"
	"syscall"
)

func allocatedBytes(info os.FileInfo) int64 { return info.Sys().(*syscall.Stat_t).Blocks * 512 }

func freeBytes(path string) (int64, error) {
	var stat syscall.Statfs_t
	if e := syscall.Statfs(path, &stat); e != nil {
		return 0, e
	}
	return int64(stat.Bavail) * int64(stat.Bsize), nil
}
