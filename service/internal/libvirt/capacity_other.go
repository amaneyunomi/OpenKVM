//go:build !linux && !windows

package libvirt

import (
	"errors"
	"os"
)

func allocatedBytes(_ os.FileInfo) int64 { return 0 }
func freeBytes(string) (int64, error)    { return 0, errors.New("disk inventory requires Linux") }
