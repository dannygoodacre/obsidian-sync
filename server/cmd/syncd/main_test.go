package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"obsidian-sync/internal/store"
)

// syncBuffer is run's stderr: handlers log from their own goroutines while the test reads.
type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type syncd struct {
	db     string
	addr   string
	cancel context.CancelFunc // the first signal
	force  chan struct{}      // the second signal
	code   chan int
	log    *syncBuffer
}

// startSyncd runs syncd on a free port with a valid token, a DB in t.TempDir() and the extra
// env vars given, and returns once it is listening. Tests using it must not be parallel: run
// sets the default slog logger.
func startSyncd(t *testing.T, db string, extra map[string]string) *syncd {
	t.Helper()
	e := map[string]string{"SYNC_TOKEN": goodToken, "SYNC_ADDR": "127.0.0.1:0", "SYNC_DB": db}
	for k, v := range extra {
		e[k] = v
	}
	old := slog.Default()
	t.Cleanup(func() { slog.SetDefault(old) })

	ctx, cancel := context.WithCancel(context.Background())
	s := &syncd{db: db, cancel: cancel, force: make(chan struct{}), code: make(chan int, 1), log: &syncBuffer{}}
	addr := make(chan string, 1)
	go func() {
		s.code <- run(ctx, s.force, env(e), s.log, func(a net.Addr) { addr <- a.String() })
	}()
	t.Cleanup(cancel)
	select {
	case s.addr = <-addr:
	case c := <-s.code:
		t.Fatalf("run returned %d before listening:\n%s", c, s.log)
	case <-time.After(deadline):
		t.Fatal("run did not start listening")
	}
	return s
}

// exitCode waits for run to return.
func (s *syncd) exitCode(t *testing.T) int {
	t.Helper()
	select {
	case c := <-s.code:
		return c
	case <-time.After(deadline):
		t.Fatalf("run did not return:\n%s", s.log)
		return -1
	}
}

func (s *syncd) refusesConnections() bool {
	c, err := net.DialTimeout("tcp", s.addr, time.Second)
	if err != nil {
		return true
	}
	_ = c.Close()
	return false
}

// startPut sends a PUT of body's first half and holds the rest back, so the request is in
// flight. It returns the writer for the rest and a channel for the outcome.
func startPut(t *testing.T, s *syncd, path, body string) (*io.PipeWriter, <-chan error) {
	t.Helper()
	pr, pw := io.Pipe()
	t.Cleanup(func() { _ = pw.Close() })
	req, err := http.NewRequest(http.MethodPut, "http://"+s.addr+"/v1/files/"+path, pr)
	if err != nil {
		t.Fatal(err)
	}
	req.ContentLength = int64(len(body))
	req.Header.Set("Authorization", "Bearer "+goodToken)
	req.Header.Set("If-None-Match", "*")
	req.Header.Set("X-Device-Id", "test")
	// The client sends the body only after the server's 100 Continue, which net/http sends when
	// the handler first reads the body. So once the first write below returns, the handler is
	// running: the server knows the request is in flight, not just queued unaccepted in the kernel.
	req.Header.Set("Expect", "100-continue")
	client := &http.Client{Transport: &http.Transport{ExpectContinueTimeout: time.Hour}}
	t.Cleanup(client.CloseIdleConnections)

	done := make(chan error, 1)
	go func() {
		resp, err := client.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusCreated {
				err = errors.New("status " + resp.Status)
			}
		}
		done <- err
	}()
	if _, err := io.WriteString(pw, body[:len(body)/2]); err != nil {
		t.Fatal(err)
	}
	return pw, done
}

// assertClosed checks the store was closed: this process holds no file descriptor on the DB
// or its -wal and -shm files, and the DB reopens. It returns the paths in the change feed.
// Not the -wal file's absence: SQLite can leave it behind, unused, when a GC run was aborted
// just before the close, and the next open recovers it.
func assertClosed(t *testing.T, db string) []string {
	t.Helper()
	fds, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatalf("listing open files needs Linux: %v", err)
	}
	for _, fd := range fds {
		if target, _ := os.Readlink("/proc/self/fd/" + fd.Name()); strings.HasPrefix(target, db) {
			t.Errorf("%s still open: store not closed", target)
		}
	}
	st, err := store.Open(context.Background(), db)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer st.Close()
	changes, _, _, _, err := st.Changes(context.Background(), 0, 100)
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, c := range changes {
		paths = append(paths, c.Path)
	}
	return paths
}

