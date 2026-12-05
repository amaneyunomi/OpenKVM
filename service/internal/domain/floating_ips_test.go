package domain

import "testing"

func TestPublicPoolConfiguration(t *testing.T) {
	if p, err := ParseFloatingPool("", "", "", ""); p != nil || err != nil {
		t.Fatal(p, err)
	}
	ha, err := ParseFloatingPool("198.51.100.0/24", "198.51.100.1/24", "public", " node-c, node-a ,node-b ")
	if err != nil || ha.Chassis != "node-c,node-a,node-b" {
		t.Fatal(ha, err)
	}
	for _, value := range []string{"", "node-a,", ",node-b", "node-a, node-a", "node-a,bad id", "node-a,,node-b"} {
		if _, err := ParseFloatingPool("198.51.100.0/24", "198.51.100.1/24", "public", value); err == nil {
			t.Fatal("accepted invalid candidate list", value)
		}
	}
	for _, v := range [][4]string{
		{"198.51.100.0/24", "", "public", "node-a"},
		{"198.51.100.3/28", "198.51.100.1/24", "public", "node-a"},
		{"198.51.100.0/24", "192.0.2.1/24", "public", "node-a"},
		{"198.51.100.0/24", "198.51.100.255/24", "public", "node-a"},
		{"10.96.3.0/24", "10.96.3.1/24", "public", "node-a"},
		{"198.51.100.0/24", "198.51.100.1/24", "bad physnet", "node-a"},
	} {
		if _, err := ParseFloatingPool(v[0], v[1], v[2], v[3]); err == nil {
			t.Fatal("invalid config", v)
		}
	}
}

func TestPublicAllocationReservesInfrastructure(t *testing.T) {
	st := NewState()
	project := NewProject("tenant")
	st.Projects[project.ID] = project
	p, err := ParseFloatingPool("198.51.100.0/29", "198.51.100.1/29", "public", "node-a")
	if err != nil {
		t.Fatal(err)
	}
	st.Resources["n"] = Resource{Kind: KindNetwork, UplinkIPv4: "198.51.100.2"}
	st.FloatingPool = p
	for _, want := range []string{"198.51.100.3", "198.51.100.4", "198.51.100.5"} {
		r, err := st.AllocateFloatingIP(project.ID, "", *p)
		if err != nil || r.FloatingIP.Address != want {
			t.Fatal(r, err)
		}
	}
	if _, err := st.AllocateFloatingIP(project.ID, "", *p); err == nil {
		t.Fatal("floating IP allocation consumed the router uplink reserve")
	}
	if got, err := st.nextPublicIPv4(*p, 0); err != nil || got != "198.51.100.6" {
		t.Fatal("missing router uplink capacity", got, err)
	}
	changed := *p
	changed.Physnet = "other"
	if _, err := st.AllocateFloatingIP(project.ID, "", changed); err == nil {
		t.Fatal("changed external provider while leases exist")
	}
}
