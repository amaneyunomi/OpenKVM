package controlplane

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"time"

	"openkvm/internal/domain"
)

type apiError struct {
	status  int
	message string
}

func (e *apiError) Error() string          { return e.message }
func problem(status int, msg string) error { return &apiError{status, msg} }

type handler func(http.ResponseWriter, *http.Request) error

func wrap(h handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := h(w, r); err != nil {
			code, msg := 500, "internal server error"
			var e *apiError
			var invalid domain.InvalidInput
			var conflict domain.Conflict
			switch {
			case errors.As(err, &e):
				code, msg = e.status, e.message
			case errors.Is(err, domain.ErrNotFound):
				code, msg = http.StatusNotFound, err.Error()
			case errors.As(err, &invalid):
				code, msg = http.StatusBadRequest, err.Error()
			case errors.As(err, &conflict):
				code, msg = http.StatusConflict, err.Error()
			default:
				slog.ErrorContext(r.Context(), "request failed", "method", r.Method, "route", r.Pattern, "error", err)
			}
			reply(w, code, map[string]string{"error": msg})
		}
	}
}

func reply(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	if v != nil {
		_ = json.NewEncoder(w).Encode(v)
	}
}

func decode(w http.ResponseWriter, r *http.Request, v any) error {
	controller := http.NewResponseController(w)
	_ = controller.SetReadDeadline(time.Now().Add(30 * time.Second))
	defer controller.SetReadDeadline(time.Time{})
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		return problem(400, "invalid JSON body: "+err.Error())
	}
	if d.Decode(new(any)) != io.EOF {
		return problem(400, "expected a single JSON object")
	}
	return nil
}
