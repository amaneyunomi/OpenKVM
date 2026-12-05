package libvirt

import (
	"context"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestInspectStandaloneImages(t *testing.T) {
	for _, tc := range []struct {
		name, format string
		header       func([]byte)
		valid        bool
	}{
		{"qcow2", "qcow2", func(b []byte) { copy(b, "QFI\xfb"); binary.BigEndian.PutUint32(b[4:], 3) }, true},
		{"qcow2-backing", "qcow2", func(b []byte) { copy(b, "QFI\xfb"); binary.BigEndian.PutUint32(b[4:], 3); b[15] = 1 }, false},
		{"qcow2-external-data", "qcow2", func(b []byte) { copy(b, "QFI\xfb"); binary.BigEndian.PutUint32(b[4:], 3); b[79] = 4 }, false},
		{"vhdx", "vhdx", func(b []byte) { copy(b, "vhdxfile") }, true},
		{"vmdk-descriptor", "vmdk", func(b []byte) { copy(b, "# Disk DescriptorFile") }, false},
		{"vmdk-parent", "vmdk", func(b []byte) { copy(b, "KDMV"); b[12] = 8; b[28] = 1; b[36] = 1; copy(b[512:], "parentFileNameHint") }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file := filepath.Join(t.TempDir(), "upload.part")
			buf := make([]byte, 1024)
			tc.header(buf)
			if err := os.WriteFile(file, buf, 0600); err != nil {
				t.Fatal(err)
			}
			called := false
			h := Driver{run: func(_ context.Context, _ io.Reader, cmd string, args ...string) (string, error) {
				called = true
				if cmd != "qemu-img" || len(args) != 5 || args[0] != "info" || args[1] != "-f" || args[2] != tc.format || args[4] != file {
					t.Fatalf("unexpected inspection %s %v", cmd, args)
				}
				return `{"virtual-size":2147483648}`, nil
			}}
			size, err := h.InspectImage(t.Context(), file, tc.format)
			if called != tc.valid || (err == nil) != tc.valid || tc.valid && size != 2<<30 {
				t.Fatalf("size=%d called=%t err=%v", size, called, err)
			}
		})
	}
}
