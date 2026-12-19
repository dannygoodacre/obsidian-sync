package api

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"obsidian-sync/internal/store"
)

const testToken = "test-token-0123456789abcdef0123456789abcdef"

// newTestServer runs the real handler against a real store in a temp dir.
func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	st, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	srv := httptest.NewServer(New(st, testToken, 1024).Handler()) // 1 KiB cap, so 413 is easy to test
	t.Cleanup(srv.Close)
	return srv
}

// call sends a request with a valid token and device ID unless overridden in headers.
// Pass a header with an empty value to remove it, e.g. "Authorization", "".
func call(t *testing.T, srv *httptest.Server, method, path, body string, headers ...string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+testToken)
	req.Header.Set("X-Device-Id", "test")
	for i := 0; i+1 < len(headers); i += 2 {
		if headers[i+1] == "" {
			req.Header.Del(headers[i])
		} else {
			req.Header.Set(headers[i], headers[i+1])
		}
	}

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return resp, string(b)
}

func TestAuth(t *testing.T) { // AT11
	srv := newTestServer(t)

	for _, auth := range []string{"", "Bearer wrong", "Bearer " + testToken + "x", testToken} {
		resp, body := call(t, srv, "GET", "/v1/changes", "", "Authorization", auth)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("Authorization %q: status %d, want 401 (body %s)", auth, resp.StatusCode, body)
		}
	}
}

func TestHealthz(t *testing.T) {
	srv := newTestServer(t)

	resp, body := call(t, srv, "GET", "/healthz", "", "Authorization", "") // no token needed
	if resp.StatusCode != http.StatusOK || body != "ok" {
		t.Errorf("GET /healthz = %d %q, want 200 \"ok\"", resp.StatusCode, body)
	}
}

func TestChanges_HTTP(t *testing.T) {
	srv := newTestServer(t)

	resp, body := call(t, srv, "GET", "/v1/changes", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("empty DB: status %d, want 200 (body %s)", resp.StatusCode, body)
	}
	if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	if want := `{"changes":[],"next":0,"more":false}` + "\n"; body != want {
		t.Errorf("empty DB: body %q, want %q", body, want)
	}

	// shortcut: only the 400 paths; add a "returns changes" case once PUT works over HTTP.
	for _, q := range []string{"since=abc", "since=-1", "limit=0", "limit=1001", "limit=x"} {
		resp, body := call(t, srv, "GET", "/v1/changes?"+q, "")
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(body, `"error":"bad_request"`) {
			t.Errorf("?%s: %d %s, want 400 bad_request", q, resp.StatusCode, body)
		}
	}
}

func TestGetBlob_HTTP(t *testing.T) {
	t.Skip("TODO(#6): after a PUT, GET /v1/blobs/{hash} -> 200 + bytes + ETag; unknown hash -> 404 not_found")
}

func TestPut_HTTP_CreateUpdate(t *testing.T) {
	t.Skip("TODO(#9): If-None-Match: * -> 200 seq 1; If-Match: \"<hash>\" -> 200 seq 2")
}

func TestPut_HTTP_Conflict(t *testing.T) {
	t.Skip("TODO(#9): stale If-Match -> 412, body has current_hash")
}

func TestPut_HTTP_PreconditionRequired(t *testing.T) {
	t.Skip("TODO(#9): no If-Match and no If-None-Match -> 428 precondition_required")
}

func TestPut_HTTP_MissingDeviceID(t *testing.T) {
	t.Skip("TODO(#9): no X-Device-Id -> 400")
}

func TestPut_HTTP_TooLarge(t *testing.T) {
	t.Skip("TODO(#9): body over the 1 KiB test cap -> 413 too_large")
}

func TestPut_HTTP_InvalidPath(t *testing.T) {
	t.Skip("TODO(#9): PUT /v1/files/.obsidian/app.json -> 400 invalid_path")
}

func TestPut_HTTP_CaseCollision(t *testing.T) {
	t.Skip("TODO(#9): PUT Note.md, then PUT note.md with If-None-Match: * -> 409 case_collision")
}

func TestPut_HTTP_NFDPath(t *testing.T) {
	t.Skip("TODO(#9): PUT NFD café.md, then If-Match on the NFC form hits the same file")
}

func TestDelete_HTTP(t *testing.T) {
	t.Skip("TODO(#10): DELETE with matching If-Match -> 200; unknown path -> 404; stale -> 412")
}
