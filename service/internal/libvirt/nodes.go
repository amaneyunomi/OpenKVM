package libvirt

import (
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"openkvm/internal/domain"
)

var dnsName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]*$`)
var sshUser = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$`)
var uuid = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func RemoteURI(raw string) (string, error) {
	u, e := url.Parse(raw)
	if e != nil || u.Scheme != "qemu+ssh" || u.Path != "/system" || u.RawPath != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" ||
		(!dnsName.MatchString(u.Hostname()) && net.ParseIP(u.Hostname()) == nil) {
		return "", errors.New("expected qemu+ssh://[user@]host[:port]/system")
	}
	if u.User != nil {
		if _, hasPassword := u.User.Password(); hasPassword || !sshUser.MatchString(u.User.Username()) {
			return "", errors.New("invalid SSH user or embedded password")
		}
	}
	if p := u.Port(); p != "" {
		v, e := strconv.Atoi(p)
		if e != nil || v < 1 || v > 65535 {
			return "", errors.New("invalid SSH port")
		}
	}
	return u.String(), nil
}

func (h *Driver) endpoint(n domain.Node) (*Driver, error) {
	if n.ID == domain.LocalNode && n.URI == domain.LocalURI {
		return h, nil
	}
	uri, err := RemoteURI(n.URI)
	if err != nil {
		return nil, err
	}
	endpoint := *h
	endpoint.uri = uri + "?no_tty=1"
	return &endpoint, nil
}

func (h *Driver) Identity(ctx context.Context) (string, error) {
	raw, e := h.virsh(ctx, "capabilities")
	if e != nil {
		return "", e
	}
	var caps struct {
		UUID   string `xml:"host>uuid"`
		Guests []struct {
			Arch struct {
				Name    string `xml:"name,attr"`
				Domains []struct {
					Type string `xml:"type,attr"`
				} `xml:"domain"`
			} `xml:"arch"`
		} `xml:"guest"`
	}
	if e = xml.Unmarshal([]byte(raw), &caps); e != nil {
		return "", e
	}
	id := strings.ToLower(strings.TrimSpace(caps.UUID))
	if !uuid.MatchString(id) || id == "00000000-0000-0000-0000-000000000000" {
		return "", errors.New("KVM host UUID missing")
	}
	for _, g := range caps.Guests {
		if g.Arch.Name == "x86_64" {
			for _, d := range g.Arch.Domains {
				if d.Type == "kvm" {
					return id, nil
				}
			}
		}
	}
	return "", errors.New("node does not advertise x86_64 KVM")
}

// The random short-lived file verifies the actual shared directory even if both
// machines happen to have unrelated directories with the same absolute path.
func (h *Driver) checkShare(ctx context.Context, uri string) error {
	u, e := url.Parse(uri)
	if e != nil {
		return e
	}
	f, e := os.CreateTemp(h.dir, ".openkvm-probe-")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if e = f.Close(); e != nil {
		return e
	}
	args := sshArgs(u)
	quoted := "'" + strings.ReplaceAll(f.Name(), "'", "'\"'\"'") + "'"
	_, e = h.run(ctx, nil, "ssh", append(args, u.Hostname(), "test -f "+quoted)...)
	if e != nil {
		return fmt.Errorf("verify shared objects directory: %w", e)
	}
	return nil
}

func sshArgs(u *url.URL) []string {
	args := []string{"-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5"}
	if u.Port() != "" {
		args = append(args, "-p", u.Port())
	}
	if u.User != nil {
		args = append(args, "-l", u.User.Username())
	}
	return args
}

// Bind resolves a persisted assignment. A changed remote UUID or mount must
// fail before operations such as undefine or shared disk deletion can run.
func (h *Driver) Bind(ctx context.Context, n domain.Node) (*Driver, error) {
	d, e := h.endpoint(n)
	if e != nil {
		return nil, e
	}
	if n.ID == domain.LocalNode && n.HostUUID == "" {
		return d, nil
	}
	id, e := d.Identity(ctx)
	if e != nil {
		return nil, e
	}
	if n.HostUUID == "" || id != n.HostUUID {
		return nil, errors.New("registered host identity mismatch")
	}
	if n.ID != domain.LocalNode {
		if e = h.checkShare(ctx, n.URI); e != nil {
			return nil, e
		}
	}
	return d, nil
}

