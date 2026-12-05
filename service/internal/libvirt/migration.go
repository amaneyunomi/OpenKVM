package libvirt

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"

	"openkvm/internal/domain"
)

type GuestState struct {
	Exists      bool
	Persistent  bool
	Power       string
	Busy        bool
	ManagedSave bool
}

// inspectDomain checks both keys. A renamed guest or a name collision must
// never be interpreted as an absent VM when removing a definition or a disk.
func (h *Driver) inspectDomain(ctx context.Context, id string) (GuestState, error) {
	var s GuestState
	found, e := h.defined(ctx, domain.KindServer, hostName(id), true)
	if e != nil {
		return s, e
	}
	if !found {
		ids, e := h.virsh(ctx, "list", "--all", "--uuid")
		if e != nil {
			return s, e
		}
		for _, other := range strings.Fields(ids) {
			if strings.EqualFold(id, other) {
				return s, errors.New("domain UUID exists under another name")
			}
		}
		return s, nil
	}
	out, e := h.virsh(ctx, "dominfo", "--domain", hostName(id))
	if e != nil {
		return s, e
	}
	fields := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if ok {
			fields[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	if !strings.EqualFold(fields["UUID"], id) || fields["Name"] != hostName(id) {
		return s, errors.New("domain identity mismatch")
	}
	if fields["State"] == "" || (fields["Persistent"] != "yes" && fields["Persistent"] != "no") {
		return s, errors.New("incomplete domain state")
	}
	return GuestState{Exists: true, Persistent: fields["Persistent"] == "yes", Power: fields["State"], ManagedSave: fields["Managed save"] == "yes"}, nil
}

func (h *Driver) Inspect(ctx context.Context, id string) (GuestState, error) {
	s, err := h.inspectDomain(ctx, id)
	if err != nil {
		return s, err
	}
	if s.Exists && s.Power != "shut off" {
		job, e := h.virsh(ctx, "domjobinfo", "--rawstats", "--domain", id)
		if e != nil {
			return s, e
		}
		line, _, _ := strings.Cut(job, "\n")
		kind, ok := strings.CutPrefix(strings.TrimSpace(line), "Job type:")
		if !ok || strings.TrimSpace(kind) == "" {
			return s, errors.New("unrecognized libvirt job status")
		}
		s.Busy = strings.TrimSpace(kind) != "0"
	}
	return s, nil
}

func (s GuestState) ReadyFor(mode string) bool {
	return s.Exists && s.Persistent && !s.Busy && !s.ManagedSave &&
		((mode == domain.MigrationCold && s.Power == "shut off") || (mode == domain.MigrationLive && s.Power == "running"))
}

// Use managed direct migration: the destination URI is resolved by virsh on
// the controller, including qemu:///system for a migration back to local.
// Keep the source definition until the controller has verified the handover.
func (h *Driver) Transfer(ctx context.Context, target *Driver, vm domain.Resource) error {
	args := []string{"migrate", "--persistent", "--change-protection"}
	var in io.Reader
	switch vm.Migration.Mode {
	case domain.MigrationCold:
		args = append(args, "--offline")
	case domain.MigrationLive:
		args = append(args, "--live", "--abort-on-error")
		if vm.Migration.UDPGuard {
			raw, err := h.virsh(ctx, "dumpxml", "--migratable", "--security-info", "--domain", vm.ID)
			if err != nil {
				// The command's combined output can include private domain XML.
				return errors.New("unable to read live migratable domain XML")
			}
			updated, err := incomingXML(raw, vm)
			if err != nil {
				return err
			}
			in = strings.NewReader(updated)
			args = append(args, "--xml", "/dev/stdin")
			if h.ovnMultiFD {
				args = append(args, "--parallel", "--parallel-connections", "2")
			}
			if vm.Migration.UDPRecovery {
				args = append(args, "--available-switchover-bandwidth", "8")
			}
			stop := h.watchUDPHandover(ctx, target, vm)
			defer stop()
		}
	default:
		return errors.New("unknown migration mode")
	}
	uri := target.uri
	if uri == "" {
		uri = domain.LocalURI
	}
	_, err := h.virshInput(ctx, in, append(args, "--domain", vm.ID, "--desturi", uri)...)
	return err
}

// DropDefinition never stops a VM or removes any backing files.
func (h *Driver) DropDefinition(ctx context.Context, id string) error {
	state, err := h.Inspect(ctx, id)
	if err != nil {
		return err
	}
	if !state.Exists {
		return nil
	}
	if !state.ReadyFor(domain.MigrationCold) {
		return fmt.Errorf("refusing to undefine domain in state %q", state.Power)
	}
	_, err = h.virsh(ctx, "undefine", "--domain", id)
	return err
}
