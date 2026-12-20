package api

import (
	"bufio"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

// The router's own 404 and 405 use the same JSON error body as the handlers, inside and outside /v1/.
func TestRouterErrors(t *testing.T) {
	srv := newTestServer(t)

	for _, tc := range []struct {
		method, path string
		status       int
		code, allow  string
	}{
		{"POST", "/v1/files/a.md", http.StatusMethodNotAllowed, "method_not_allowed", "PUT"},
		{"GET", "/v1/nope", http.StatusNotFound, "not_found", ""},
		{"GET", "/nope", http.StatusNotFound, "not_found", ""},
		{"POST", "/healthz", http.StatusMethodNotAllowed, "method_not_allowed", "GET"},
	} {
		resp, body := call(t, srv, tc.method, tc.path, "")
		if resp.StatusCode != tc.status {
			t.Errorf("%s %s: status %d, want %d (body %s)", tc.method, tc.path, resp.StatusCode, tc.status, body)
		}
		if ct := resp.Header.Get("Content-Type"); ct != "application/json" {
			t.Errorf("%s %s: Content-Type %q, want application/json", tc.method, tc.path, ct)
		}
		var got errorBody
		if err := json.Unmarshal([]byte(body), &got); err != nil || got.Error != tc.code || got.Message == "" {
			t.Errorf("%s %s: body %s, want error %q with a message", tc.method, tc.path, body, tc.code)
		}
		// HTTP requires Allow on a 405, so the client can see which methods the route takes.
		if allow := resp.Header.Get("Allow"); !strings.Contains(allow, tc.allow) || (tc.allow != "") != (allow != "") {
			t.Errorf("%s %s: Allow %q, want it to list %q", tc.method, tc.path, allow, tc.allow)
		}
	}
}

// Auth runs before routing under /v1/, so an unknown route doesn't reveal itself without a token.
func TestRouterErrors_AuthFirst(t *testing.T) { // AT11
	srv := newTestServer(t)

	for _, req := range [][2]string{{"GET", "/v1/nope"}, {"POST", "/v1/files/a.md"}} {
		resp, body := call(t, srv, req[0], req[1], "", "Authorization", "")
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("%s %s without token: status %d, want 401 (body %s)", req[0], req[1], resp.StatusCode, body)
		}
	}
}

// Responses the router doesn't turn into errors are passed through untouched.
func TestRouterErrors_PassThrough(t *testing.T) {
	srv := newTestServer(t)

	resp, body := call(t, srv, "HEAD", "/healthz", "", "Authorization", "")
	if resp.StatusCode != http.StatusOK || body != "" || !strings.HasPrefix(resp.Header.Get("Content-Type"), "text/plain") {
		t.Errorf("HEAD /healthz = %d %q %q, want 200 text/plain with no body", resp.StatusCode, resp.Header.Get("Content-Type"), body)
	}

	// Dot and empty segments get a redirect, not an error, whether or not a route matches.
	noFollow := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for _, req := range [][2]string{{"PUT", "/v1/files/a/../b.md"}, {"GET", "/v1/x/../nope"}, {"GET", "/x//y"}} {
		r, err := http.NewRequest(req[0], srv.URL+req[1], nil)
		if err != nil {
			t.Fatal(err)
		}
		r.Header.Set("Authorization", "Bearer "+testToken)
		resp, err := noFollow.Do(r)
		if err != nil {
			t.Fatalf("%s %s: %v", req[0], req[1], err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") == "" {
			t.Errorf("%s %s: status %d Location %q, want 307 with a Location", req[0], req[1], resp.StatusCode, resp.Header.Get("Location"))
		}
	}
}

// The wrapper must not skip ServeMux's own request checks: "GET *" is a 400, not a redirect.
func TestRouterErrors_AsteriskRequest(t *testing.T) {
	srv := newTestServer(t)
	conn, err := net.Dial("tcp", srv.Listener.Addr().String())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(conn, "GET * HTTP/1.1\r\nHost: test\r\n\r\n"); err != nil {
		t.Fatalf("write: %v", err)
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Errorf("GET *: status %d, want 400", resp.StatusCode)
	}
}
