// Package api is the HTTP layer. It translates HTTP requests to store calls and back.
package api

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"strings"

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
func (s *Server) Handler() http.Handler {
	v1 := http.NewServeMux()
	v1.HandleFunc("GET /v1/changes", s.handleChanges)
	v1.HandleFunc("GET /v1/blobs/{hash}", s.handleGetBlob)
	v1.HandleFunc("PUT /v1/files/{path...}", s.handlePut)
	v1.HandleFunc("DELETE /v1/files/{path...}", s.handleDelete)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.Handle("/v1/", s.requireAuth(v1))
	return mux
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

type caseCollisionBody struct {
	Error        string `json:"error"` // always "case_collision"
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

func notImplemented(w http.ResponseWriter) {
	writeError(w, http.StatusNotImplemented, "not_implemented", "not implemented yet")
}
