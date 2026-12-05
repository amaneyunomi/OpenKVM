package libvirt

import (
	"os/exec"
	"syscall"
)

// Do not leave an orphaned virsh that could initiate a transfer after the
// restarted controller has already inspected the two hosts.
func bindMigrationProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
}
