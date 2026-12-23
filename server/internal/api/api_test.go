package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"syncd/internal/store"

	_ "modernc.org/sqlite"
)

const testToken = "test-token-0123456789abcdef0123456789abcdef"

// newTestServer runs the real handler against a real store in a temp dir.
func newTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv, _ := newTestServerAndStore(t)
	return srv
}

func newTestServerAndStore(t *testing.T) (*httptest.Server, *store.Store) {
	t.Helper()
	return newTestServerAt(t, filepath.Join(t.TempDir(), "test.db"))
}

func newTestServerAt(t *testing.T, dbPath string) (*httptest.Server, *store.Store) {
	t.Helper()
	st, err := store.Open(context.Background(), dbPath)
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	srv := httptest.NewServer(New(st, testToken, 1024).Handler()) // 1 KiB cap, so 413 is easy to test
	t.Cleanup(srv.Close)
	return srv, st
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

// put sends a PUT that must return exactly wantStatus (201 for a create, 200 otherwise: I6), and checks the hash and ETag against the content.
func put(t *testing.T, srv *httptest.Server, wantStatus int, path, content string, headers ...string) putBody {
	t.Helper()
	resp, body := call(t, srv, "PUT", "/v1/files/"+path, content, headers...)
	if resp.StatusCode != wantStatus {
		t.Fatalf("PUT %s: %d %s, want %d", path, resp.StatusCode, body, wantStatus)
	}
	var got putBody
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("PUT %s: body %s: %v", path, body, err)
	}
	if want := hashOf(content); got.Hash != want || resp.Header.Get("ETag") != quote(want) {
		t.Errorf("PUT %s: hash %s, ETag %s, want %s", path, got.Hash, resp.Header.Get("ETag"), want)
	}
	return got
}

// del sends a DELETE that must succeed.
func del(t *testing.T, srv *httptest.Server, path, baseHash string) deleteBody {
	t.Helper()
	resp, body := call(t, srv, "DELETE", "/v1/files/"+path, "", "If-Match", quote(baseHash))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE %s: %d %s, want 200", path, resp.StatusCode, body)
	}
	var got deleteBody
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("DELETE %s: body %s: %v", path, body, err)
	}
	return got
}

// feed returns the whole change feed. If it is the same before and after a request, the request
// wrote nothing: every write takes a new seq (I1).
func feed(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	resp, body := call(t, srv, "GET", "/v1/changes", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/changes: %d %s, want 200", resp.StatusCode, body)
	}
	return withoutEpoch(body)
}

var epochField = regexp.MustCompile(`,"epoch":"[0-9a-f]{32}"`)

// withoutEpoch drops the random epoch so a body can be compared with a fixed string.
func withoutEpoch(body string) string { return epochField.ReplaceAllString(body, "") }

// wantError checks the status and error code, that there is a message, and that the feed is still
// what it was before the request. It returns the decoded body.
func wantError(t *testing.T, srv *httptest.Server, feedBefore string, resp *http.Response, body string, status int, code string) map[string]any {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatalf("body %q: %v", body, err)
	}
	message, _ := got["message"].(string)
	if resp.StatusCode != status || got["error"] != code || message == "" {
		t.Errorf("got %d %s, want %d %s with a message", resp.StatusCode, body, status, code)
	}
	if after := feed(t, srv); after != feedBefore {
		t.Errorf("rejected write changed the feed:\nbefore %safter  %s", feedBefore, after)
	}
	return got
}

func hashOf(content string) string {
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func quote(hash string) string { return `"` + hash + `"` }

// captureLog redirects the default logger, which slog also writes to, until the test ends.
func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var logs bytes.Buffer
	log.SetOutput(&logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return &logs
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
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("200 Cache-Control = %q, want no-store", got)
	}
}

