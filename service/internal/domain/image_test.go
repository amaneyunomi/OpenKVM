package domain

import "testing"

func TestImageSizingAndFormatOwnership(t *testing.T) {
	p := NewProject("media")
	img := Resource{ID: NewID(), ProjectID: p.ID, Kind: KindImage, Phase: PhaseReady, Spec: Spec{ImageFormat: "qcow2", SizeBytes: 1024, VirtualSizeBytes: 2 * GiB}}
	net := Resource{ID: NewID(), ProjectID: p.ID, Kind: KindNetwork, Phase: PhaseReady}
	st := State{Resources: map[string]Resource{img.ID: img, net.ID: net}}
	vm := Resource{Name: "guest", Kind: KindServer, Spec: Spec{VCPUs: 1, MemoryMiB: 512, DiskGiB: 1, ImageID: img.ID, NetworkID: net.ID}}
	small := vm
	if err := st.Prepare(p, &small); err == nil {
		t.Fatal("truncated system disk accepted")
	}
	vm.Spec.DiskGiB = 2
	forged := vm
	forged.Spec.ImageFormat = "iso"
	if err := st.Prepare(p, &forged); err == nil {
		t.Fatal("accepted client override")
	}
	if err := st.Prepare(p, &vm); err != nil || vm.Spec.ImageFormat != "qcow2" {
		t.Fatal(vm, err)
	}
	if st.Usage(p.ID).DiskGiB != 1 {
		t.Fatal("uploaded image reservation")
	}
	img.SourceServerID = NewID()
	st.Resources[img.ID] = img
	if st.Usage(p.ID).DiskGiB != 2 || st.SharedAvailableBytes(DiskSample{FreeBytes: 4 * GiB}) != 2*GiB {
		t.Fatal("snapshot reservation")
	}
}
