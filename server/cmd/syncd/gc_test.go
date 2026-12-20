package main

import (
	"context"
	"log/slog"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"obsidian-sync/internal/store"
)

const deadline = 10 * time.Second

// A negative retention puts the cutoff in the future, so every unreferenced blob counts as old.
// The store's `touched` is private to its package and has one-second resolution, so this is
// the smallest way to age a blob from here.
const expired = -time.Hour

// logRecorder captures slog records so tests can wait on completed GC runs.
type logRecorder struct {
	mu     sync.Mutex
	levels []slog.Level
}

func (r *logRecorder) Enabled(context.Context, slog.Level) bool { return true }
func (r *logRecorder) Handle(_ context.Context, rec slog.Record) error {
	r.mu.Lock()
	r.levels = append(r.levels, rec.Level)
	r.mu.Unlock()
	return nil
}
func (r *logRecorder) WithAttrs([]slog.Attr) slog.Handler { return r }
func (r *logRecorder) WithGroup(string) slog.Handler      { return r }

func (r *logRecorder) count(l slog.Level) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, got := range r.levels {
		if got == l {
			n++
		}
	}
	return n
}

// record routes slog to a recorder for the test. Tests using it must not be parallel.
func record(t *testing.T) *logRecorder {
	t.Helper()
	rec := &logRecorder{}
	old := slog.Default()
	slog.SetDefault(slog.New(rec))
	t.Cleanup(func() { slog.SetDefault(old) })
	return rec
}

func openStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

// orphanBlob stores a blob and unreferences it by deleting its file; returns its hash.
func orphanBlob(t *testing.T, st *store.Store, content string) string {
	t.Helper()
	ctx := context.Background()
	res, err := st.Put(ctx, "a.md", "test", []byte(content), store.Precondition{MustNotExist: true})
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if _, err = st.Delete(ctx, "a.md", "test", res.Hash); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	return res.Hash
}

// start runs runGC and returns a cancel func and a channel closed when it returns.
func start(t *testing.T, st *store.Store, interval, retention time.Duration) (context.CancelFunc, <-chan struct{}) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		runGC(ctx, st, interval, retention)
	}()
	t.Cleanup(func() { cancel(); <-done })
	return cancel, done
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	end := time.Now().Add(deadline)
	for !cond() {
		if time.Now().After(end) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

func blobGone(st *store.Store, hash string) func() bool {
	return func() bool {
		_, err := st.GetBlob(context.Background(), hash)
		return err != nil
	}
}

func TestRunGC_DeletesAtStartup(t *testing.T) { // AT17, I8
	record(t)
	st := openStore(t)
	hash := orphanBlob(t, st, "old")

	// The interval is far longer than the test, so only the startup run can delete it.
	start(t, st, time.Hour, expired)

	waitFor(t, "startup run to delete the blob", blobGone(st, hash))
}

func TestRunGC_DeletesOnLaterTick(t *testing.T) { // AT17, I8
	rec := record(t)
	st := openStore(t)
	start(t, st, 5*time.Millisecond, expired)

	// The blob appears only after the startup run has finished, so a tick must delete it.
	waitFor(t, "startup run", func() bool { return rec.count(slog.LevelInfo) >= 1 })
	hash := orphanBlob(t, st, "later")

	waitFor(t, "a tick to delete the blob", blobGone(st, hash))
}

func TestRunGC_ErrorDoesNotStopLoop(t *testing.T) { // AT17
	rec := record(t)
	st := openStore(t)
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	_, done := start(t, st, 5*time.Millisecond, expired)

	waitFor(t, "repeated logged errors", func() bool { return rec.count(slog.LevelError) >= 3 })
	select {
	case <-done:
		t.Fatal("runGC returned after an error")
	default:
	}
}

func TestRunGC_ReturnsOnCancel(t *testing.T) { // AT17
	rec := record(t)
	st := openStore(t)
	cancel, done := start(t, st, 5*time.Millisecond, expired)

	waitFor(t, "startup run", func() bool { return rec.count(slog.LevelInfo) >= 1 })
	cancel()
	select {
	case <-done:
	case <-time.After(deadline):
		t.Fatal("runGC did not return after cancel")
	}

	// Once returned, a closed store would log errors if another run started.
	before := rec.count(slog.LevelInfo) + rec.count(slog.LevelError)
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	ctx, stop := context.WithCancel(context.Background())
	stop()
	runGC(ctx, st, time.Millisecond, expired) // already cancelled: must return without running
	if after := rec.count(slog.LevelInfo) + rec.count(slog.LevelError); after != before {
		t.Errorf("runGC ran %d time(s) with a cancelled context", after-before)
	}
}
