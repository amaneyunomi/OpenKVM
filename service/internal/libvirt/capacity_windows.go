package libvirt

import (
	"golang.org/x/sys/windows"
	"os"
)

// Windows builds run the control-plane tests; the KVM service runs on Linux.
func allocatedBytes(_ os.FileInfo) int64 { return 0 }
func freeBytes(path string) (int64, error) {
	p, e := windows.UTF16PtrFromString(path)
	if e != nil {
		return 0, e
	}
	var n uint64
	e = windows.GetDiskFreeSpaceEx(p, &n, nil, nil)
	return int64(n), e
}
