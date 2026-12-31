package controlplane

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"openkvm/internal/domain"
)

func TestImageDownloadTickets(t *testing.T) {
	f := makeFixture(t)
	img := f.create("images", `{"name":"系统 盘/v1","spec":{"size_bytes":10}}`)
	ip := f.base() + "images/" + img.ID
	f.request("POST", ip+"/download-tickets", f.admin, "", 409, nil)
	f.request("PUT", ip+"/data", f.admin, "0123456789", 200, nil)
	f.request("POST", ip+"/download-tickets", "", "", 401, nil)
	f.request("POST", f.base()+"images/"+domain.NewID()+"/download-tickets", f.admin, "", 404, nil)

	issue := func(token string) string {
		t.Helper()
		var out struct {
			URL       string    `json:"url"`
			ExpiresAt time.Time `json:"expires_at"`
		}
		f.request("POST", ip+"/download-tickets", token, "", 201, &out)
		if !strings.HasPrefix(out.URL, "/v1/image-downloads/") || time.Until(out.ExpiresAt) > downloadTicketTTL {
			t.Fatalf("unexpected ticket %+v", out)
		}
		return out.URL
	}

	url := issue(f.admin)
	// The ticket alone authorizes the download; no bearer header is sent.
	got := f.call("GET", url, "", "")
	if got.Code != 200 || got.Body.String() != "0123456789" {
		t.Fatalf("ticket download failed: %d %s", got.Code, got.Body.String())
	}
	disposition := got.Header().Get("Content-Disposition")
	if !strings.HasPrefix(disposition, "attachment;") || !strings.Contains(disposition, "filename*=utf-8''") || strings.Contains(disposition, "/") {
		t.Fatalf("unexpected disposition %q", disposition)
	}
	if got.Header().Get("ETag") != `"`+digest("0123456789")+`"` || got.Header().Get("Referrer-Policy") != "no-referrer" || got.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected headers %v", got.Header())
	}
	// Browsers resume interrupted downloads with Range on the same URL.
	r := f.call("GET", url, "", "")
	if r.Code != 200 {
		t.Fatalf("ticket was not reusable before expiry: %d", r.Code)
	}
	rangeReq := httptestRange(f, url, "bytes=4-6")
	if rangeReq.Code != 206 || rangeReq.Body.String() != "456" {
		t.Fatalf("range download failed: %d %q", rangeReq.Code, rangeReq.Body.String())
	}

	for _, bad := range []string{"/v1/image-downloads/short", "/v1/image-downloads/" + strings.Repeat("a", 64)} {
		f.request("GET", bad, "", "", 404, nil)
	}

	// Expired tickets are rejected and purged.
	a := f.app
	a.tickets.mu.Lock()
	for k, v := range a.tickets.m {
		v.expires = time.Now().Add(-time.Second)
		a.tickets.m[k] = v
	}
	a.tickets.mu.Unlock()
	f.request("GET", url, "", "", 404, nil)

	// Logging out revokes outstanding tickets of that session.
	session := f.login("admin", "test-password-123")
	url = issue(session)
	f.request("DELETE", "/v1/sessions/current", session, "", 204, nil)
	f.request("GET", url, "", "", 401, nil)

	// Removing the member from the project stops their tickets.
	var u domain.User
	f.request("POST", "/v1/users", f.admin, `{"name":"member","password":"test-password-456"}`, 201, &u)
	member := f.login("member", "test-password-456")
	f.request("POST", ip+"/download-tickets", member, "", 404, nil)
	f.request("PUT", f.base()+"members/"+u.ID, f.admin, "", 204, nil)
	url = issue(member)
	f.request("DELETE", f.base()+"members/"+u.ID, f.admin, "", 204, nil)
	f.request("GET", url, "", "", 404, nil)

	// A deleted image cannot be fetched through an older ticket.
	url = issue(f.admin)
	f.request("DELETE", ip, f.admin, "", 202, nil)
	f.app.jobs.Reconcile(t.Context())
	f.request("GET", url, "", "", 404, nil)
}

func httptestRange(f *fixture, path, ranges string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	r.Header.Set("Range", ranges)
	w := httptest.NewRecorder()
	f.http.ServeHTTP(w, r)
	return w
}

func TestImageDownloadTicketLimit(t *testing.T) {
	var book downloadTickets
	now := time.Now()
	for range maxDownloadTickets {
		if _, err := book.issue(downloadTicket{expires: now.Add(time.Minute)}, now); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := book.issue(downloadTicket{expires: now.Add(time.Minute)}, now); err == nil {
		t.Fatal("ticket book exceeded its limit")
	}
	// Expired entries are swept before the limit applies.
	if _, err := book.issue(downloadTicket{expires: now.Add(2 * time.Minute)}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if len(book.m) != 1 {
		t.Fatalf("expired tickets kept: %d", len(book.m))
	}
}

func TestDownloadDispositionSanitizesNames(t *testing.T) {
	for name, want := range map[string]string{
		"":            `attachment; filename=id-1.qcow2`,
		"plain":       `attachment; filename=plain.qcow2`,
		` ..\a"b/.. `: `attachment; filename=_a_b_.qcow2`,
		"line\nbreak": `attachment; filename=line_break.qcow2`,
		"镜像":          `attachment; filename*=utf-8''%E9%95%9C%E5%83%8F.qcow2`,
	} {
		got := downloadDisposition(domain.Resource{ID: "id-1", Name: name, Spec: domain.Spec{ImageFormat: "qcow2"}})
		if got != want {
			t.Errorf("name %q: got %q, want %q", name, got, want)
		}
	}
}