func TestHealthz_Unavailable(t *testing.T) {
	srv, st := newTestServerAndStore(t)
	logs := captureLog(t)
	_ = st.Close() // Ping now fails

	resp, body := call(t, srv, "GET", "/healthz", "", "Authorization", "")
	if want := `{"error":"unavailable","message":"database not responding"}` + "\n"; resp.StatusCode != http.StatusServiceUnavailable || body != want {
		t.Errorf("got %d %s, want 503 %s", resp.StatusCode, body, want)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-store" {
		t.Errorf("503 Cache-Control = %q, want no-store", got)
	}
	if !strings.Contains(logs.String(), "database is closed") {
		t.Errorf("log %q does not contain the cause", logs)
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
	if want := `{"changes":[],"next":0,"more":false}` + "\n"; withoutEpoch(body) != want {
		t.Errorf("empty DB: body %q, want %q", body, want)
	}

	// TestPut_HTTP_CreateUpdate covers a feed with changes in it.
	for _, q := range []string{"since=abc", "since=-1", "limit=0", "limit=1001", "limit=x"} {
		resp, body := call(t, srv, "GET", "/v1/changes?"+q, "")
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(body, `"error":"bad_request"`) {
			t.Errorf("?%s: %d %s, want 400 bad_request", q, resp.StatusCode, body)
		}
	}
}

// AT9: paging with a small limit, a tombstone inside a page, and a since past the latest seq.
func TestChanges_HTTP_Paging(t *testing.T) { // AT9
	srv := newTestServer(t)
	// The feed has one row per path, at that path's latest seq. After these writes it is
	// a.md 1, c.md 3, d.md 4, b.md 5 (a tombstone), e.md 6.
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")   // seq 1
	put(t, srv, http.StatusCreated, "b.md", "two", "If-None-Match", "*")   // seq 2, superseded by the delete
	put(t, srv, http.StatusCreated, "c.md", "three", "If-None-Match", "*") // seq 3
	put(t, srv, http.StatusCreated, "d.md", "four", "If-None-Match", "*")  // seq 4
	del(t, srv, "b.md", hashOf("two"))                                     // seq 5, a tombstone
	put(t, srv, http.StatusCreated, "e.md", "five", "If-None-Match", "*")  // seq 6

	type row struct {
		Path string  `json:"path"`
		Hash *string `json:"hash"`
		Seq  int64   `json:"seq"`
	}
	type page struct {
		Changes []row `json:"changes"`
		Next    int64 `json:"next"`
		More    bool  `json:"more"`
	}

	// Each page starts from the previous page's next, so every row is returned once.
	pages := []struct {
		since int64
		seqs  []int64
		next  int64
		more  bool
	}{
		{0, []int64{1, 3}, 3, true},
		{3, []int64{4, 5}, 5, true},
		{5, []int64{6}, 6, false},
	}
	var since int64
	var all []row
	for _, want := range pages {
		if since != want.since {
			t.Fatalf("test bug: since %d, want %d", since, want.since)
		}
		resp, body := call(t, srv, "GET", fmt.Sprintf("/v1/changes?since=%d&limit=2", since), "")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("since %d: %d %s, want 200", since, resp.StatusCode, body)
		}
		var got page
		if err := json.Unmarshal([]byte(body), &got); err != nil {
			t.Fatalf("since %d: body %s: %v", since, body, err)
		}
		if len(got.Changes) != len(want.seqs) {
			t.Fatalf("since %d: %d rows, want %d (body %s)", since, len(got.Changes), len(want.seqs), body)
		}
		for i, c := range got.Changes {
			if c.Seq != want.seqs[i] {
				t.Errorf("since %d: row %d seq %d, want %d", since, i, c.Seq, want.seqs[i])
			}
		}
		if got.Next != want.next || got.More != want.more {
			t.Errorf("since %d: next %d more %v, want next %d more %v", since, got.Next, got.More, want.next, want.more)
		}
		all = append(all, got.Changes...)
		since = got.Next
	}

	if len(all) != 5 {
		t.Fatalf("paged %d rows, want 5", len(all))
	}
	if want := (row{Path: "b.md", Hash: nil, Seq: 5}); all[3] != want {
		t.Errorf("row 4 = %+v, want the tombstone %+v", all[3], want)
	}

	// A since at or past the latest seq returns nothing. next is the latest seq, so a cursor from before
	// a restore gets next < since (AT20).
	for _, s := range []int64{6, 99} {
		resp, body := call(t, srv, "GET", fmt.Sprintf("/v1/changes?since=%d&limit=2", s), "")
		if want := `{"changes":[],"next":6,"more":false}` + "\n"; resp.StatusCode != http.StatusOK || withoutEpoch(body) != want {
			t.Errorf("since %d: %d %s, want 200 %s", s, resp.StatusCode, body, want)
		}
	}
}

