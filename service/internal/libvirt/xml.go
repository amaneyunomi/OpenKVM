package libvirt

import (
	"bytes"
	"encoding/xml"
	"errors"
	"regexp"
	"strings"
	"text/template"

	"openkvm/internal/domain"
)

var cpuModelName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`)

func ParseCPUModel(raw string) (string, error) {
	model := strings.TrimSpace(raw)
	if model == "" || model == "host-passthrough" {
		return "", nil
	}
	if !cpuModelName.MatchString(model) {
		return "", errors.New("invalid OPENKVM_CPU_MODEL")
	}
	return model, nil
}

func escape(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

var domainXML = template.Must(template.New("domain").Funcs(template.FuncMap{"x": escape}).Parse(`<domain type="kvm">
  <name>{{.Name}}</name><uuid>{{.ID}}</uuid>
  <memory unit="MiB">{{.Memory}}</memory><vcpu>{{.CPUs}}</vcpu>
  <os><type arch="x86_64" machine="pc">hvm</type><boot dev="hd"/>{{if .ISO}}<boot dev="cdrom"/>{{end}}</os>
  <features><acpi/><apic/></features>{{if eq .CPUModel ""}}<cpu mode="host-passthrough"/>{{else if eq .CPUModel "host-model"}}<cpu mode="host-model"/>{{else}}<cpu mode="custom" match="exact"><model fallback="forbid">{{x .CPUModel}}</model></cpu>{{end}}
  <on_poweroff>destroy</on_poweroff><on_reboot>restart</on_reboot><on_crash>destroy</on_crash>
  <devices>{{range .Disks}}
    <disk type="file" device="disk"><driver name="qemu" type="qcow2" cache="none"/><source file="{{x .Path}}"/><target dev="{{.Target}}" bus="virtio"/><serial>{{.Serial}}</serial></disk>{{end}}
    {{if .ISO}}<disk type="file" device="cdrom"><driver name="qemu" type="raw"/><source file="{{x .ISO}}"/><target dev="hdc" bus="ide"/><readonly/></disk>{{end}}
    {{if .Seed}}<disk type="file" device="cdrom"><driver name="qemu" type="raw"/><source file="{{x .Seed}}"/><target dev="{{if .ISO}}hdd{{else}}hdc{{end}}" bus="ide"/><readonly/></disk>{{end}}
    <graphics type="vnc"><listen type="socket" socket="{{x .Console}}"/></graphics>
    <video><model type="vga"/></video><input type="tablet" bus="usb"/>
    <interface type="network"><mac address="{{.MAC}}"/><source network="{{.Network}}"/><model type="virtio"/>{{if .OVN}}<virtualport type="openvswitch"><parameters interfaceid="{{.ID}}"/></virtualport><mtu size="1400"/>{{else}}<filterref filter="clean-traffic"/>{{end}}</interface>
    <serial type="pty"><target port="0"/></serial><console type="pty"><target type="serial" port="0"/></console>
  </devices></domain>`))
var networkXML = template.Must(template.New("network").Parse(`<network><name>{{.Name}}</name><uuid>{{.ID}}</uuid>
  <forward mode="nat"/><bridge stp="on" delay="0"/><ip address="{{.Prefix}}.1" netmask="255.255.255.0">
    <dhcp><range start="{{.Prefix}}.10" end="{{.Prefix}}.254"/></dhcp></ip></network>`))

type diskDevice struct{ Path, Target, Serial string }

func (h *Driver) definition(r domain.Resource, seed string) (*bytes.Buffer, error) {
	var b bytes.Buffer
	if r.Kind == domain.KindNetwork {
		if r.UsesOVN() {
			b.WriteString("<network><name>" + escape(hostName(r.ID)) + "</name><uuid>" + escape(r.ID) + "</uuid><forward mode='bridge'/><bridge name='br-int'/><virtualport type='openvswitch'/></network>")
			return &b, nil
		}
		e := networkXML.Execute(&b, map[string]string{"Name": hostName(r.ID), "ID": r.ID, "Prefix": strings.TrimSuffix(r.CIDR, ".0/24")})
		return &b, e
	}
	disks := []diskDevice{{h.disk(r.ID), "vda", strings.ReplaceAll(r.ID, "-", "")[:20]}}
	for i, v := range r.Spec.VolumeIDs {
		disks = append(disks, diskDevice{h.disk(v), "vd" + string(rune('b'+i)), strings.ReplaceAll(v, "-", "")[:20]})
	}
	mac := "02:" + r.ID[:2] + ":" + r.ID[2:4] + ":" + r.ID[4:6] + ":" + r.ID[6:8] + ":" + r.ID[9:11]
	if r.Port != nil {
		mac = r.Port.MAC
	}
	iso := ""
	if r.Spec.ImageFormat == "iso" {
		iso = h.ImagePath(r.Spec.ImageID)
	}
	e := domainXML.Execute(&b, map[string]any{"Name": hostName(r.ID), "ID": r.ID, "Memory": r.Spec.MemoryMiB, "CPUs": r.Spec.VCPUs, "CPUModel": h.cpuModel, "Disks": disks, "Network": hostName(r.Spec.NetworkID), "Seed": seed, "ISO": iso, "Console": consoleSocket(r.ID), "MAC": mac, "OVN": r.Port != nil})
	return &b, e
}
