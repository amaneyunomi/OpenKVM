package libvirt

import (
	"context"
	"encoding/xml"
	"errors"
	"slices"
	"strings"
)

// RemoveNetworkReplica removes only this host's libvirt definition. The
// project switch, router, DHCP settings and ports remain in OVN.
func (h *Driver) RemoveNetworkReplica(ctx context.Context, id string) error {
	listed := func(flags ...string) (bool, error) {
		out, err := h.virsh(ctx, append([]string{"net-list", "--uuid"}, flags...)...)
		return slices.Contains(strings.Fields(out), id), err
	}
	found, err := listed("--all")
	if err != nil || !found {
		return err
	}
	raw, err := h.virsh(ctx, "net-dumpxml", id)
	if err != nil {
		return err
	}
	var network struct {
		UUID        string `xml:"uuid"`
		Name        string `xml:"name"`
		Connections int    `xml:"connections,attr"`
	}
	if err := xml.Unmarshal([]byte(raw), &network); err != nil {
		return err
	}
	if network.UUID != id || network.Name != hostName(id) || network.Connections != 0 {
		return errors.New("network replica identity mismatch or attached guest interfaces")
	}
	active, err := listed()
	if err != nil {
		return err
	}
	if active {
		if _, err := h.virsh(ctx, "net-destroy", id); err != nil {
			return err
		}
	}
	// Transient networks disappear when stopped. A previous attempt may also
	// have stopped a persistent replica without removing its definition.
	persistent, err := listed("--all", "--persistent")
	if err != nil || !persistent {
		return err
	}
	_, err = h.virsh(ctx, "net-undefine", id)
	return err
}
