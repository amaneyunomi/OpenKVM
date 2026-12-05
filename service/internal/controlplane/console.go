package controlplane

import (
	"context"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
	"openkvm/internal/domain"
)

// Browsers cannot set Authorization on a WebSocket. Carry it in an offered
// subprotocol, never in the URL. Only "binary" is selected in the response.
func (a *App) console(w http.ResponseWriter, req *http.Request) error {
	for _, protocol := range strings.Split(req.Header.Get("Sec-WebSocket-Protocol"), ",") {
		if token, ok := strings.CutPrefix(strings.TrimSpace(protocol), "openkvm."); ok {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	var vm domain.Resource
	authorize := func() error {
		return a.access(req, domain.KindServer, false, func(_ *domain.State, r domain.Resource) error {
			if r.Phase != domain.PhaseReady || (vm.ID != "" && r.Owner() != vm.Owner()) {
				return problem(409, "console unavailable on this node")
			}
			vm = r
			return nil
		})
	}
	if err := authorize(); err != nil {
		return err
	}
	driver, err := a.owner(req.Context(), vm)
	if err != nil {
		return problem(503, "assigned KVM node unavailable")
	}
	ctx, cancel := context.WithCancel(req.Context())
	defer cancel()
	vnc, err := driver.OpenConsole(ctx, vm.ID)
	if err != nil {
		return problem(409, "no graphical console on this running domain")
	}
	defer vnc.Close()
	ws, err := websocket.Accept(w, req, &websocket.AcceptOptions{Subprotocols: []string{"binary"}})
	if err != nil {
		return nil
	} // Accept wrote the HTTP error.
	defer ws.CloseNow()
	stream := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	ws.SetReadLimit(2 << 20)
	finished := make(chan struct{}, 2)
	go func() { io.Copy(stream, vnc); finished <- struct{}{} }()
	go func() { io.Copy(vnc, stream); finished <- struct{}{} }()
	tick := time.NewTicker(10 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-finished:
			return nil
		case <-ctx.Done():
			return nil
		case <-tick.C:
			if authorize() != nil {
				return nil
			}
		}
	}
}
