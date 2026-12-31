package controlplane

import (
	"net/http"

	"openkvm/internal/domain"
)

func (a *App) Handler() http.Handler {
	m := http.NewServeMux()
	m.HandleFunc("GET /healthz", wrap(func(w http.ResponseWriter, r *http.Request) error {
		reply(w, 200, map[string]string{"status": "up"})
		return nil
	}))
	m.HandleFunc("POST /v1/sessions", wrap(a.login))
	m.HandleFunc("DELETE /v1/sessions/current", wrap(func(w http.ResponseWriter, r *http.Request) error {
		err := a.as(r, true, func(st *domain.State, u domain.User) error { delete(st.Sessions, bearer(r)); return nil })
		if err == nil {
			w.WriteHeader(204)
		}
		return err
	}))
	m.HandleFunc("GET /v1/me", wrap(func(w http.ResponseWriter, r *http.Request) error {
		var user domain.User
		err := a.as(r, false, func(_ *domain.State, u domain.User) error { user = u; return nil })
		if err == nil {
			reply(w, http.StatusOK, user)
		}
		return err
	}))
	for _, method := range []string{"POST", "GET"} {
		m.HandleFunc(method+" /v1/users", wrap(a.users))
		m.HandleFunc(method+" /v1/projects", wrap(a.projects))
	}
	m.HandleFunc("PATCH /v1/users/{user}", wrap(a.updateUser))
	m.HandleFunc("DELETE /v1/users/{user}", wrap(a.deleteUser))
	m.HandleFunc("DELETE /v1/projects/{project}", wrap(a.deleteProject))
	m.HandleFunc("GET /v1/host", wrap(a.hostInfo))
	m.HandleFunc("GET /v1/gateways", wrap(a.gateways))
	m.HandleFunc("GET /v1/gateways/alerts", wrap(a.gatewayAlerts))
	m.HandleFunc("GET /v1/gateways/events", wrap(a.gatewayEvents))
	for _, method := range []string{"GET", "PUT", "DELETE"} {
		m.HandleFunc(method+" /v1/gateways/webhook", wrap(a.gatewayWebhook))
	}
	m.HandleFunc("GET /v1/gateways/webhook/deliveries", wrap(a.webhookDeliveries))
	m.HandleFunc("GET /v1/gateways/webhook/deliveries/{event}", wrap(a.webhookDeliveries))
	m.HandleFunc("POST /v1/gateways/webhook/deliveries/{event}/actions/retry", wrap(a.webhookDeliveries))
	m.HandleFunc("GET /v1/nodes", wrap(a.nodes))
	m.HandleFunc("GET /v1/nodes/{node}", wrap(a.nodes))
	m.HandleFunc("POST /v1/nodes", wrap(a.registerNode))
	m.HandleFunc("PATCH /v1/nodes/{node}", wrap(a.changeNode))
	m.HandleFunc("DELETE /v1/nodes/{node}", wrap(a.changeNode))
	m.HandleFunc("PUT /v1/projects/{project}/members/{user}", wrap(a.members))
	m.HandleFunc("DELETE /v1/projects/{project}/members/{user}", wrap(a.members))
	m.HandleFunc("PUT /v1/projects/{project}/quota", wrap(a.quota))
	m.HandleFunc("GET /v1/projects/{project}/quota", wrap(a.quota))
	for _, method := range []string{"POST", "GET"} {
		m.HandleFunc(method+" /v1/projects/{project}/{kind}", wrap(a.collection))
	}
	for _, method := range []string{"GET", "DELETE"} {
		m.HandleFunc(method+" /v1/projects/{project}/{kind}/{id}", wrap(a.item))
	}
	m.HandleFunc("PUT /v1/projects/{project}/images/{id}/data", wrap(a.upload))
	m.HandleFunc("GET /v1/projects/{project}/images/{id}/data", wrap(a.download))
	m.HandleFunc("POST /v1/projects/{project}/images/{id}/download-tickets", wrap(a.issueDownloadTicket))
	m.HandleFunc("GET /v1/image-downloads/{ticket}", wrap(a.ticketDownload))
	m.HandleFunc("POST /v1/projects/{project}/{kind}/{id}/actions/{action}", wrap(a.action))
	m.HandleFunc("GET /v1/projects/{project}/servers/{id}/runtime", wrap(a.runtime))
	m.HandleFunc("GET /v1/projects/{project}/servers/{id}/console", wrap(a.console))
	m.HandleFunc("DELETE /v1/projects/{project}/servers/{id}/installation-media", wrap(a.ejectISO))
	m.HandleFunc("POST /v1/projects/{project}/servers/{id}/migrations", wrap(a.migrate))
	m.HandleFunc("PUT /v1/projects/{project}/security-groups/{id}/rules", wrap(a.replaceRules))
	m.HandleFunc("PUT /v1/projects/{project}/servers/{id}/security-groups", wrap(a.replaceServerGroups))
	m.HandleFunc("POST /v1/projects/{project}/floating-ips", wrap(a.allocateFloatingIP))
	m.HandleFunc("DELETE /v1/projects/{project}/floating-ips/{id}", wrap(a.releaseFloatingIP))
	m.HandleFunc("PUT /v1/projects/{project}/floating-ips/{id}/binding", wrap(a.floatingBinding))
	m.HandleFunc("DELETE /v1/projects/{project}/floating-ips/{id}/binding", wrap(a.floatingBinding))
	m.HandleFunc("POST /v1/projects/{project}/servers/{id}/snapshots", wrap(a.snapshot))
	m.HandleFunc("PUT /v1/projects/{project}/servers/{id}/volumes/{volume}", wrap(a.changeVolume))
	m.HandleFunc("DELETE /v1/projects/{project}/servers/{id}/volumes/{volume}", wrap(a.changeVolume))
	return m
}
