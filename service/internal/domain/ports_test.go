package domain

import "testing"

func TestOVNAddressLifecycle(t *testing.T) {
	st := NewState()
	n := Resource{ID: NewID(), CIDR: "10.96.8.0/24"}
	seen := map[string]bool{}
	var first NetworkPort
	for i := 10; i <= 254; i++ {
		p, err := st.allocatePort(n)
		if err != nil {
			t.Fatal(err)
		}
		if seen[p.MAC] {
			t.Fatal("duplicate MAC", p)
		}
		seen[p.MAC] = true
		if i == 10 {
			first = *p
		}
		// Failed creates and pending deletes retain the reservation.
		st.Resources[p.IPv4] = Resource{Kind: KindServer, Phase: PhaseError, Spec: Spec{NetworkID: n.ID}, Port: p}
	}
	if _, err := st.allocatePort(n); err == nil {
		t.Fatal("exhausted pool accepted another port")
	}
	delete(st.Resources, first.IPv4)
	p, err := st.allocatePort(n)
	if err != nil || *p != first {
		t.Fatal("released address was not reused", p, err)
	}
}

func TestOVNPlacementRequiresUniqueChassis(t *testing.T) {
	st := NewState()
	inv := Inventory{Nodes: map[string]NodeSample{}}
	for _, name := range []string{"a", "b", "c"} {
		st.Nodes[name] = Node{ID: name, HostUUID: name, Enabled: true}
		chassis := "duplicate"
		if name == "c" {
			chassis = ""
		}
		inv.Nodes[name] = NodeSample{HostUUID: name, OVNChassis: chassis, Total: ComputeCapacity{VCPUs: 8, MemoryMiB: 4096}, FreeMemoryMiB: 4096}
	}
	network := Resource{ID: NewID(), Kind: KindNetwork, Spec: Spec{NetworkMode: NetworkOVN}}
	if err := st.Place(&network, inv); err == nil {
		t.Fatal("placed on ambiguous or disconnected chassis")
	}
	s := inv.Nodes["b"]
	s.OVNChassis = "unique"
	inv.Nodes["b"] = s
	if err := st.Place(&network, inv); err != nil {
		t.Fatal(err)
	}
}