func TestRun_InFlightRequestCompletes(t *testing.T) { // AT18
	s := startSyncd(t, filepath.Join(t.TempDir(), "vault.db"), nil)
	pw, put := startPut(t, s, "a.md", "hello world")

	s.cancel()
	waitFor(t, "listener to close", s.refusesConnections)
	if _, err := io.WriteString(pw, "hello world"[len("hello world")/2:]); err != nil {
		t.Fatal(err)
	}
	if err := <-put; err != nil {
		t.Fatalf("in-flight PUT: %v", err)
	}

	if c := s.exitCode(t); c != 0 {
		t.Errorf("exit code %d, want 0", c)
	}
	if !s.refusesConnections() {
		t.Error("accepted a connection after shutdown")
	}
	if got := assertClosed(t, s.db); len(got) != 1 || got[0] != "a.md" {
		t.Errorf("changes = %v, want [a.md]", got)
	}
	if strings.Contains(s.log.String(), goodToken) {
		t.Error("the token appears in the log")
	}
}

func TestRun_TimeoutStillClosesStore(t *testing.T) { // AT18
	s := startSyncd(t, filepath.Join(t.TempDir(), "vault.db"), map[string]string{"SYNC_SHUTDOWN_TIMEOUT": "50ms"})
	pw, put := startPut(t, s, "a.md", "never finished") // the rest of the body comes too late

	s.cancel()
	if c := s.exitCode(t); c != 1 {
		t.Errorf("exit code %d, want 1", c)
	}
	if !strings.Contains(s.log.String(), "level=WARN msg=\"shutdown wait ended") {
		t.Errorf("no warning that the shutdown wait ended:\n%s", s.log)
	}
	_ = pw.Close() // the client waits for its body writer even after the server hangs up
	if err := <-put; err == nil {
		t.Error("cut-off PUT succeeded")
	}
	if got := assertClosed(t, s.db); len(got) != 0 {
		t.Errorf("changes = %v, want none: the cut-off write must not commit", got)
	}
}

func TestRun_SecondSignalStopsWait(t *testing.T) { // AT18
	s := startSyncd(t, filepath.Join(t.TempDir(), "vault.db"), map[string]string{"SYNC_SHUTDOWN_TIMEOUT": "1h"})
	startPut(t, s, "a.md", "never finished")

	s.cancel()
	waitFor(t, "listener to close", s.refusesConnections)
	close(s.force)
	if c := s.exitCode(t); c != 1 {
		t.Errorf("exit code %d, want 1", c)
	}
	assertClosed(t, s.db)
}

// The startup GC run is held inside the store by another connection's write lock when
// shutdown starts, so run must wait for the loop to return before closing the store.
func TestRun_WaitsForGCLoop(t *testing.T) { // AT18, AT17
	db := filepath.Join(t.TempDir(), "vault.db")
	release := lockDB(t, db)

	s := startSyncd(t, db, nil)
	// Listening while the startup GC is still held shows it runs in the background (AT17).
	if strings.Contains(s.log.String(), "blob gc") {
		t.Fatalf("startup GC finished before syncd listened:\n%s", s.log)
	}
	waitFor(t, "GC to block on the lock", func() bool { return stackHas("store.(*Store).GC") })
	s.cancel()
	s.exitCode(t)
	if stackHas("syncd.runGC") {
		t.Error("run returned while the GC loop was still running")
	}
	release()
	assertClosed(t, db)
}

// The write is held inside the store by another connection's lock past the shutdown timeout,
// so run must cut it off and wait for its handler to return before closing the store.
func TestRun_TimeoutWaitsForHandlerInStore(t *testing.T) { // AT18
	db := filepath.Join(t.TempDir(), "vault.db")
	s := startSyncd(t, db, map[string]string{"SYNC_SHUTDOWN_TIMEOUT": "50ms"})
	// Locked only after the startup GC, so the PUT is the only thing held in the store.
	waitFor(t, "startup GC", func() bool { return strings.Contains(s.log.String(), `msg="blob gc"`) })
	release := lockDB(t, db)
	returned, resume := make(chan struct{}), make(chan struct{})
	var letGo sync.Once
	handlerReturned = func() { close(returned); <-resume }
	// Runs before startSyncd's cleanups; on success run has already returned.
	t.Cleanup(func() { letGo.Do(func() { close(resume) }); handlerReturned = nil })
	pw, put := startPut(t, s, "a.md", "hello world")
	if _, err := io.WriteString(pw, "hello world"[len("hello world")/2:]); err != nil {
		t.Fatal(err)
	}
	_ = pw.Close()
	waitFor(t, "PUT to block on the lock", func() bool { return stackHas("store.(*Store).Put") })

	s.cancel()
	// Well inside the store's 5s busy_timeout, which would otherwise end the wait by itself:
	// only cancelling the request's context gets the handler out of the store this soon.
	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatalf("run did not cut off the write held in the store:\n%s", s.log)
	}
	// The handler is now held by the hook, still counted as running. run must reach the gate's
	// wait rather than return; only then is the handler let go.
	for !stackHas("syncd.(*gate).close") {
		select {
		case <-s.code:
			t.Fatal("run returned while a handler was still running")
		case <-time.After(time.Millisecond):
		}
	}
	letGo.Do(func() { close(resume) })
	if c := s.exitCode(t); c != 1 {
		t.Errorf("exit code %d, want 1", c)
	}
	release()
	if err := <-put; err == nil {
		t.Error("cut-off PUT succeeded")
	}
	if got := assertClosed(t, db); len(got) != 0 {
		t.Errorf("changes = %v, want none: the cut-off write must not commit", got)
	}
}