// Rows are inserted with SQL, not over HTTP: 1001 PUTs would be slow and the limit is a property of the read.
func TestChanges_HTTP_Limit(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")
	srv, _ := newTestServerAt(t, dbPath)
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 1001)
		INSERT INTO files (path, hash, seq, device, updated) SELECT 'f' || i || '.md', NULL, i, 'test', 0 FROM n`); err != nil {
		t.Fatalf("seed rows: %v", err)
	}

	for _, tt := range []struct {
		query string
		rows  int
		next  int64
	}{
		{"", 500, 500},              // the default
		{"?limit=1000", 1000, 1000}, // the maximum is accepted
	} {
		t.Run("limit"+tt.query, func(t *testing.T) {
			resp, body := call(t, srv, "GET", "/v1/changes"+tt.query, "")
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status %d, want 200 (body %.200s)", resp.StatusCode, body)
			}
			var got changesBody
			if err := json.Unmarshal([]byte(body), &got); err != nil {
				t.Fatalf("body: %v", err)
			}
			if len(got.Changes) != tt.rows || got.Next != tt.next || !got.More {
				t.Errorf("%d rows, next %d, more %v, want %d rows, next %d, more true", len(got.Changes), got.Next, got.More, tt.rows, tt.next)
			}
		})
	}
}

// Only writes need a device ID.
func TestGet_HTTP_NoDeviceID(t *testing.T) {
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")

	for _, path := range []string{"/v1/changes", "/v1/blobs/" + hashOf("one")} {
		resp, body := call(t, srv, "GET", path, "", "X-Device-Id", "")
		if resp.StatusCode != http.StatusOK {
			t.Errorf("GET %s without X-Device-Id: %d %s, want 200", path, resp.StatusCode, body)
		}
	}
}

func TestGet_HTTP_StoreError(t *testing.T) {
	for _, path := range []string{"/v1/changes", "/v1/blobs/" + hashOf("one")} {
		t.Run(path, func(t *testing.T) {
			srv, st := newTestServerAndStore(t)
			logs := captureLog(t)
			_ = st.Close() // every later store call fails

			resp, body := call(t, srv, "GET", path, "")
			if want := `{"error":"internal","message":"internal error"}` + "\n"; resp.StatusCode != http.StatusInternalServerError || body != want {
				t.Errorf("got %d %s, want 500 %s", resp.StatusCode, body, want)
			}
			if !strings.Contains(logs.String(), "database is closed") {
				t.Errorf("log %q does not contain the cause", logs)
			}
		})
	}
}

func TestGetBlob_HTTP(t *testing.T) {
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one")))

	// "two" is the current content; "one" is no longer current but its blob is still served until GC removes it.
	for _, content := range []string{"two", "one"} {
		resp, body := call(t, srv, "GET", "/v1/blobs/"+hashOf(content), "")
		if resp.StatusCode != http.StatusOK || body != content {
			t.Errorf("blob of %q: %d %q, want 200 with the same bytes", content, resp.StatusCode, body)
		}
		if got := resp.Header.Get("ETag"); got != quote(hashOf(content)) {
			t.Errorf("blob of %q: ETag %s, want %s", content, got, quote(hashOf(content)))
		}
		if got, want := resp.Header.Get("Cache-Control"), "private, max-age=31536000, immutable"; got != want {
			t.Errorf("blob of %q: Cache-Control %q, want %q", content, got, want)
		}
	}

	// Neither a well-formed hash nor a malformed one may match a blob, and neither may write.
	before := feed(t, srv)
	for _, hash := range []string{hashOf("never stored"), "xyz"} {
		resp, body := call(t, srv, "GET", "/v1/blobs/"+hash, "")
		wantError(t, srv, before, resp, body, http.StatusNotFound, "not_found")
	}
}

func TestPut_HTTP_CreateUpdate(t *testing.T) { // AT1, AT2, I1
	srv := newTestServer(t)

	created := put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	if want := (putBody{Path: "a.md", Hash: hashOf("one"), Seq: 1}); created != want {
		t.Errorf("create = %+v, want %+v", created, want)
	}
	if got, want := feed(t, srv), `{"changes":[{"path":"a.md","hash":"`+hashOf("one")+`","seq":1}],"next":1,"more":false}`+"\n"; got != want {
		t.Errorf("feed after create = %s, want %s", got, want)
	}

	updated := put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(created.Hash))
	if want := (putBody{Path: "a.md", Hash: hashOf("two"), Seq: 2}); updated != want {
		t.Errorf("update = %+v, want %+v", updated, want)
	}
}

func TestPut_HTTP_Conflict(t *testing.T) { // AT3, I5
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one")))
	put(t, srv, http.StatusCreated, "gone.md", "x", "If-None-Match", "*") // seq 3
	del(t, srv, "gone.md", hashOf("x"))                                   // seq 4, a tombstone
	before := feed(t, srv)

	tests := []struct {
		name, path, header, value string
		wantHash                  any
		wantSeq                   float64
	}{
		{"stale If-Match", "a.md", "If-Match", quote(hashOf("one")), hashOf("two"), 2},
		{"create over a live file", "a.md", "If-None-Match", "*", hashOf("two"), 2},
		{"update of a missing file", "new.md", "If-Match", quote(hashOf("one")), nil, 0},
		{"update of a deleted file", "gone.md", "If-Match", quote(hashOf("x")), nil, 4},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := call(t, srv, "PUT", "/v1/files/"+tt.path, "three", tt.header, tt.value)
			got := wantError(t, srv, before, resp, body, http.StatusPreconditionFailed, "conflict")
			hash, sent := got["current_hash"]
			if !sent || hash != tt.wantHash || got["seq"] != tt.wantSeq {
				t.Errorf("body %s, want current_hash %v and seq %v", body, tt.wantHash, tt.wantSeq)
			}
		})
	}
}

func TestPut_HTTP_IdempotentRetry(t *testing.T) { // AT4, I6
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	want := put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one")))
	before := feed(t, srv)

	if got := put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one"))); got != want {
		t.Errorf("retry = %+v, want %+v", got, want)
	}
	if after := feed(t, srv); after != before {
		t.Errorf("retry changed the feed:\nbefore %safter  %s", before, after)
	}
}

func TestPut_HTTP_CreateRetry(t *testing.T) { // AT14, I6
	srv := newTestServer(t)
	created := put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	before := feed(t, srv)

	resp, body := call(t, srv, "PUT", "/v1/files/a.md", "one", "If-None-Match", "*")
	got := wantError(t, srv, before, resp, body, http.StatusPreconditionFailed, "conflict")
	if got["current_hash"] != created.Hash || got["seq"] != float64(created.Seq) {
		t.Errorf("body %s, want current_hash %s and seq %d", body, created.Hash, created.Seq)
	}
}

func TestPut_HTTP_Recreate(t *testing.T) { // AT6, I5, I6
	srv, st := newTestServerAndStore(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	if _, err := st.Delete(context.Background(), "a.md", "test", hashOf("one")); err != nil {
		t.Fatalf("Delete: %v", err)
	}

	if got := put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*"); got.Seq != 3 {
		t.Errorf("recreate seq = %d, want 3", got.Seq)
	}
}

func TestPut_HTTP_PreconditionRequired(t *testing.T) {
	srv := newTestServer(t)
	before := feed(t, srv)

	resp, body := call(t, srv, "PUT", "/v1/files/a.md", "one")
	wantError(t, srv, before, resp, body, http.StatusPreconditionRequired, "precondition_required")
}

func TestPut_HTTP_BadPrecondition(t *testing.T) {
	srv := newTestServer(t)
	hash := put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*").Hash
	before := feed(t, srv)

	for _, headers := range [][]string{
		{"If-Match", quote(hash), "If-None-Match", "*"},
		{"If-Match", hash},
		{"If-Match", "W/" + quote(hash)},
		{"If-None-Match", quote(hash)},
	} {
		t.Run(strings.Join(headers, " "), func(t *testing.T) {
			resp, body := call(t, srv, "PUT", "/v1/files/a.md", "two", headers...)
			wantError(t, srv, before, resp, body, http.StatusBadRequest, "bad_request")
		})
	}
}

func TestPut_HTTP_MissingDeviceID(t *testing.T) {
	srv := newTestServer(t)
	before := feed(t, srv)

	for _, id := range []string{"", strings.Repeat("x", 65), "my phone", "téléphone"} {
		t.Run(id, func(t *testing.T) {
			resp, body := call(t, srv, "PUT", "/v1/files/a.md", "one", "If-None-Match", "*", "X-Device-Id", id)
			wantError(t, srv, before, resp, body, http.StatusBadRequest, "bad_request")
		})
	}

	t.Run("sent twice", func(t *testing.T) {
		h := http.Header{"X-Device-Id": {"phone", "laptop"}}
		if id, ok := deviceID(&http.Request{Header: h}); ok {
			t.Errorf("deviceID accepted %v as %q", h, id)
		}
	})

	// Both ends of the allowed range, at the maximum length.
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*", "X-Device-Id", "!"+strings.Repeat("~", 63))
}

func TestPut_HTTP_TooLarge(t *testing.T) {
	srv := newTestServer(t)

	put(t, srv, http.StatusCreated, "max.md", strings.Repeat("x", 1024), "If-None-Match", "*") // exactly the cap is allowed
	before := feed(t, srv)

	resp, body := call(t, srv, "PUT", "/v1/files/over.md", strings.Repeat("x", 1025), "If-None-Match", "*")
	wantError(t, srv, before, resp, body, http.StatusRequestEntityTooLarge, "too_large")
}

func TestPut_HTTP_EmptyBody(t *testing.T) {
	srv := newTestServer(t)

	got := put(t, srv, http.StatusCreated, "empty.md", "", "If-None-Match", "*")
	if want := "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"; got.Hash != want {
		t.Errorf("hash = %s, want %s", got.Hash, want)
	}
}

// A part of a file must never replace the whole file.
func TestPut_HTTP_ContentRange(t *testing.T) {
	srv := newTestServer(t)
	hash := put(t, srv, http.StatusCreated, "a.md", "the whole note", "If-None-Match", "*").Hash
	before := feed(t, srv)

	resp, body := call(t, srv, "PUT", "/v1/files/a.md", "part", "If-Match", quote(hash), "Content-Range", "bytes 0-3/14")
	wantError(t, srv, before, resp, body, http.StatusBadRequest, "bad_request")
}

// A partly received body must never replace the stored file.
func TestPut_HTTP_IncompleteBody(t *testing.T) {
	srv := newTestServer(t)
	hash := put(t, srv, http.StatusCreated, "a.md", "the whole note", "If-None-Match", "*").Hash
	before := feed(t, srv)

	for _, tt := range []struct{ name, framingAndBody string }{
		{"shorter than Content-Length", "Content-Length: 100\r\n\r\npartial"},
		{"nothing after the headers", "Content-Length: 100\r\n\r\n"},
		{"no final chunk", "Transfer-Encoding: chunked\r\n\r\n7\r\npartial\r\n"},
		{"malformed chunk size", "Transfer-Encoding: chunked\r\n\r\n7\r\npartial\r\nzz\r\n"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			logs := captureLog(t)

			// A raw connection, because Go's client refuses to send a broken body.
			conn, err := net.Dial("tcp", srv.Listener.Addr().String())
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
			request := "PUT /v1/files/a.md HTTP/1.1\r\nHost: test\r\nAuthorization: Bearer " + testToken +
				"\r\nX-Device-Id: test\r\nIf-Match: " + quote(hash) + "\r\n" + tt.framingAndBody
			if _, err := io.WriteString(conn, request); err != nil {
				t.Fatalf("write: %v", err)
			}
			// Close only the sending side: the server sees a dropped upload, and the response is still readable.
			if err := conn.(*net.TCPConn).CloseWrite(); err != nil {
				t.Fatalf("close write: %v", err)
			}

			resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
			if err != nil {
				t.Fatalf("read response: %v", err)
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil {
				t.Fatalf("read body: %v", err)
			}
			wantError(t, srv, before, resp, string(body), http.StatusBadRequest, "bad_request")
			// Only AT16 request lines (this one, and the feed reads in wantError): a client or
			// network fault is not a server error, and nothing else may be logged.
			for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
				if !strings.Contains(line, " INFO request ") {
					t.Errorf("logged %q, want only request lines", line)
				}
			}
		})
	}
}

func TestPut_HTTP_InvalidPath(t *testing.T) { // AT12
	srv := newTestServer(t)
	before := feed(t, srv)

	// If the client sent %2E%2E as a literal "..", the router would redirect to /v1/x.md and
	// answer 404, so invalid_path also shows that it arrived encoded.
	for _, path := range []string{".obsidian/app.json", "%2E%2E/x.md"} {
		t.Run(path, func(t *testing.T) {
			resp, body := call(t, srv, "PUT", "/v1/files/"+path, "one", "If-None-Match", "*")
			wantError(t, srv, before, resp, body, http.StatusBadRequest, "invalid_path")
		})
	}
}

func TestPut_HTTP_CaseCollision(t *testing.T) { // AT7, I7
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "Note.md", "one", "If-None-Match", "*")
	before := feed(t, srv)

	resp, body := call(t, srv, "PUT", "/v1/files/note.md", "two", "If-None-Match", "*")
	got := wantError(t, srv, before, resp, body, http.StatusConflict, "case_collision")
	if got["existing_path"] != "Note.md" {
		t.Errorf("existing_path = %v, want Note.md", got["existing_path"])
	}
}

func TestPut_HTTP_PathConflict(t *testing.T) { // AT13, I9
	tests := []struct{ name, existing, path string }{
		{"file is a folder of the new path", "f.md", "f.md/g.md"},
		{"new path is a folder of a file", "f.md/g.md", "f.md"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			srv := newTestServer(t)
			put(t, srv, http.StatusCreated, tt.existing, "one", "If-None-Match", "*")
			before := feed(t, srv)

			resp, body := call(t, srv, "PUT", "/v1/files/"+tt.path, "two", "If-None-Match", "*")
			got := wantError(t, srv, before, resp, body, http.StatusConflict, "path_conflict")
			if got["existing_path"] != tt.existing {
				t.Errorf("existing_path = %v, want %s", got["existing_path"], tt.existing)
			}
		})
	}

	// The precondition is checked first: a 412 tells the client its view is stale, so it syncs before retrying.
	t.Run("conflict first", func(t *testing.T) {
		srv := newTestServer(t)
		put(t, srv, http.StatusCreated, "f.md", "one", "If-None-Match", "*")
		before := feed(t, srv)

		resp, body := call(t, srv, "PUT", "/v1/files/f.md/g.md", "two", "If-Match", quote(hashOf("stale")))
		wantError(t, srv, before, resp, body, http.StatusPreconditionFailed, "conflict")
	})
}

func TestPut_HTTP_NFDPath(t *testing.T) { // AT8
	srv := newTestServer(t)
	const nfd, nfc = "cafe\u0301.md", "caf\u00e9.md"

	created := put(t, srv, http.StatusCreated, nfd, "one", "If-None-Match", "*")
	if created.Path != nfc {
		t.Errorf("path = %+q, want %+q", created.Path, nfc)
	}

	put(t, srv, http.StatusOK, nfc, "two", "If-Match", quote(created.Hash))
	if got, want := feed(t, srv), `{"changes":[{"path":"`+nfc+`","hash":"`+hashOf("two")+`","seq":2}],"next":2,"more":false}`+"\n"; got != want {
		t.Errorf("feed = %s, want one row: %s", got, want)
	}
}

// Each request also fails every later check, so any swap of two neighbouring checks changes a result.
func TestPut_HTTP_ValidationOrder(t *testing.T) { // I7, I9
	dbPath := filepath.Join(t.TempDir(), "test.db")
	srv, _ := newTestServerAt(t, dbPath)
	put(t, srv, http.StatusCreated, "Note.md", "one", "If-None-Match", "*")
	// Only data that already breaks I9 (written before I9 existed) lets a write break I7 and I9 at once.
	// Put would reject this row, so it goes straight into the database.
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(`INSERT INTO files (path, hash, seq, device, updated) VALUES ('note.md/x.md', ?, 2, 'test', 0)`, hashOf("one")); err != nil {
		t.Fatalf("seed row that breaks I9: %v", err)
	}
	before := feed(t, srv)

	tooLarge := strings.Repeat("x", 1025)
	stale := quote(hashOf("stale"))
	tests := []struct {
		name, path, content string
		headers             []string
		status              int
		code                string
	}{
		{"auth", ".bad.md", tooLarge, []string{"Authorization", "", "X-Device-Id", ""}, 401, "unauthorized"},
		{"path", ".bad.md", tooLarge, []string{"X-Device-Id", ""}, 400, "invalid_path"},
		{"device", "note.md", tooLarge, []string{"X-Device-Id", ""}, 400, "bad_request"},
		{"precondition missing", "note.md", tooLarge, nil, 428, "precondition_required"},
		{"precondition malformed", "note.md", tooLarge, []string{"If-Match", "x"}, 400, "bad_request"},
		// Content-Range sits between the precondition and the body size: a bad precondition beats it, and it beats an oversized body.
		{"precondition before content-range", "note.md", tooLarge, []string{"Content-Range", "bytes 0-3/14"}, 428, "precondition_required"},
		{"precondition malformed before content-range", "note.md", tooLarge, []string{"If-Match", "x", "Content-Range", "bytes 0-3/14"}, 400, "bad_request"},
		{"content-range before size", "note.md", tooLarge, []string{"If-Match", stale, "Content-Range", "bytes 0-3/14"}, 400, "bad_request"},
		{"size", "note.md", tooLarge, []string{"If-Match", stale}, 413, "too_large"},
		{"conflict before case collision", "note.md", "two", []string{"If-Match", stale}, 412, "conflict"},
		{"case collision before path conflict", "note.md", "two", []string{"If-None-Match", "*"}, 409, "case_collision"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := call(t, srv, "PUT", "/v1/files/"+tt.path, tt.content, tt.headers...)
			wantError(t, srv, before, resp, body, tt.status, tt.code)
		})
	}
}

func TestPut_HTTP_StoreError(t *testing.T) {
	srv, st := newTestServerAndStore(t)
	logs := captureLog(t)
	_ = st.Close() // every later store call fails

	resp, body := call(t, srv, "PUT", "/v1/files/a.md", "one", "If-None-Match", "*")
	if want := `{"error":"internal","message":"internal error"}` + "\n"; resp.StatusCode != http.StatusInternalServerError || body != want {
		t.Errorf("got %d %s, want 500 %s", resp.StatusCode, body, want)
	}
	if !strings.Contains(logs.String(), "database is closed") {
		t.Errorf("log %q does not contain the cause", logs)
	}
}

func TestDelete_HTTP(t *testing.T) { // AT5, I1, I5
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one")))

	if got, want := del(t, srv, "a.md", hashOf("two")), (deleteBody{Path: "a.md", Seq: 3}); got != want {
		t.Errorf("delete = %+v, want %+v", got, want)
	}
	if got, want := feed(t, srv), `{"changes":[{"path":"a.md","hash":null,"seq":3}],"next":3,"more":false}`+"\n"; got != want {
		t.Errorf("feed = %s, want %s", got, want)
	}
}

// A stale delete must leave the newer content live.
func TestDelete_HTTP_Conflict(t *testing.T) {
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	put(t, srv, http.StatusOK, "a.md", "two", "If-Match", quote(hashOf("one")))
	before := feed(t, srv)

	resp, body := call(t, srv, "DELETE", "/v1/files/a.md", "", "If-Match", quote(hashOf("one")))
	got := wantError(t, srv, before, resp, body, http.StatusPreconditionFailed, "conflict")
	if got["current_hash"] != hashOf("two") || got["seq"] != 2.0 {
		t.Errorf("body %s, want current_hash %s and seq 2", body, hashOf("two"))
	}
}

func TestDelete_HTTP_NotFound(t *testing.T) {
	srv := newTestServer(t)
	hash := put(t, srv, http.StatusCreated, "Note.md", "one", "If-None-Match", "*").Hash
	before := feed(t, srv)

	// note.md never existed, even though Note.md does: paths are only compared case-insensitively on PUT (I7).
	for _, path := range []string{"unknown.md", "note.md"} {
		t.Run(path, func(t *testing.T) {
			resp, body := call(t, srv, "DELETE", "/v1/files/"+path, "", "If-Match", quote(hash))
			wantError(t, srv, before, resp, body, http.StatusNotFound, "not_found")
		})
	}
}

func TestDelete_HTTP_Tombstone(t *testing.T) { // I6
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	want := del(t, srv, "a.md", hashOf("one"))
	put(t, srv, http.StatusCreated, "b.md", "two", "If-None-Match", "*") // so the tombstone's seq is not the latest one
	before := feed(t, srv)

	for _, base := range []string{"one", "never stored"} {
		if got := del(t, srv, "a.md", hashOf(base)); got != want {
			t.Errorf("repeated delete with the hash of %q = %+v, want %+v", base, got, want)
		}
	}
	if after := feed(t, srv); after != before {
		t.Errorf("repeated delete changed the feed:\nbefore %safter  %s", before, after)
	}
}

func TestDelete_HTTP_NFDPath(t *testing.T) { // AT8
	srv := newTestServer(t)
	const nfd, nfc = "cafe\u0301.md", "caf\u00e9.md"
	put(t, srv, http.StatusCreated, nfc, "one", "If-None-Match", "*")

	if got := del(t, srv, nfd, hashOf("one")); got.Path != nfc {
		t.Errorf("path = %+q, want %+q", got.Path, nfc)
	}
}

func TestDelete_HTTP_CaseOnlyRename(t *testing.T) { // I7
	srv := newTestServer(t)
	put(t, srv, http.StatusCreated, "Note.md", "one", "If-None-Match", "*")
	del(t, srv, "Note.md", hashOf("one"))
	put(t, srv, http.StatusCreated, "note.md", "one", "If-None-Match", "*")

	want := `{"changes":[{"path":"Note.md","hash":null,"seq":2},{"path":"note.md","hash":"` + hashOf("one") + `","seq":3}],"next":3,"more":false}` + "\n"
	if got := feed(t, srv); got != want {
		t.Errorf("feed = %s, want %s", got, want)
	}
}

// The "first"/"then" requests also fail every later check, so any swap of two neighbouring checks changes a result.
// The others have a single fault, so skipping the check for it changes the result.
func TestDelete_HTTP_Validation(t *testing.T) { // AT11, AT12
	srv := newTestServer(t)
	hash := quote(put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*").Hash)
	before := feed(t, srv)

	tests := []struct {
		name, path string
		headers    []string
		status     int
		code       string
	}{
		{"auth first", ".bad.md", []string{"Authorization", "", "X-Device-Id", ""}, 401, "unauthorized"},
		{"then path", ".bad.md", []string{"X-Device-Id", ""}, 400, "invalid_path"},
		{"then device", "a.md", []string{"X-Device-Id", ""}, 400, "bad_request"},
		{"then precondition missing", "unknown.md", nil, 428, "precondition_required"},
		{"then precondition malformed", "unknown.md", []string{"If-Match", "x"}, 400, "bad_request"},

		{"no token", "a.md", []string{"If-Match", hash, "Authorization", ""}, 401, "unauthorized"},
		{"encoded dot segment", "%2E%2E/a.md", []string{"If-Match", hash}, 400, "invalid_path"},
		{"no path", "", []string{"If-Match", hash}, 400, "invalid_path"},
		{"no device", "a.md", []string{"If-Match", hash, "X-Device-Id", ""}, 400, "bad_request"},
		{"invalid device", "a.md", []string{"If-Match", hash, "X-Device-Id", "my phone"}, 400, "bad_request"},
		{"no precondition", "a.md", nil, 428, "precondition_required"},
		{"unquoted If-Match", "a.md", []string{"If-Match", strings.Trim(hash, `"`)}, 400, "bad_request"},
		{"If-Match *", "a.md", []string{"If-Match", "*"}, 400, "bad_request"},
		{"If-None-Match", "a.md", []string{"If-None-Match", "*"}, 400, "bad_request"},
		{"both preconditions", "a.md", []string{"If-Match", hash, "If-None-Match", "*"}, 400, "bad_request"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			resp, body := call(t, srv, "DELETE", "/v1/files/"+tt.path, "", tt.headers...)
			wantError(t, srv, before, resp, body, tt.status, tt.code)
		})
	}
}

