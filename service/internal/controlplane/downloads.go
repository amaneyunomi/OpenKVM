package controlplane

import (
	"mime"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
	"unicode"

	"openkvm/internal/domain"
)

// Browsers can only stream a large file to disk through a native download,
// which cannot carry an Authorization header. An authenticated client first
// requests a short-lived ticket, then navigates to the returned URL. The
// ticket keeps only the session digest and is re-authorized on every request,
// so logout, password changes, membership removal or image deletion stop it.
const (
	downloadTicketTTL  = time.Minute
	maxDownloadTickets = 1024
)

type downloadTicket struct {
	session string
	project string
	image   string
	sha256  string
	expires time.Time
}

type downloadTickets struct {
	mu sync.Mutex
	m  map[string]downloadTicket
}

func (d *downloadTickets) issue(t downloadTicket, now time.Time) (string, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.m == nil {
		d.m = map[string]downloadTicket{}
	}
	for k, v := range d.m {
		if !v.expires.After(now) {
			delete(d.m, k)
		}
	}
	if len(d.m) >= maxDownloadTickets {
		return "", problem(429, "too many pending downloads")
	}
	raw := token()
	d.m[digest(raw)] = t
	return raw, nil
}

func (d *downloadTickets) lookup(raw string, now time.Time) (downloadTicket, bool) {
	if len(raw) != 64 {
		return downloadTicket{}, false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	key := digest(raw)
	t, ok := d.m[key]
	if ok && !t.expires.After(now) {
		delete(d.m, key)
		ok = false
	}
	return t, ok
}

func (a *App) issueDownloadTicket(w http.ResponseWriter, req *http.Request) error {
	var img domain.Resource
	err := a.access(req, domain.KindImage, false, func(_ *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady {
			return problem(409, "image unavailable")
		}
		img = r
		return nil
	})
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	expires := now.Add(downloadTicketTTL)
	raw, err := a.tickets.issue(downloadTicket{
		session: bearer(req),
		project: img.ProjectID,
		image:   img.ID,
		sha256:  img.SHA256,
		expires: expires,
	}, now)
	if err != nil {
		return err
	}
	reply(w, http.StatusCreated, map[string]any{
		"url":        "/v1/image-downloads/" + raw,
		"expires_at": expires,
	})
	return nil
}

func (a *App) ticketDownload(w http.ResponseWriter, req *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	ticket, ok := a.tickets.lookup(req.PathValue("ticket"), time.Now())
	if !ok {
		return problem(404, "download link expired or invalid")
	}
	var f *os.File
	var img domain.Resource
	err := a.asSession(ticket.session, false, func(st *domain.State, u domain.User) error {
		p, e := st.ProjectFor(u, ticket.project)
		if e != nil {
			return e
		}
		r, e := st.Lookup(p.ID, domain.KindImage, ticket.image)
		if e != nil {
			return e
		}
		// A deleted and re-uploaded image must not be served under an old ticket.
		if r.Phase != domain.PhaseReady || r.SHA256 != ticket.sha256 {
			return problem(409, "image unavailable")
		}
		f, e = os.Open(a.host.ImagePath(r.ID))
		img = r
		return e
	})
	if err != nil {
		return err
	}
	defer f.Close()
	serveImage(w, req, f, img, downloadDisposition(img))
	return nil
}

// downloadDisposition names the file after the image, matching what the
// management console previously chose for blob downloads.
func downloadDisposition(img domain.Resource) string {
	ext := domain.DiskFormat(img.Spec.ImageFormat)
	base := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`/\"`, r) {
			return '_'
		}
		return r
	}, img.Name)
	base = strings.Trim(base, " .")
	if len(base) > 200 {
		base = strings.ToValidUTF8(base[:200], "")
	}
	if base == "" {
		base = img.ID
	}
	if v := mime.FormatMediaType("attachment", map[string]string{"filename": base + "." + ext}); v != "" {
		return v
	}
	return `attachment; filename="` + img.ID + "." + ext + `"`
}
