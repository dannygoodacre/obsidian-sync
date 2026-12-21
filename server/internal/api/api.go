// Package api is the HTTP layer. It translates HTTP requests to store calls and back.
package api

import (
	"crypto/subtle"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"obsidian-sync/internal/store"
)

type Server struct {
	store    *store.Store
	token    string
	maxBytes int64
}

func New(st *store.Store, token string, maxBytes int64) *Server {
	return &Server{store: st, token: token, maxBytes: maxBytes}
}

// Handler returns the HTTP routes. Everything under /v1/ requires the bearer token; /healthz does not.
// The request log wraps everything, auth included, so 401s and the router's own errors are logged too (AT16).
func (s *Server) Handler() http.Handler {
	v1 := http.NewServeMux()
	v1.HandleFunc("GET /v1/changes", s.handleChanges)
	v1.HandleFunc("GET /v1/blobs/{hash}", s.handleGetBlob)
	v1.HandleFunc("PUT /v1/files/{path...}", s.handlePut)
	v1.HandleFunc("DELETE /v1/files/{path...}", s.handleDelete)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.Handle("/v1/", s.requireAuth(routerErrors(v1)))
	return logRequests(routerErrors(mux))
}

// logRequests writes one Info line per request (AT16). It logs only the method, path, status,
// duration and device ID: never headers such as Authorization, the query string or the body, so
// the token can't leak into the journal.
func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		panicked := true
		// Deferred, so a handler that panics still gets its line; net/http then answers it with a 500.
		defer func() {
			status := sw.status
			if status == 0 { // the handler wrote nothing, so net/http sends 200
				status = http.StatusOK
				if panicked {
					status = http.StatusInternalServerError
				}
			}
			attrs := []any{
				"method", r.Method,
				"path", r.URL.Path,
				"status", status,
				"duration_ms", float64(time.Since(start).Microseconds()) / 1000, // most requests take under 1 ms
			}
			// Only a valid ID: the header is unauthenticated, so an invalid one could be megabytes long.
			if id, ok := deviceID(r); ok {
				attrs = append(attrs, "device", id)
			}
			slog.Info("request", attrs...)
		}()
		next.ServeHTTP(sw, r)
		panicked = false
	})
}

// statusWriter records the status the handler sends, for the request log.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(status int) {
	if w.status < 200 { // a 1xx is not the final status; later calls are ignored by net/http
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

// Write without WriteHeader sends an implicit 200.
func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status < 200 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach the real writer, for Flush and deadlines.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// realWriter returns the writer net/http created. http.MaxBytesReader needs it: only that writer
// can tell the server to close the connection after a 413 instead of reading the rest of an
// oversized body, and a wrapper can't forward that unexported hook.
func realWriter(w http.ResponseWriter) http.ResponseWriter {
	for {
		u, ok := w.(interface{ Unwrap() http.ResponseWriter })
		if !ok {
			return w
		}
		w = u.Unwrap()
	}
}

// routerErrors gives the mux's own 404 and 405 the JSON error body. ServeMux has no hook for them,
// and a catch-all "/" pattern would turn every 405 into a 404. Only requests that match no pattern
// get the rewriting writer, so handler-written responses are never touched.
func routerErrors(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// ServeHTTP, not the handler Handler returns: it also runs the mux's own checks, such as "GET *".
		if _, pattern := mux.Handler(r); pattern == "" {
			mux.ServeHTTP(&routerErrorWriter{ResponseWriter: w}, r)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

// routerErrorWriter replaces a 404 or 405 with the JSON error body, keeping headers such as Allow.
// Other statuses pass through: the mux also answers unmatched paths with redirects (dot segments, //).
type routerErrorWriter struct {
	http.ResponseWriter
	replaced bool
}

func (w *routerErrorWriter) WriteHeader(status int) {
	switch status {
	case http.StatusNotFound:
		writeError(w.ResponseWriter, status, "not_found", "not found")
	case http.StatusMethodNotAllowed:
		writeError(w.ResponseWriter, status, "method_not_allowed", "method not allowed")
	default:
		w.ResponseWriter.WriteHeader(status)
		return
	}
	w.replaced = true
}

// Write drops the mux's plain-text body once the JSON body has been written.
func (w *routerErrorWriter) Write(b []byte) (int, error) {
	if w.replaced {
		return len(b), nil
	}
	return w.ResponseWriter.Write(b)
}

// requireAuth rejects requests that don't carry the bearer token.
func (s *Server) requireAuth(next http.Handler) http.Handler {
	want := []byte("Bearer " + s.token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Constant time: a plain == returns sooner the earlier the first wrong byte is,
		// which leaks the token one byte at a time to someone measuring response times.
		got := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(got, want) != 1 {
			writeError(w, http.StatusUnauthorized, "unauthorized", "missing or invalid token")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// deviceID returns the X-Device-Id header and whether it was sent once, as 1-64 bytes of printable ASCII with no spaces.
func deviceID(r *http.Request) (string, bool) {
	ids := r.Header.Values("X-Device-Id")
	if len(ids) != 1 {
		return "", false
	}
	id := ids[0]
	invalid := func(c rune) bool { return c < 0x21 || c > 0x7E }
	return id, len(id) >= 1 && len(id) <= 64 && !strings.ContainsFunc(id, invalid)
}

type errorBody struct {
	Error   string `json:"error"`
	Message string `json:"message"`
}

type conflictBody struct {
	Error       string  `json:"error"` // always "conflict"
	Message     string  `json:"message"`
	CurrentHash *string `json:"current_hash"`
	Seq         int64   `json:"seq"`
}

type existingPathBody struct {
	Error        string `json:"error"` // "case_collision" or "path_conflict"
	Message      string `json:"message"`
	ExistingPath string `json:"existing_path"`
}

type changeJSON struct {
	Path string  `json:"path"`
	Hash *string `json:"hash"` // null = deleted
	Seq  int64   `json:"seq"`
}

type changesBody struct {
	Changes []changeJSON `json:"changes"`
	Next    int64        `json:"next"`
	More    bool         `json:"more"`
	Epoch   string       `json:"epoch"`
}

type putBody struct {
	Path string `json:"path"`
	Hash string `json:"hash"`
	Seq  int64  `json:"seq"`
}

type deleteBody struct {
	Path string `json:"path"`
	Seq  int64  `json:"seq"`
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v) // the status is already sent; nothing useful to do on error
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errorBody{Error: code, Message: message})
}

func writeConflict(w http.ResponseWriter, conflict *store.ConflictError) {
	writeJSON(w, http.StatusPreconditionFailed, conflictBody{
		Error:       "conflict",
		Message:     "the file on the server does not match the precondition",
		CurrentHash: conflict.CurrentHash,
		Seq:         conflict.Seq,
	})
}
