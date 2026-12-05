package worker

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"openkvm/internal/domain"
	"openkvm/internal/libvirt"
)

// A transfer is issued only after queued -> transferring is durable. Recovery
// in later stages inspects both daemons and never submits the transfer again.
func (w *Worker) processMigration(ctx context.Context, id string) error {
	var vm, network domain.Resource
	var source, target domain.Node
	var nodes map[string]domain.Node
	if err := w.store.View(func(st *domain.State) error {
		vm = st.Resources[id]
		if vm.Migrating() {
			nodes = st.Nodes
			source = st.Nodes[vm.Migration.SourceNodeID]
			target = st.Nodes[vm.Migration.TargetNodeID]
			network = st.Resources[vm.Spec.NetworkID]
		}
		return nil
	}); err != nil {
		return err
	}
	if !vm.Migrating() || vm.Phase != domain.PhasePending {
		return nil
	}
	m := vm.Migration
	src, err := w.host.Bind(ctx, source)
	if err != nil {
		return w.migrationProblem(ctx, vm, "source node unavailable", err)
	}
	dst, err := w.host.Bind(ctx, target)
	if err != nil {
		return w.migrationProblem(ctx, vm, "destination node unavailable", err)
	}
	if m.Stage == domain.MigrationQueued {
		guardUDP := vm.UsesOVN() && m.Mode == domain.MigrationLive
		recovery := guardUDP && dst.UDPRecoveryEnabled()
		inventory, err := w.host.MigrationInventory(ctx, nodes, target.ID, vm.UsesOVN())
		if err != nil {
			return w.migrationProblem(ctx, vm, "destination probe failed", err)
		}
		s, err := src.Inspect(ctx, id)
		if err != nil {
			return w.migrationProblem(ctx, vm, "source inspection failed", err)
		}
		t, err := dst.Inspect(ctx, id)
		if err != nil {
			return w.migrationProblem(ctx, vm, "destination inspection failed", err)
		}
		if !s.ReadyFor(m.Mode) || t.Exists {
			return w.finishMigration(ctx, vm, false, "source state changed or destination domain already exists")
		}
		if vm.Port != nil {
			if err := src.CheckPortBinding(ctx, vm, vm.Port.Chassis, s.Power == "running"); err != nil {
				return w.migrationProblem(ctx, vm, "source logical port is unavailable", err)
			}
		}
		// Network replicas are shared project resources. Record the replica
		// before creating it so network deletion can always find it.
		err = w.store.Update(func(st *domain.State) error {
			if e := st.CheckMigrationTarget(vm, target.ID, inventory); e != nil {
				return e
			}
			st.TrackNetworkHost(network.ID, target.ID)
			return nil
		})
		if err != nil {
			return w.migrationProblem(ctx, vm, "destination no longer eligible", err)
		}
		w.hostMu.Lock()
		err = dst.Create(ctx, network, false)
		w.hostMu.Unlock()
		if err != nil {
			return w.migrationProblem(ctx, vm, "destination network preparation failed", err)
		}
		// Preparing the destination network may have taken time. Check for
		// newly duplicated or changed chassis before touching the guest port.
		if vm.UsesOVN() {
			inventory, err = w.host.MigrationInventory(ctx, nodes, target.ID, true)
			if err != nil {
				return w.migrationProblem(ctx, vm, "unable to verify OVN destination", err)
			}
			if guardUDP {
				if err := dst.CheckIncomingPort(ctx, id); err != nil {
					return w.migrationProblem(ctx, vm, "cannot confirm destination logical port is unused", err)
				}
				if err := dst.PrepareUDPGuard(ctx, vm, true); err != nil {
					return w.migrationProblem(ctx, vm, "destination UDP handover preflight failed", err)
				}
				if recovery {
					if err := dst.UDPRecoveryCommand(ctx, vm, "check"); err != nil {
						return w.migrationProblem(ctx, vm, "destination UDP recovery preflight failed", err)
					}
				}
			}
		}
		err = w.updateMigration(vm, func(st *domain.State, r *domain.Resource) error {
			if err := st.CheckMigrationTarget(*r, target.ID, inventory); err != nil {
				return err
			}
			r.Migration.Stage = domain.MigrationTransferring
			r.Migration.UDPGuard = guardUDP
			r.Migration.UDPRecovery = recovery
			return nil
		})
		if err != nil {
			return w.migrationProblem(ctx, vm, "unable to dispatch migration", err)
		}
		m.Stage = domain.MigrationTransferring
		m.UDPGuard = guardUDP
		m.UDPRecovery = recovery
		if m.UDPGuard {
			err = dst.PrepareUDPGuard(ctx, vm, false)
		}
		if err == nil && recovery {
			err = dst.UDPRecoveryCommand(ctx, vm, "prepare")
		}
		if err == nil {
			err = w.host.MovePort(ctx, vm, m.TargetChassis, true)
		}
		if err == nil {
			err = src.Transfer(ctx, dst, vm)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err == nil {
			if err = w.markCommitting(vm); err != nil {
				return err
			}
		} else {
			slog.WarnContext(ctx, "migration command returned an error", "migration_id", m.ID, "error", err)
		}
	}
	if m.Stage != domain.MigrationTransferring && m.Stage != domain.MigrationCommitting {
		return errors.New("unrecognized migration stage")
	}
	return w.verifyMigration(ctx, vm, src, dst)
}

func (w *Worker) markCommitting(vm domain.Resource) error {
	if err := w.updateMigration(vm, func(_ *domain.State, r *domain.Resource) error {
		r.Migration.Stage = domain.MigrationCommitting
		r.Migration.Message = ""
		return nil
	}); err != nil {
		return err
	}
	vm.Migration.Stage = domain.MigrationCommitting
	return nil
}

func (w *Worker) updateMigration(vm domain.Resource, fn func(*domain.State, *domain.Resource) error) error {
	return w.store.Update(func(st *domain.State) error {
		current := st.Resources[vm.ID]
		if !current.Migrating() || current.Migration.ID != vm.Migration.ID || current.Migration.Stage != vm.Migration.Stage {
			return errors.New("migration changed during reconciliation")
		}
		if err := fn(st, &current); err != nil {
			return err
		}
		st.Resources[vm.ID] = current
		return nil
	})
}

func (w *Worker) finishTransfer(ctx context.Context, vm domain.Resource, src, dst *libvirt.Driver, state libvirt.GuestState, success bool, message string) error {
	if success && vm.Migration.Stage != domain.MigrationCommitting {
		if err := w.markCommitting(vm); err != nil {
			return err
		}
	}
	if vm.Port != nil {
		chassis := vm.Port.Chassis
		owner := src
		if success {
			chassis = vm.Migration.TargetChassis
			owner = dst
		}
		// Keep both compute reservations and retry if the network handover
		// cannot be committed or the running interface is still being installed.
		if err := w.host.MovePort(ctx, vm, chassis, false); err != nil {
			return w.migrationProblem(ctx, vm, "awaiting logical port binding", err)
		}
		if err := owner.CheckPortBinding(ctx, vm, chassis, state.Power == "running"); err != nil {
			return w.migrationProblem(ctx, vm, "awaiting chassis port verification", err)
		}
	}
	if vm.Migration.UDPGuard {
		if vm.Migration.UDPRecovery {
			if err := dst.UDPRecoveryCommand(ctx, vm, "clean"); err != nil {
				return w.migrationProblem(ctx, vm, "awaiting destination UDP pacing cleanup", err)
			}
		}
		if err := dst.RemoveUDPGuard(ctx, vm.Migration.ID); err != nil {
			return w.migrationProblem(ctx, vm, "awaiting destination UDP handover cleanup", err)
		}
	}
	return w.finishMigration(ctx, vm, success, message)
}

func (w *Worker) finishMigration(ctx context.Context, vm domain.Resource, success bool, message string) error {
	return w.updateMigration(vm, func(_ *domain.State, r *domain.Resource) error {
		m := r.Migration
		now := time.Now().UTC()
		m.FinishedAt = &now
		m.UDPGuard = false
		m.UDPRecovery = false
		m.Message = message
		if success {
			r.NodeID = m.TargetNodeID
			if r.Port != nil {
				r.Port.Chassis = m.TargetChassis
			}
			m.Stage = domain.MigrationSucceeded
		} else {
			r.NodeID = m.SourceNodeID
			m.Stage = domain.MigrationRolledBack
		}
		r.Phase = domain.PhaseReady
		r.Operation = ""
		r.Error = ""
		return nil
	})
}

func (w *Worker) migrationProblem(ctx context.Context, vm domain.Resource, message string, cause error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	slog.WarnContext(ctx, "migration requires reconciliation", "migration_id", vm.Migration.ID, "stage", vm.Migration.Stage, "reason", message, "error", cause)
	if vm.Migration.Stage == domain.MigrationQueued {
		return w.finishMigration(ctx, vm, false, message)
	}
	if vm.Migration.Message == message {
		return nil
	}
	return w.updateMigration(vm, func(_ *domain.State, r *domain.Resource) error { r.Migration.Message = message; return nil })
}

func (w *Worker) verifyMigration(ctx context.Context, vm domain.Resource, src, dst *libvirt.Driver) error {
	m := vm.Migration
	// One pass may drop the inactive definition. Read both ends again before
	// committing ownership or releasing either node's reservation.
	for range 2 {
		s, err := src.Inspect(ctx, vm.ID)
		if err != nil {
			return w.migrationProblem(ctx, vm, "awaiting source verification", err)
		}
		t, err := dst.Inspect(ctx, vm.ID)
		if err != nil {
			return w.migrationProblem(ctx, vm, "awaiting destination verification", err)
		}
		if s.Busy || t.Busy {
			return w.migrationProblem(ctx, vm, "libvirt job still active", nil)
		}
		sourceReady := s.ReadyFor(m.Mode)
		targetReady := t.ReadyFor(m.Mode)
		ack := m.Stage == domain.MigrationCommitting
		// A guest can shut itself down immediately after an acknowledged live
		// migration. Its persistent destination definition is still authoritative.
		if ack && m.Mode == domain.MigrationLive && t.ReadyFor(domain.MigrationCold) && (!s.Exists || s.ReadyFor(domain.MigrationCold)) {
			targetReady = true
		}
		switch {
		case !s.Exists && targetReady:
			return w.finishTransfer(ctx, vm, src, dst, t, true, "")
		case sourceReady && !t.Exists:
			return w.finishTransfer(ctx, vm, src, dst, s, false, "transfer did not complete; source verified")
		case targetReady && s.ReadyFor(domain.MigrationCold) && (ack || m.Mode == domain.MigrationLive):
			if !ack {
				if err = w.markCommitting(vm); err != nil {
					return err
				}
			}
			err = src.DropDefinition(ctx, vm.ID)
		case sourceReady && t.ReadyFor(domain.MigrationCold) && (!ack || m.Mode == domain.MigrationLive):
			err = dst.DropDefinition(ctx, vm.ID)
		default:
			return w.migrationProblem(ctx, vm, "ownership uncertain; both reservations retained", fmt.Errorf("source %q, destination %q", s.Power, t.Power))
		}
		if err != nil {
			return w.migrationProblem(ctx, vm, "awaiting inactive definition cleanup", err)
		}
	}
	return w.migrationProblem(ctx, vm, "awaiting confirmation of definition cleanup", nil)
}
