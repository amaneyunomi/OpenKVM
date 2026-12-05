package libvirt

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"openkvm/internal/domain"
)

// All host-generated files are published by rename after successful creation.
func atomicFile(path string, create func(string) error) error {
	if _, e := os.Stat(path); e == nil {
		return nil
	} else if !errors.Is(e, os.ErrNotExist) {
		return e
	}
	tmp := path + ".tmp"
	if e := unlink(tmp); e != nil {
		return e
	}
	defer os.Remove(tmp)
	if e := create(tmp); e != nil {
		return e
	}
	return os.Rename(tmp, path)
}

func unlink(path string) error {
	e := os.Remove(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil
	}
	return e
}

func (h *Driver) makeDisk(ctx context.Context, r domain.Resource, fromSnapshot bool) error {
	return atomicFile(h.disk(r.ID), func(tmp string) error {
		args := []string{"create", "-f", "qcow2"}
		format := domain.DiskFormat(r.Spec.ImageFormat)
		if r.Kind == domain.KindServer && format == "raw" {
			args = append(args, "-F", "raw", "-b", h.ImagePath(r.Spec.ImageID))
		}
		size := strconv.Itoa(r.Spec.DiskGiB) + "G"
		if r.Kind == domain.KindServer && format != "iso" && format != "raw" {
			if !domain.ValidDiskFormat(format) {
				return errors.New("unsupported disk format")
			}
			if _, err := h.run(ctx, nil, "qemu-img", "convert", "-f", format, "-O", "qcow2", h.ImagePath(r.Spec.ImageID), tmp); err != nil {
				return err
			}
			args = []string{"resize", "-f", "qcow2"}
		}
		_, e := h.run(ctx, nil, "qemu-img", append(args, tmp, size)...)
		if e != nil || !fromSnapshot {
			return e
		}
		// Remove inherited login grants in the unpublished overlay, before the
		// first boot. NoCloud can then install the requested key normally.
		_, e = h.run(ctx, nil, "virt-customize", "--no-network", "--format", "qcow2", "-a", tmp,
			"--delete", "/root/.ssh/authorized_keys", "--delete", "/root/.ssh/authorized_keys2",
			"--delete", "/home/*/.ssh/authorized_keys", "--delete", "/home/*/.ssh/authorized_keys2")
		return e
	})
}

func (h *Driver) makeSeed(ctx context.Context, r domain.Resource) error {
	return atomicFile(h.seed(r.ID), func(tmp string) error {
		dir, e := os.MkdirTemp(h.dir, "seed-"+r.ID+"-")
		if e != nil {
			return e
		}
		defer os.RemoveAll(dir)
		// CirrOS parses NoCloud metadata as JSON. Cloud-init also accepts JSON.
		meta := struct {
			ID       string            `json:"instance-id"`
			Hostname string            `json:"local-hostname"`
			Keys     map[string]string `json:"public-keys,omitempty"`
		}{ID: r.ID, Hostname: "vm-" + r.ID[:8]}
		userData := "#cloud-config\n"
		if r.Spec.SSHPublicKey != "" {
			fields := strings.Fields(r.Spec.SSHPublicKey)
			if len(fields) < 2 {
				return errors.New("invalid SSH public key")
			}
			key := strings.Join(fields[:2], " ")
			meta.Keys = map[string]string{"openkvm": key}
			userData += "ssh_authorized_keys:\n  - " + key + "\n"
		}
		data, e := json.Marshal(meta)
		if e != nil {
			return e
		}
		if e = os.WriteFile(filepath.Join(dir, "meta-data"), data, 0600); e != nil {
			return e
		}
		if e = os.WriteFile(filepath.Join(dir, "user-data"), []byte(userData), 0600); e != nil {
			return e
		}
		_, e = h.run(ctx, nil, "genisoimage", "-quiet", "-output", tmp, "-volid", "cidata", "-joliet", "-rock", filepath.Join(dir, "meta-data"), filepath.Join(dir, "user-data"))
		return e
	})
}

func (h *Driver) shutOff(ctx context.Context, rid string) error {
	state, e := h.PowerState(ctx, rid)
	if e != nil {
		return e
	}
	if state != "shut off" {
		return errors.New("server must be shut off")
	}
	return nil
}

func (h *Driver) Capture(ctx context.Context, img domain.Resource) (string, error) {
	if e := h.shutOff(ctx, img.SourceServerID); e != nil {
		return "", e
	}
	path := h.ImagePath(img.ID)
	if e := atomicFile(path, func(tmp string) error {
		_, e := h.run(ctx, nil, "qemu-img", "convert", "-f", "qcow2", "-O", domain.DiskFormat(img.Spec.ImageFormat), h.disk(img.SourceServerID), tmp)
		return e
	}); e != nil {
		return "", e
	}
	f, e := os.Open(path)
	if e != nil {
		return "", e
	}
	defer f.Close()
	hash := sha256.New()
	n, e := io.Copy(hash, f)
	if e != nil {
		return "", e
	}
	if domain.DiskFormat(img.Spec.ImageFormat) == "raw" && n != img.Spec.SizeBytes {
		return "", errors.New("snapshot virtual size mismatch")
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (h *Driver) Reconfigure(ctx context.Context, r domain.Resource) error {
	if e := h.shutOff(ctx, r.ID); e != nil {
		return e
	}
	r.Spec.VolumeIDs = domain.ChangedVolumes(r)
	seed := h.seed(r.ID)
	if _, err := os.Stat(seed); err != nil {
		if !errors.Is(err, os.ErrNotExist) || r.Spec.SSHPublicKey != "" {
			return err
		}
		// Servers created before keyless NoCloud support have no seed.
		seed = ""
	}
	definition, e := h.definition(r, seed)
	if e != nil {
		return e
	}
	_, e = h.virshInput(ctx, definition, "define", "/dev/stdin")
	return e
}

func (h *Driver) DiscardUpload(id string) error {
	path := h.ImagePath(id)
	if err := unlink(path + ".part"); err != nil {
		return err
	}
	return unlink(path)
}
