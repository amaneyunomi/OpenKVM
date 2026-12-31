package libvirt

import (
	"context"
	"encoding/xml"
	"errors"
	"io"
	"net"
	"net/url"
	"os/exec"
	"strings"
)

func consoleSocket(id string) string { return "/run/libvirt/qemu/openkvm-" + id + ".vnc" }

// Existing guests predate graphical consoles. Modify their inactive libvirt
// XML in place so disk, CPU and network settings survive the upgrade.
func (h *Driver) EnableConsole(ctx context.Context, id string) error {
	state, err := h.inspectDomain(ctx, id)
	if err != nil {
		return err
	}
	if !state.Exists || state.Power != "shut off" {
		return errors.New("shut down the guest first")
	}
	raw, err := h.virsh(ctx, "dumpxml", "--inactive", id)
	if err != nil {
		return err
	}
	var def struct {
		UUID     string `xml:"uuid"`
		Graphics []struct {
			Type   string `xml:"type,attr"`
			Listen struct {
				Socket string `xml:"socket,attr"`
			} `xml:"listen"`
		} `xml:"devices>graphics"`
	}
	if xml.Unmarshal([]byte(raw), &def) != nil || def.UUID != id {
		return errors.New("unexpected libvirt definition")
	}
	for _, g := range def.Graphics {
		if g.Type == "vnc" && g.Listen.Socket == consoleSocket(id) {
			return nil
		}
	}
	if len(def.Graphics) != 0 {
		return errors.New("domain already has a different graphics configuration")
	}
	at := strings.LastIndex(raw, "</devices>")
	if at < 0 {
		return errors.New("missing domain devices")
	}
	graphics := `<graphics type="vnc"><listen type="socket" socket="` + consoleSocket(id) + `"/></graphics>`
	_, err = h.virshInput(ctx, strings.NewReader(raw[:at]+graphics+raw[at:]), "define", "/dev/stdin")
	return err
}

type sshConsole struct {
	io.ReadCloser
	io.Writer
	stop context.CancelFunc
	cmd  *exec.Cmd
}

func (s *sshConsole) Close() error {
	s.stop()
	s.ReadCloser.Close()
	return s.cmd.Wait()
}

func consoleSSHArgs(u *url.URL, path string) []string {
	return append(sshArgs(u), "-W", path, "--", u.Hostname())
}

func (h *Driver) OpenConsole(ctx context.Context, id string) (io.ReadWriteCloser, error) {
	if !uuid.MatchString(id) {
		return nil, errors.New("invalid domain UUID")
	}
	state, err := h.inspectDomain(ctx, id)
	if err != nil {
		return nil, err
	}
	if !state.Exists || state.Power != "running" {
		return nil, errors.New("domain is not running")
	}
	path := consoleSocket(id)
	if h.uri == "" || h.uri == "qemu:///system" {
		return (&net.Dialer{}).DialContext(ctx, "unix", path)
	}
	u, err := url.Parse(h.uri)
	if err != nil {
		return nil, err
	}
	ctx, stop := context.WithCancel(ctx)
	cmd := exec.CommandContext(ctx, "ssh", consoleSSHArgs(u, path)...)
	in, err := cmd.StdinPipe()
	if err != nil {
		stop()
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		stop()
		in.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		stop()
		in.Close()
		out.Close()
		return nil, err
	}
	return &sshConsole{ReadCloser: out, Writer: in, stop: stop, cmd: cmd}, nil
}
