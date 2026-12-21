package api

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"

	"obsidian-sync/internal/store"
)

// GET /healthz -> 200 "ok", or 503 if the store's Ping fails.
func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")

	if err := s.store.Ping(r.Context()); err != nil {
		slog.Error("healthz: ping failed", "err", err)

		writeError(w, http.StatusServiceUnavailable, "unavailable", "database not responding")

		return
	}

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")

	w.WriteHeader(http.StatusOK)

	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte("ok"))
	}
}

// GET /v1/changes?since={seq}&limit={n}
func (s *Server) handleChanges(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()

	var since int64
	if v := q.Get("since"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			writeError(w, http.StatusBadRequest, "bad_request", "since must be a non-negative integer")
			return
		}
		since = n
	}

	limit := 500
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > 1000 {
			writeError(w, http.StatusBadRequest, "bad_request", "limit must be an integer from 1 to 1000")
			return
		}
		limit = n
	}

	changes, next, more, epoch, err := s.store.Changes(r.Context(), since, limit)
	if err != nil {
		slog.Error("changes", "since", since, "limit", limit, "err", err)
		writeError(w, http.StatusInternalServerError, "internal", "internal error")
		return
	}

	changesJSON := make([]changeJSON, 0, len(changes))
	for _, c := range changes {
		changesJSON = append(changesJSON, changeJSON{Path: c.Path, Hash: c.Hash, Seq: c.Seq})
	}

	writeJSON(w, http.StatusOK, changesBody{Changes: changesJSON, Next: next, More: more, Epoch: epoch})
}

// GET /v1/blobs/{hash}
func (s *Server) handleGetBlob(w http.ResponseWriter, r *http.Request) {
	hash := r.PathValue("hash")

	data, err := s.store.GetBlob(r.Context(), hash)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	if err != nil {
		slog.Error("getBlob", "hash", hash, "err", err)
		writeError(w, http.StatusInternalServerError, "internal", "internal error")
		return
	}

	w.Header().Set("ETag", `"`+hash+`"`)
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("Content-Type", "application/octet-stream")

	if _, err = w.Write(data); err != nil {
		slog.Error("write blob", "hash", hash, "err", err)
	}
}

// PUT /v1/files/{path...}
func (s *Server) handlePut(w http.ResponseWriter, r *http.Request) {
	path, err := normalizePath(r.PathValue("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_path", err.Error())
		return
	}

	device, ok := deviceID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "bad_request", "X-Device-Id must be 1 to 64 printable ASCII characters with no spaces")
		return
	}

	pre, err := parsePutPrecondition(r.Header)
	if errors.Is(err, errPreconditionRequired) {
		writeError(w, http.StatusPreconditionRequired, "precondition_required", "If-Match or If-None-Match is required")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}

	// Storing part of a file as the whole file would lose the rest of the note.
	if len(r.Header.Values("Content-Range")) > 0 {
		writeError(w, http.StatusBadRequest, "bad_request", "partial uploads (Content-Range) are not supported")
		return
	}

	data, err := io.ReadAll(http.MaxBytesReader(realWriter(w), r.Body, s.maxBytes))
	if _, ok := errors.AsType[*http.MaxBytesError](err); ok {
		writeError(w, http.StatusRequestEntityTooLarge, "too_large", fmt.Sprintf("body is larger than %d bytes", s.maxBytes))
		return
	}
	if err != nil {
		// data holds only part of the file here: storing it would replace a good note with a truncated one.
		writeError(w, http.StatusBadRequest, "bad_request", "could not read the whole body")
		return
	}

	result, err := s.store.Put(r.Context(), path, device, data, pre)
	if conflict, ok := errors.AsType[*store.ConflictError](err); ok {
		writeConflict(w, conflict)
		return
	}
	if collision, ok := errors.AsType[*store.CaseCollisionError](err); ok { // I7
		writeJSON(w, http.StatusConflict, existingPathBody{
			Error:        "case_collision",
			Message:      "another file's path differs only by case",
			ExistingPath: collision.ExistingPath,
		})
		return
	}
	if pc, ok := errors.AsType[*store.PathConflictError](err); ok { // I9
		writeJSON(w, http.StatusConflict, existingPathBody{
			Error:        "path_conflict",
			Message:      "another file's path would be a folder of this one, or this path a folder of it",
			ExistingPath: pc.ExistingPath,
		})
		return
	}
	if err != nil {
		slog.Error("put", "path", path, "err", err)
		writeError(w, http.StatusInternalServerError, "internal", "internal error")
		return
	}

	w.Header().Set("ETag", `"`+result.Hash+`"`)
	// AT14: a create retry is a 412, so a successful If-None-Match write is always a create.
	status := http.StatusOK
	if pre.MustNotExist {
		status = http.StatusCreated
	}
	writeJSON(w, status, putBody{Path: result.Path, Hash: result.Hash, Seq: result.Seq})
}

// DELETE /v1/files/{path...}
func (s *Server) handleDelete(w http.ResponseWriter, r *http.Request) {
	path, err := normalizePath(r.PathValue("path"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_path", err.Error())
		return
	}

	device, ok := deviceID(r)
	if !ok {
		writeError(w, http.StatusBadRequest, "bad_request", "X-Device-Id must be 1 to 64 printable ASCII characters with no spaces")
		return
	}

	baseHash, err := parseDeletePrecondition(r.Header)
	if errors.Is(err, errPreconditionRequired) {
		writeError(w, http.StatusPreconditionRequired, "precondition_required", "If-Match is required")
		return
	}
	if err != nil {
		writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}

	seq, err := s.store.Delete(r.Context(), path, device, baseHash)
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "not found")
		return
	}
	// Another device changed the file since this client last saw it: deleting it would lose that edit.
	if conflict, ok := errors.AsType[*store.ConflictError](err); ok {
		writeConflict(w, conflict)
		return
	}
	if err != nil {
		slog.Error("delete", "path", path, "err", err)
		writeError(w, http.StatusInternalServerError, "internal", "internal error")
		return
	}

	writeJSON(w, http.StatusOK, deleteBody{Path: path, Seq: seq})
}
