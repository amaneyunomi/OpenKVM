package libvirt

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"openkvm/internal/domain"
)

type Runner func(context.Context, io.Reader, string, ...string) (string, error)
type Driver struct {
	floatingPool *domain.FloatingPool
	uplinks      []GatewayUplink
	dir          string
	run          Runner
	lifecycle    func(context.Context, string, string, func(string))
	ovnMultiFD   bool
	udpRecovery  bool
	uri          string
	ovnDB        string
	sbDB         string
	cpuModel     string
}

func Exec(ctx context.Context, in io.Reader, name string, args ...string) (string, error) {
	timeout := 2 * time.Minute
	migration := name == "virsh" && len(args) > 2 && args[2] == "migrate"
	_, waitingForHandover := in.(udpHandoverInput)
	event := name == "virsh" && len(args) > 2 && args[2] == "event"
	if name == "qemu-img" || migration || event || waitingForHandover {
		timeout = 12 * time.Hour
	}
	if name == "virt-customize" {
		timeout = 10 * time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	if migration || event || waitingForHandover {
		bindMigrationProcess(cmd)
	}
	if event || waitingForHandover {
		cmd.WaitDelay = 2 * time.Second
	}
	cmd.Stdin = in
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, e := cmd.CombinedOutput()
	s := strings.TrimSpace(string(out))
	if e != nil {
		return "", fmt.Errorf("%s %s: %w: %.2048s", name, strings.Join(args, " "), e, s)
	}
	return s, nil
}

func hostName(id string) string              { return "openkvm-" + id }
func (h *Driver) disk(id string) string      { return filepath.Join(h.dir, id+".qcow2") }
func (h *Driver) ImagePath(id string) string { return filepath.Join(h.dir, id+".raw") }
func (h *Driver) seed(id string) string      { return filepath.Join(h.dir, id+".iso") }
func (h *Driver) virsh(ctx context.Context, args ...string) (string, error) {
	return h.virshInput(ctx, nil, args...)
}

func (h *Driver) virshInput(ctx context.Context, in io.Reader, args ...string) (string, error) {
	uri := h.uri
	if uri == "" {
		uri = domain.LocalURI
	}
	return h.run(ctx, in, "virsh", append([]string{"--connect", uri}, args...)...)
}

func (h *Driver) defined(ctx context.Context, kind, name string, all bool) (bool, error) {
	cmd := "list"
	if kind == domain.KindNetwork {
		cmd = "net-list"
	}
	args := []string{cmd, "--name"}
	if all {
		args = append(args, "--all")
	}
	out, e := h.virsh(ctx, args...)
	if e != nil {
		return false, e
	}
	for _, line := range strings.Fields(out) {
		if line == name {
			return true, nil
		}
	}
	return false, nil
}

func New(dir string, run Runner) *Driver {
	return &Driver{dir: dir, run: run}
}

func NewSystem(dir string, ovnMultiFD, udpRecovery bool) *Driver {
	return &Driver{dir: dir, run: Exec, lifecycle: streamLifecycle, ovnMultiFD: ovnMultiFD, udpRecovery: udpRecovery}
}

func (h *Driver) UDPRecoveryEnabled() bool { return h.udpRecovery }

func (h *Driver) WithOVN(database string) *Driver {
	configured := *h
	configured.ovnDB = database
	return &configured
}

func (h *Driver) WithCPUModel(model string) *Driver {
	configured := *h
	configured.cpuModel = model
	return &configured
}

func (h *Driver) OVNEnabled() bool { return h.ovnDB != "" }

func (h *Driver) WithFloatingPool(pool *domain.FloatingPool) *Driver {
	configured := *h
	configured.floatingPool = pool
	return &configured
}

func (h *Driver) FloatingPool() *domain.FloatingPool { return h.floatingPool }

func (h *Driver) PowerState(ctx context.Context, id string) (string, error) {
	return h.virsh(ctx, "domstate", hostName(id))
}

func (h *Driver) NodeInfo(ctx context.Context) (map[string]string, error) {
	raw, err := h.virsh(ctx, "nodeinfo")
	if err != nil {
		return nil, err
	}
	info := map[string]string{}
	for _, line := range strings.Split(raw, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if ok {
			info[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return info, nil
}

func (h *Driver) Create(ctx context.Context, r domain.Resource, fromSnapshot bool) error {
	if r.Kind == domain.KindNetwork && r.UsesOVN() {
		if _, err := h.chassis(ctx); err != nil {
			return err
		}
		if err := h.ensureSwitch(ctx, r); err != nil {
			return err
		}
	}
	if r.Kind == domain.KindVolume || r.Kind == domain.KindServer {
		if e := h.makeDisk(ctx, r, fromSnapshot); e != nil {
			return e
		}
		if r.Kind == domain.KindVolume {
			return nil
		}
	}
	seed := ""
	if r.Kind == domain.KindServer {
		if e := h.makeSeed(ctx, r); e != nil {
			return e
		}
		seed = h.seed(r.ID)
	}
	name := hostName(r.ID)
	prefix := ""
	if r.Kind == domain.KindNetwork {
		prefix = "net-"
	}
	exists, e := h.defined(ctx, r.Kind, name, true)
	if e != nil {
		return e
	}
	if !exists {
		buf, e := h.definition(r, seed)
		if e != nil {
			return e
		}
		_, e = h.virshInput(ctx, buf, prefix+"define", "/dev/stdin")
		if e != nil {
			return e
		}
	}
	if r.Kind == domain.KindNetwork {
		if _, e = h.virsh(ctx, "net-autostart", name); e != nil {
			return e
		}
	}
	active, e := h.defined(ctx, r.Kind, name, false)
	if e != nil || active {
		return e
	}
	_, e = h.virsh(ctx, prefix+"start", name)
	return e
}

func (h *Driver) Remove(ctx context.Context, r domain.Resource) error {
	if r.Kind == domain.KindImage {
		for _, p := range []string{h.ImagePath(r.ID) + ".part", h.ImagePath(r.ID) + ".tmp", h.ImagePath(r.ID)} {
			if e := unlink(p); e != nil {
				return e
			}
		}
		return nil
	}
	if r.Kind == domain.KindServer {
		if err := h.removeDomain(ctx, r.ID); err != nil {
			return err
		}
	}
	if r.Kind == domain.KindNetwork {
		name := hostName(r.ID)
		active, e := h.defined(ctx, r.Kind, name, false)
		if e != nil {
			return e
		}
		if active {
			if _, e = h.virsh(ctx, "net-destroy", name); e != nil {
				return e
			}
		}
		exists, e := h.defined(ctx, r.Kind, name, true)
		if e != nil {
			return e
		}
		if exists {
			if _, e = h.virsh(ctx, "net-undefine", name); e != nil {
				return e
			}
		}
	}
	if r.Kind == domain.KindServer || r.Kind == domain.KindVolume {
		if r.Port != nil {
			if _, err := h.nb(ctx, "--if-exists", "lsp-del", r.ID); err != nil {
				return err
			}
		}
		for _, path := range []string{h.disk(r.ID), h.disk(r.ID) + ".tmp", h.seed(r.ID), h.seed(r.ID) + ".tmp"} {
			if e := unlink(path); e != nil {
				return e
			}
		}
	}
	return nil
}

func (h *Driver) removeDomain(ctx context.Context, id string) error {
	state, err := h.inspectDomain(ctx, id)
	if err != nil || !state.Exists {
		return err
	}
	// Use the verified UUID for mutations so name reuse cannot redirect one.
	if state.Power != "shut off" {
		if _, err := h.virsh(ctx, "destroy", "--domain", id); err != nil {
			return err
		}
		state, err = h.inspectDomain(ctx, id)
		if err != nil || !state.Exists {
			return err
		}
	}
	if state.Power != "shut off" {
		return fmt.Errorf("domain still active after shutdown: %s", state.Power)
	}
	if _, err := h.virsh(ctx, "undefine", "--domain", id); err != nil {
		return err
	}
	// A guest could have become transient if it restarted before undefine.
	// Only release its port and disks after confirming absence on the host.
	state, err = h.inspectDomain(ctx, id)
	if err == nil && state.Exists {
		return fmt.Errorf("domain %s still exists after undefine", id)
	}
	return err
}

func (h *Driver) Power(ctx context.Context, r domain.Resource, action string) error {
	if action == "stop" {
		action = "destroy"
	}
	_, e := h.virsh(ctx, action, hostName(r.ID))
	return e
}
