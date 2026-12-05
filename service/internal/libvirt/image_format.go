package libvirt

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"

	"openkvm/internal/domain"
)

// Inspect only explicitly selected, standalone images. In particular a VMDK
// descriptor can refer to arbitrary host files, even during qemu-img info.
func (h *Driver) InspectImage(ctx context.Context, path, format string) (int64, error) {
	if domain.DiskFormat(format) == "raw" {
		return 0, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	if format == "iso" {
		var descriptor [2048]byte
		for sector := int64(16); sector < 64; sector++ {
			if _, err := f.ReadAt(descriptor[:], sector*2048); err != nil || string(descriptor[1:6]) != "CD001" || descriptor[6] != 1 {
				break
			}
			if descriptor[0] == 1 {
				return 0, nil
			}
			if descriptor[0] == 255 {
				break
			}
		}
		return 0, errors.New("missing ISO 9660 primary volume descriptor")
	}
	var head [104]byte
	if _, err := io.ReadFull(f, head[:]); err != nil {
		return 0, err
	}
	switch format {
	case "qcow2":
		version := binary.BigEndian.Uint32(head[4:])
		if string(head[:4]) != "QFI\xfb" || (version != 2 && version != 3) ||
			binary.BigEndian.Uint64(head[8:]) != 0 || binary.BigEndian.Uint32(head[16:]) != 0 ||
			binary.BigEndian.Uint32(head[32:]) != 0 || (version == 3 && binary.BigEndian.Uint64(head[72:])&4 != 0) {
			return 0, errors.New("expected a standalone, unencrypted QCOW2 without an external data file")
		}
	case "vmdk":
		// With nonzero capacity the KDMV sparse driver uses this file as the
		// extent. Zero capacity would instead enter its descriptor-file parser.
		sectors := binary.LittleEndian.Uint64(head[36:])
		if string(head[:4]) != "KDMV" || binary.LittleEndian.Uint64(head[12:]) == 0 ||
			binary.LittleEndian.Uint64(head[28:]) != 1 || sectors == 0 || sectors > 2048 {
			return 0, errors.New("expected a single-file sparse or stream-optimized VMDK")
		}
		descriptor := make([]byte, max(sectors, 20)*512)
		n, err := f.ReadAt(descriptor, 512)
		if (err != nil && err != io.EOF) || n < int(sectors*512) || bytes.Contains(descriptor, []byte("parentFileNameHint")) {
			return 0, errors.New("incomplete or dependent VMDK")
		}
	case "vhdx":
		if string(head[:8]) != "vhdxfile" {
			return 0, errors.New("invalid VHDX signature")
		}
	default:
		return 0, errors.New("unsupported image format")
	}
	out, err := h.run(ctx, nil, "qemu-img", "info", "-f", format, "--output=json", path)
	if err != nil {
		return 0, err
	}
	var info struct {
		Size    int64  `json:"virtual-size"`
		Backing string `json:"backing-filename"`
	}
	if json.Unmarshal([]byte(out), &info) != nil || info.Size < 1 || info.Size > 65536*domain.GiB || info.Backing != "" {
		return 0, errors.New("unsupported virtual size or backing file")
	}
	return info.Size, nil
}