// lockDB creates the DB if needed and holds its write lock from another connection until release.
func lockDB(t *testing.T, db string) (release func()) {
	t.Helper()
	st, err := store.Open(context.Background(), db) // migrate first: Open needs the write lock
	if err != nil {
		t.Fatal(err)
	}
	_ = st.Close()
	other, err := sql.Open("sqlite", "file:"+db)
	if err != nil {
		t.Fatal(err)
	}
	release = func() { _ = other.Close() }
	t.Cleanup(release)
	other.SetMaxOpenConns(1)
	if _, err := other.Exec("BEGIN IMMEDIATE"); err != nil {
		t.Fatal(err)
	}
	return release
}

// A signal while syncd is still starting is a clean stop; a real failure is not.
func TestRun_StartupStop(t *testing.T) { // AT18
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	tests := []struct {
		name      string
		cancelled bool
		env       map[string]string
		want      int
	}{
		{"signal during store open", true, nil, 0},
		{"store open fails", false, map[string]string{"SYNC_DB": filepath.Join(t.TempDir(), "missing", "vault.db")}, 1},
		{"listen fails", false, map[string]string{"SYNC_ADDR": busy.Addr().String()}, 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			old := slog.Default()
			defer slog.SetDefault(old)
			e := map[string]string{"SYNC_TOKEN": goodToken, "SYNC_DB": filepath.Join(t.TempDir(), "vault.db")}
			for k, v := range tt.env {
				e[k] = v
			}
			ctx, cancel := context.WithCancel(context.Background())
			if tt.cancelled {
				cancel()
			}
			defer cancel()
			var log syncBuffer
			if c := run(ctx, nil, env(e), &log, func(net.Addr) { t.Error("listened") }); c != tt.want {
				t.Errorf("exit code %d, want %d:\n%s", c, tt.want, log.String())
			}
			if tt.cancelled && !strings.Contains(log.String(), `msg="shutting down"`) {
				t.Errorf("no shutting down line:\n%s", log.String())
			}
		})
	}
}

func TestGate_CloseWaitsForRunningHandler(t *testing.T) { // AT18
	var g gate
	started, release := make(chan struct{}), make(chan struct{})
	h := g.wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(started); <-release }))
	go h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/healthz", nil))
	<-started

	closed := make(chan struct{})
	go func() { g.close(); close(closed) }()
	select {
	case <-closed:
		t.Fatal("close returned while a handler was running")
	case <-time.After(50 * time.Millisecond): // a close that doesn't wait returns at once
	}
	close(release)
	select {
	case <-closed:
	case <-time.After(deadline):
		t.Fatal("close did not return after the handler did")
	}
}

func TestGate_TurnsAwayAfterClose(t *testing.T) { // AT18
	var g gate
	h := g.wrap(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("API handler called after close") }))
	g.close()

	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/healthz", nil))
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Content-Type") != "application/json" {
		t.Errorf("got %d %q, want 503 application/json", w.Code, w.Header().Get("Content-Type"))
	}
	var body struct{ Error, Message string }
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || body.Error != "unavailable" || body.Message != "shutting down" {
		t.Errorf("body %q (err %v), want unavailable/shutting down", w.Body.String(), err)
	}
}

func stackHas(fn string) bool {
	buf := make([]byte, 1<<20)
	return strings.Contains(string(buf[:runtime.Stack(buf, true)]), fn)
}

func TestRun_InvalidConfigExitsWithoutOpeningDB(t *testing.T) { // AT18, AT15
	db := filepath.Join(t.TempDir(), "vault.db")
	var stderr syncBuffer
	short := goodToken[:31]
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	c := run(ctx, nil, env(map[string]string{"SYNC_TOKEN": short, "SYNC_DB": db}), &stderr, nil)

	if c != 2 {
		t.Errorf("exit code %d, want 2", c)
	}
	if out := stderr.String(); !strings.Contains(out, "SYNC_TOKEN") || strings.Contains(out, short) {
		t.Errorf("stderr should name SYNC_TOKEN without its value, got:\n%s", out)
	}
	if _, err := os.Stat(db); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("DB file exists (err %v): opened before config was validated", err)
	}
}
