//go:build !linux

package libvirt

import "os/exec"

// The KVM daemon runs only on Linux.
func bindMigrationProcess(*exec.Cmd) {}