func (h *Driver) Probe(ctx context.Context, n domain.Node) (domain.NodeSample, error) {
	s := domain.NodeSample{CheckedAt: time.Now().UTC()}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	d, e := h.endpoint(n)
	if e != nil {
		return s, e
	}
	id, e := d.Identity(ctx)
	if e != nil {
		return s, e
	}
	if n.HostUUID != "" && n.HostUUID != id {
		return s, errors.New("registered host identity mismatch")
	}
	if n.ID != domain.LocalNode {
		if e = h.checkShare(ctx, n.URI); e != nil {
			return s, e
		}
	}
	info, e := d.NodeInfo(ctx)
	if e != nil {
		return s, e
	}
	cpus, e := strconv.Atoi(info["CPU(s)"])
	if e != nil || cpus < 1 {
		return s, errors.New("invalid CPU inventory")
	}
	kib, e := parseKiB(info["Memory size"])
	if e != nil || kib < 1024 {
		return s, errors.New("invalid memory inventory")
	}
	raw, e := d.virsh(ctx, "nodememstats")
	if e != nil {
		return s, e
	}
	freeKiB := 0
	found := false
	for _, line := range strings.Split(raw, "\n") {
		k, v, ok := strings.Cut(line, ":")
		if !ok || !slices.Contains([]string{"free", "buffers", "cached"}, strings.TrimSpace(k)) {
			continue
		}
		value, e := parseKiB(v)
		if e != nil {
			return s, e
		}
		freeKiB += value
		if strings.TrimSpace(k) == "free" {
			found = true
		}
	}
	if !found {
		return s, errors.New("free memory unavailable")
	}
	raw, e = d.virsh(ctx, "domstats", "--vcpu", "--balloon")
	if e != nil {
		return s, e
	}
	guests, e := guestStats(raw)
	if e != nil {
		return s, e
	}
	// Some libvirt versions omit runtime statistics for powered-off guests.
	// Their persisted definitions still reserve CPU and memory.
	for name, g := range guests {
		if g.VCPUs > 0 && g.MemoryMiB > 0 {
			continue
		}
		def, e := d.virsh(ctx, "dumpxml", "--domain", name)
		if e != nil {
			return s, e
		}
		var vm struct {
			VCPUs  int `xml:"vcpu"`
			Memory struct {
				Unit string `xml:"unit,attr"`
				Size int    `xml:",chardata"`
			} `xml:"memory"`
		}
		if e = xml.Unmarshal([]byte(def), &vm); e != nil {
			return s, e
		}
		// libvirt emits its canonical guest XML with memory measured in KiB.
		if vm.VCPUs < 1 || vm.Memory.Size <= 0 || (vm.Memory.Unit != "" && vm.Memory.Unit != "KiB") {
			return s, errors.New("invalid domain definition capacity")
		}
		g.VCPUs = max(g.VCPUs, vm.VCPUs)
		g.MemoryMiB = max(g.MemoryMiB, (vm.Memory.Size+1023)/1024)
		guests[name] = g
	}
	s.HostUUID = id
	s.Total = domain.ComputeCapacity{VCPUs: cpus, MemoryMiB: kib / 1024}
	s.FreeMemoryMiB = freeKiB / 1024
	s.Guests = guests
	if h.OVNEnabled() {
		// NAT workloads can still run if only the overlay is unavailable.
		s.OVNChassis, _ = d.chassis(ctx)
	}
	return s, nil
}

func parseKiB(s string) (int, error) {
	f := strings.Fields(s)
	if len(f) != 2 || f[1] != "KiB" {
		return 0, errors.New("expected memory in KiB")
	}
	n, e := strconv.Atoi(f[0])
	if e != nil || n < 0 {
		return 0, errors.New("invalid memory statistic")
	}
	return n, nil
}

func guestStats(raw string) (map[string]domain.GuestAllocation, error) {
	guests := make(map[string]domain.GuestAllocation)
	var name string
	for _, line := range strings.Split(raw, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "Domain: '") && strings.HasSuffix(line, "'") {
			if len(line) <= len("Domain: ''") {
				return nil, errors.New("missing domain name")
			}
			name = line[len("Domain: '") : len(line)-1]
			guests[name] = domain.GuestAllocation{}
			continue
		}
		if name == "" {
			return nil, errors.New("unexpected domain statistics")
		}
		key, value, _ := strings.Cut(line, "=")
		switch key {
		case "vcpu.current", "vcpu.maximum", "balloon.maximum", "balloon.rss":
		default:
			continue
		}
		n, e := strconv.Atoi(value)
		if e != nil || n < 0 {
			return nil, errors.New("invalid domain statistic")
		}
		g := guests[name]
		switch key {
		case "vcpu.current", "vcpu.maximum":
			g.VCPUs = max(g.VCPUs, n)
		case "balloon.maximum":
			g.MemoryMiB = (n + 1023) / 1024
		case "balloon.rss":
			g.ResidentMiB = n / 1024
		}
		guests[name] = g
	}
	return guests, nil
}
