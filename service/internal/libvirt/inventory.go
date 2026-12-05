package libvirt

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"openkvm/internal/domain"
)

// Probe at most eight hosts at a time, outside database transactions.
func probeNodes(ctx context.Context, nodes []domain.Node, probe func(context.Context, domain.Node) (domain.NodeSample, error)) (domain.Inventory, error) {
	inventory := domain.Inventory{Nodes: make(map[string]domain.NodeSample, len(nodes))}
	queue := make(chan domain.Node, len(nodes))
	for _, n := range nodes {
		queue <- n
	}
	close(queue)
	var mu sync.Mutex
	var wg sync.WaitGroup
	var firstError error
	for range min(8, len(nodes)) {
		wg.Go(func() {
			for n := range queue {
				if ctx.Err() != nil {
					return
				}
				sample, err := probe(ctx, n)
				if err != nil {
					slog.WarnContext(ctx, "KVM node probe failed", "node_id", n.ID, "error", err)
				}
				mu.Lock()
				inventory.Nodes[n.ID] = sample
				if err != nil && firstError == nil {
					firstError = fmt.Errorf("node %s: %w", n.ID, err)
				}
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return inventory, err
	}
	return inventory, firstError
}

func (h *Driver) ProbeNodes(ctx context.Context, nodes []domain.Node) (domain.Inventory, error) {
	// Node views and automatic placement support partially available clusters.
	inventory, _ := probeNodes(ctx, nodes, h.Probe)
	return inventory, ctx.Err()
}

func (h *Driver) MigrationInventory(ctx context.Context, nodes map[string]domain.Node, target string, ovn bool) (domain.Inventory, error) {
	var candidates []domain.Node
	for _, n := range nodes {
		// A disabled compute node can still have an active OVN chassis.
		if ovn || n.ID == target {
			candidates = append(candidates, n)
		}
	}
	if _, ok := nodes[target]; !ok {
		return domain.Inventory{}, domain.ErrNotFound
	}
	return probeNodes(ctx, candidates, func(ctx context.Context, n domain.Node) (domain.NodeSample, error) {
		if n.ID == target {
			return h.Probe(ctx, n)
		}
		// Other nodes only need a system-id check. A libvirt failure or a
		// broken shared mount does not stop their OVS chassis from existing.
		d, err := h.endpoint(n)
		if err != nil {
			return domain.NodeSample{}, err
		}
		id, err := d.configuredChassis(ctx)
		return domain.NodeSample{OVNChassis: id}, err
	})
}

func (h *Driver) configuredChassis(ctx context.Context) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	out, err := h.hostCommand(ctx, "ovs-vsctl", "--timeout=4", "--if-exists", "get", "Open_vSwitch", ".", "external_ids:system-id")
	if err != nil {
		// A verified NAT-only node without OVS has no identity to collide.
		// An unreachable host or an unreadable OVS database is inconclusive.
		const missingOVS = "! command -v ovs-vsctl >/dev/null 2>&1"
		var absent error
		if h.uri == "" || h.uri == domain.LocalURI {
			_, absent = h.run(ctx, nil, "sh", "-c", missingOVS)
		} else {
			_, absent = h.hostCommand(ctx, missingOVS)
		}
		if absent == nil {
			return "", nil
		}
		return "", err
	}
	id := strings.Trim(strings.TrimSpace(out), "\"")
	if id != "" && !chassisName.MatchString(id) {
		return "", fmt.Errorf("invalid OVS system-id %q", id)
	}
	return id, nil
}
