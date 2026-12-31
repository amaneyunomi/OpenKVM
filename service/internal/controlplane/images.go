package controlplane

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"time"

	"openkvm/internal/domain"
)

// Large image transfers may take hours. Bound idle time between reads.
type uploadReader struct {
	body       io.Reader
	controller *http.ResponseController
}

func (r uploadReader) Read(p []byte) (int, error) {
	_ = r.controller.SetReadDeadline(time.Now().Add(2 * time.Minute))
	return r.body.Read(p)
}

func (a *App) upload(w http.ResponseWriter, req *http.Request) error {
	var img domain.Resource
	err := a.access(req, domain.KindImage, true, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseAwaitingUpload {
			return problem(409, "image does not accept an upload")
		}
		if req.ContentLength >= 0 && req.ContentLength != r.Spec.SizeBytes {
			return problem(400, "image length mismatch")
		}
		r.Phase = domain.PhaseUploading
		st.Resources[r.ID] = r
		img = r
		return nil
	})
	if err != nil {
		return err
	}
	final := a.host.ImagePath(img.ID)
	tmp := final + ".part"
	done := false
	defer func() {
		if !done {
			_ = os.Remove(tmp)
			e := a.store.Update(func(st *domain.State) error {
				r := st.Resources[img.ID]
				if r.Phase == domain.PhaseUploading {
					r.Phase = domain.PhaseAwaitingUpload
					st.Resources[r.ID] = r
				}
				return nil
			})
			if e != nil {
				log.Print(e)
			}
		}
	}()
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_TRUNC|os.O_CREATE, 0640)
	if err != nil {
		return err
	}
	hash := sha256.New()
	controller := http.NewResponseController(w)
	defer controller.SetReadDeadline(time.Time{})
	reader := uploadReader{body: http.MaxBytesReader(w, req.Body, img.Spec.SizeBytes), controller: controller}
	n, err := io.Copy(io.MultiWriter(f, hash), reader)
	if err == nil && n != img.Spec.SizeBytes {
		err = problem(400, "image length mismatch")
	}
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		err = problem(413, "image exceeds reservation")
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	virtualSize, err := a.host.InspectImage(req.Context(), tmp, img.Spec.ImageFormat)
	if err != nil {
		log.Printf("inspect image %s: %v", img.ID, err)
		return problem(400, "invalid, encrypted or externally dependent image for the selected format")
	}
	if err = os.Rename(tmp, final); err != nil {
		return err
	}
	sum := hex.EncodeToString(hash.Sum(nil))
	err = a.access(req, domain.KindImage, true, func(st *domain.State, r domain.Resource) error {
		r.Phase = domain.PhaseReady
		r.SHA256 = sum
		r.Spec.VirtualSizeBytes = virtualSize
		st.Resources[r.ID] = r
		img = r
		return nil
	})
	if err != nil {
		_ = os.Remove(final)
		return err
	}
	done = true
	reply(w, 200, img)
	return nil
}

func (a *App) download(w http.ResponseWriter, req *http.Request) error {
	var f *os.File
	var img domain.Resource
	err := a.access(req, domain.KindImage, false, func(st *domain.State, r domain.Resource) error {
		if r.Phase != domain.PhaseReady {
			return problem(409, "image unavailable")
		}
		var e error
		f, e = os.Open(a.host.ImagePath(r.ID))
		img = r
		return e
	})
	if err != nil {
		return err
	}
	defer f.Close()
	name := img.ID + "." + domain.DiskFormat(img.Spec.ImageFormat)
	serveImage(w, req, f, img, `attachment; filename="`+name+`"`)
	return nil
}

// serveImage streams the stored bytes with ETag and Range support.
func serveImage(w http.ResponseWriter, req *http.Request, f *os.File, img domain.Resource, disposition string) {
	w.Header().Set("ETag", `"`+img.SHA256+`"`)
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", disposition)
	http.ServeContent(w, req, "", img.Created, f)
}
