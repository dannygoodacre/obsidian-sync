package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Every request gets exactly one log line with its real status, auth failures and router errors
// included, and the token never reaches the log (AT16).
func TestRequestLog(t *testing.T) { // AT16
	srv := newTestServer(t)
	logs := captureLog(t)
	const wrongToken = "wrong-token-that-must-not-be-logged"
	hello := hashOf("hello")

	for _, tc := range []struct {
		name, method, path, body string
		headers                  []string
		status                   int
		want                     []string // substrings of the log line
		notWant                  []string
	}{
		{"201 PUT with device ID", "PUT", "/v1/files/my%20note.md", "hello",
			[]string{"If-None-Match", "*", "X-Device-Id", "phone-1"}, http.StatusCreated,
			[]string{"method=PUT", `path="/v1/files/my note.md"`, "status=201", "duration_ms=", "device=phone-1"}, nil},
		// The query string is not logged.
		{"200 GET without device ID", "GET", "/v1/changes?since=0&limit=7", "",
			[]string{"X-Device-Id", ""}, http.StatusOK,
			[]string{"method=GET", "path=/v1/changes ", "status=200", "duration_ms="}, []string{"device=", "since", "limit"}},
		// The blob handler writes its body without calling WriteHeader: an implicit 200.
		{"implicit 200", "GET", "/v1/blobs/" + hello, "", nil, http.StatusOK,
			[]string{"method=GET", "path=/v1/blobs/" + hello, "status=200"}, nil},
		{"401 wrong token", "GET", "/v1/changes", "",
			[]string{"Authorization", "Bearer " + wrongToken}, http.StatusUnauthorized,
			[]string{"method=GET", "path=/v1/changes", "status=401"}, nil},
		{"router 405", "POST", "/v1/files/a.md", "", nil, http.StatusMethodNotAllowed,
			[]string{"method=POST", "path=/v1/files/a.md", "status=405"}, nil},
		{"router 404 outside /v1", "GET", "/nope", "", nil, http.StatusNotFound,
			[]string{"path=/nope", "status=404"}, nil},
		// Only a valid device ID is logged, so a client without a token can't write huge lines.
		{"invalid device ID not logged", "GET", "/v1/changes", "",
			[]string{"Authorization", "", "X-Device-Id", strings.Repeat("x", 100000)}, http.StatusUnauthorized,
			[]string{"status=401"}, []string{"device=", "xxxx"}},
		{"413", "PUT", "/v1/files/big.md", strings.Repeat("x", 2000),
			[]string{"If-None-Match", "*"}, http.StatusRequestEntityTooLarge,
			[]string{"method=PUT", "path=/v1/files/big.md", "status=413", "device=test"}, nil},
	} {
		logs.Reset()
		resp, body := call(t, srv, tc.method, tc.path, tc.body, tc.headers...)
		if resp.StatusCode != tc.status {
			t.Fatalf("%s: status %d, want %d (body %s)", tc.name, resp.StatusCode, tc.status, body)
		}
		out := logs.String()
		if n := strings.Count(out, "\n"); n != 1 || !strings.Contains(out, "INFO request ") {
			t.Errorf("%s: got %d log lines, want one request line:\n%s", tc.name, n, out)
			continue
		}
		for _, s := range tc.want {
			if !strings.Contains(out, s) {
				t.Errorf("%s: log line %q does not contain %q", tc.name, out, s)
			}
		}
		for _, s := range append(tc.notWant, testToken, wrongToken, "Bearer") {
			if strings.Contains(out, s) {
				t.Errorf("%s: log line %q contains %q", tc.name, out, s)
			}
		}
		// The status wrapper must not hide the real writer from MaxBytesReader, which is what
		// stops the server reading the rest of an oversized body and closes the connection.
		if tc.status == http.StatusRequestEntityTooLarge && !resp.Close {
			t.Errorf("%s: response has no Connection: close", tc.name)
		}
	}
}

// A handler that panics still gets its request line, as a 500.
func TestRequestLog_Panic(t *testing.T) { // AT16
	logs := captureLog(t)
	h := logRequests(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }))

	func() {
		defer func() { _ = recover() }()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("GET", "/v1/changes", nil))
	}()
	if out := logs.String(); !strings.Contains(out, "INFO request ") || !strings.Contains(out, "status=500") {
		t.Errorf("log %q, want a request line with status=500", out)
	}
}