func TestDelete_HTTP_StoreError(t *testing.T) {
	srv, st := newTestServerAndStore(t)
	logs := captureLog(t)
	_ = st.Close() // every later store call fails

	resp, body := call(t, srv, "DELETE", "/v1/files/a.md", "", "If-Match", quote(hashOf("one")))
	if want := `{"error":"internal","message":"internal error"}` + "\n"; resp.StatusCode != http.StatusInternalServerError || body != want {
		t.Errorf("got %d %s, want 500 %s", resp.StatusCode, body, want)
	}
	if !strings.Contains(logs.String(), "database is closed") {
		t.Errorf("log %q does not contain the cause", logs)
	}
}

// An empty response has the epoch too (AT19).
func TestChanges_HTTP_EpochOnEmpty(t *testing.T) { // AT19
	srv := newTestServer(t)

	_, body := call(t, srv, "GET", "/v1/changes", "")

	var got struct {
		Epoch string `json:"epoch"`
	}
	if err := json.Unmarshal([]byte(body), &got); err != nil {
		t.Fatal(err)
	}
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(got.Epoch) {
		t.Errorf("epoch = %q in %s, want 32 lowercase hex characters", got.Epoch, body)
	}
}

func epochFrom(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	_, body := call(t, srv, "GET", "/v1/changes", "")
	m := regexp.MustCompile(`"epoch":"([0-9a-f]{32})"`).FindStringSubmatch(body)
	if m == nil {
		t.Fatalf("no epoch in %s", body)
	}
	return m[1]
}

// The README's restore line, run on the closed DB file, shows up as a new epoch; writes don't change it (I10, AT19).
func TestChanges_HTTP_EpochRestore(t *testing.T) { // I10, AT19
	readme, err := os.ReadFile("../../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`sqlite3 /var/lib/syncd/vault\.db "(UPDATE meta SET epoch[^"]*)"`).FindSubmatch(readme)
	if m == nil {
		t.Fatal("README has no epoch UPDATE line")
	}

	dbPath := filepath.Join(t.TempDir(), "test.db")
	srv, st := newTestServerAt(t, dbPath)

	before := epochFrom(t, srv)
	put(t, srv, http.StatusCreated, "a.md", "one", "If-None-Match", "*")
	del(t, srv, "a.md", hashOf("one"))
	if got := epochFrom(t, srv); got != before {
		t.Fatalf("epoch changed by writes: %s -> %s", before, got)
	}

	// Stop syncd, as the README does, then edit the file.
	srv.Close()
	if err := st.Close(); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(string(m[1])); err != nil {
		t.Fatalf("README UPDATE: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	srv2, _ := newTestServerAt(t, dbPath)
	if got := epochFrom(t, srv2); got == before {
		t.Errorf("epoch still %s after the README UPDATE", got)
	}
}
