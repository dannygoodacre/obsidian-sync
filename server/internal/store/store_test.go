package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

// newTestStore opens a fresh database in a temp dir. Tests use real SQLite
// rather than mocks, so they exercise the actual SQL and transactions.
func newTestStore(t *testing.T) *Store {
	t.Helper()

	store, err := Open(context.Background(), filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}

	t.Cleanup(func() { _ = store.Close() })

	// Reverse unordered results so a query that relies on row order without ORDER BY fails.
	_, err = store.db.Exec("PRAGMA reverse_unordered_selects = ON")
	if err != nil {
		t.Fatalf("enable reverse_unordered_selects: %v", err)
	}

	return store
}

func TestOpen_PragmasApplied(t *testing.T) {
	store := newTestStore(t)
	ctx := context.Background()

	var mode string
	if err := store.db.QueryRowContext(ctx, "SELECT * FROM pragma_journal_mode").Scan(&mode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if mode != "wal" {
		t.Errorf("journal_mode = %q, want %q", mode, "wal")
	}

	var fk int
	if err := store.db.QueryRowContext(ctx, "PRAGMA foreign_keys").Scan(&fk); err != nil {
		t.Fatalf("query foreign_keys: %v", err)
	}
	if fk != 1 {
		t.Errorf("foreign_keys = %d, want 1", fk)
	}
}

func TestOpen_AppliesMigrations(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	// Open twice: the second Open must skip already-applied migrations.
	for i := range 2 {
		store, err := Open(ctx, path)
		if err != nil {
			t.Fatalf("Open #%d: %v", i+1, err)
		}

		var version int
		if err := store.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
			t.Fatalf("read user_version: %v", err)
		}
		if version != 2 {
			t.Errorf("Open #%d: user_version = %d, want 2", i+1, version)
		}

		if err := store.Close(); err != nil {
			t.Fatalf("Close: %v", err)
		}
	}
}

func hashOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func metaSeq(t *testing.T, s *Store) int64 {
	t.Helper()
	var seq int64
	if err := s.db.QueryRowContext(context.Background(), "SELECT seq FROM meta").Scan(&seq); err != nil {
		t.Fatalf("read meta.seq: %v", err)
	}
	return seq
}

// mustPut fails the test if Put errors.
func mustPut(t *testing.T, s *Store, path, content string, pre Precondition) PutResult {
	t.Helper()
	res, err := s.Put(context.Background(), path, "test", []byte(content), pre)
	if err != nil {
		t.Fatalf("Put %s %q: %v", path, content, err)
	}
	return res
}

func TestPut_Create(t *testing.T) { // AT1, I1
	s := newTestStore(t)

	res := mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})

	if res.Seq != 1 || res.Hash != hashOf("v1") || res.Unchanged {
		t.Errorf("got %+v, want seq 1, hash of v1, Unchanged false", res)
	}

	changes, _, _, _, err := s.Changes(context.Background(), 0, 500)
	if err != nil {
		t.Fatalf("Changes: %v", err)
	}
	if len(changes) != 1 || changes[0].Path != "a.md" || changes[0].Hash == nil || *changes[0].Hash != hashOf("v1") {
		t.Errorf("Changes(0) = %+v, want one change: a.md at hash of v1", changes)
	}
}

func TestPut_Update(t *testing.T) { // AT2, I1
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})

	res := mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})

	if res.Seq != 2 || res.Hash != hashOf("v2") {
		t.Errorf("got %+v, want seq 2, hash of v2", res)
	}
}

func TestPut_Conflict(t *testing.T) { // AT3
	v1, v2 := hashOf("v1"), hashOf("v2")

	tests := []struct {
		name     string
		setup    []string // contents written to a.md in order before the Put under test
		pre      Precondition
		wantHash *string
	}{
		{"stale base", []string{"v1", "v2"}, Precondition{BaseHash: v1}, &v2},
		{"create over live file", []string{"v1"}, Precondition{MustNotExist: true}, &v1},
		{"update a missing file", nil, Precondition{BaseHash: v1}, nil},
		{"no precondition", []string{"v1"}, Precondition{}, &v1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestStore(t)
			pre := Precondition{MustNotExist: true}
			for _, c := range tt.setup {
				mustPut(t, s, "a.md", c, pre)
				pre = Precondition{BaseHash: hashOf(c)}
			}
			before := metaSeq(t, s)

			_, err := s.Put(context.Background(), "a.md", "test", []byte("mine"), tt.pre)

			var conflict *ConflictError
			if !errors.As(err, &conflict) {
				t.Fatalf("err = %v, want *ConflictError", err)
			}
			if (conflict.CurrentHash == nil) != (tt.wantHash == nil) ||
				(tt.wantHash != nil && *conflict.CurrentHash != *tt.wantHash) {
				t.Errorf("CurrentHash = %v, want %v", conflict.CurrentHash, tt.wantHash)
			}
			if after := metaSeq(t, s); after != before {
				t.Errorf("seq moved from %d to %d on conflict", before, after)
			}
		})
	}
}

func TestPut_IdempotentRetry(t *testing.T) { // AT4, I6
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	first := mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})

	// Same request again, as if the first response was lost.
	retry := mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})

	if !retry.Unchanged || retry.Seq != first.Seq {
		t.Errorf("retry = %+v, want Unchanged with seq %d", retry, first.Seq)
	}
	if got := metaSeq(t, s); got != first.Seq {
		t.Errorf("meta.seq = %d, want %d", got, first.Seq)
	}
}

func TestPut_IdempotentRetry_Create(t *testing.T) { // AT14, I6
	s := newTestStore(t)
	first := mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})

	_, err := s.Put(context.Background(), "a.md", "test", []byte("v1"), Precondition{MustNotExist: true})

	var ce *ConflictError
	if !errors.As(err, &ce) {
		t.Fatalf("Put = %v, want *ConflictError", err)
	}
	if ce.CurrentHash == nil || *ce.CurrentHash != first.Hash || ce.Seq != first.Seq {
		t.Errorf("conflict = %+v, want current hash %s and seq %d", ce, first.Hash, first.Seq)
	}
	if got := metaSeq(t, s); got != first.Seq {
		t.Errorf("meta.seq = %d, want %d", got, first.Seq)
	}
}

func TestDelete_Tombstone(t *testing.T) { // AT5, I5
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})

	seq, err := s.Delete(context.Background(), "a.md", "test", hashOf("v1"))
	if err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if seq != 2 {
		t.Errorf("seq = %d, want 2", seq)
	}

	changes, _, _, _, err := s.Changes(context.Background(), 0, 500)
	if err != nil {
		t.Fatalf("Changes: %v", err)
	}
	if len(changes) != 1 || changes[0].Path != "a.md" || changes[0].Hash != nil || changes[0].Seq != 2 {
		t.Errorf("Changes(0) = %+v, want one tombstone for a.md at seq 2", changes)
	}
}

func TestDelete_Twice(t *testing.T) { // I6
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	first, err := s.Delete(context.Background(), "a.md", "test", hashOf("v1"))
	if err != nil {
		t.Fatalf("Delete: %v", err)
	}

	second, err := s.Delete(context.Background(), "a.md", "test", hashOf("v1"))

	if err != nil || second != first {
		t.Errorf("second Delete = (%d, %v), want (%d, nil)", second, err, first)
	}
	if got := metaSeq(t, s); got != first {
		t.Errorf("meta.seq = %d, want %d", got, first)
	}
}

func TestDelete_Conflict(t *testing.T) {
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})
	before := metaSeq(t, s)

	_, err := s.Delete(context.Background(), "a.md", "test", hashOf("v1"))

	var conflict *ConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("err = %v, want *ConflictError", err)
	}
	if conflict.CurrentHash == nil || *conflict.CurrentHash != hashOf("v2") {
		t.Errorf("CurrentHash = %v, want hash of v2", conflict.CurrentHash)
	}
	if after := metaSeq(t, s); after != before {
		t.Errorf("seq moved from %d to %d on conflict", before, after)
	}
}

func TestDelete_NotFound(t *testing.T) {
	s := newTestStore(t)

	_, err := s.Delete(context.Background(), "nope.md", "test", hashOf("v1"))

	if !errors.Is(err, ErrNotFound) {
		t.Errorf("err = %v, want ErrNotFound", err)
	}
}

func TestPut_RecreateAfterDelete(t *testing.T) { // AT6
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	if _, err := s.Delete(context.Background(), "a.md", "test", hashOf("v1")); err != nil {
		t.Fatalf("Delete: %v", err)
	}

	res := mustPut(t, s, "a.md", "v2", Precondition{MustNotExist: true})

	if res.Seq != 3 {
		t.Errorf("seq = %d, want 3", res.Seq)
	}
}

func TestChanges_Paging(t *testing.T) { // AT9
	s := newTestStore(t)
	ctx := context.Background()
	for i := range 1200 {
		mustPut(t, s, fmt.Sprintf("%04d.md", i), fmt.Sprint(i), Precondition{MustNotExist: true})
	}

	var since int64
	for i, want := range []struct {
		n    int
		more bool
	}{{500, true}, {500, true}, {200, false}} {
		changes, next, more, _, err := s.Changes(ctx, since, 500)
		if err != nil {
			t.Fatalf("page %d: %v", i+1, err)
		}
		if len(changes) != want.n || more != want.more {
			t.Errorf("page %d: got %d changes, more=%v; want %d, more=%v", i+1, len(changes), more, want.n, want.more)
		}
		if len(changes) > 0 && changes[0].Seq != since+1 {
			t.Errorf("page %d: first seq = %d, want %d", i+1, changes[0].Seq, since+1)
		}
		since = next
	}

	// Caught up: an empty, non-nil page, and the cursor stays put.
	changes, next, more, _, err := s.Changes(ctx, since, 500)
	if err != nil || changes == nil || len(changes) != 0 || next != since || more {
		t.Errorf("after last page: changes=%v next=%d more=%v err=%v; want [] %d false nil", changes, next, more, err, since)
	}
}

func TestChanges_InvalidLimit(t *testing.T) {
	s := newTestStore(t)

	if _, _, _, _, err := s.Changes(context.Background(), 0, 0); err == nil {
		t.Error("Changes with limit 0: want error, got nil")
	}
}

func TestChanges_EditedFileAppearsOnce(t *testing.T) { // I2
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})
	mustPut(t, s, "a.md", "v3", Precondition{BaseHash: hashOf("v2")})

	changes, _, _, _, err := s.Changes(context.Background(), 0, 500)
	if err != nil {
		t.Fatalf("Changes: %v", err)
	}
	if len(changes) != 1 || changes[0].Seq != 3 || *changes[0].Hash != hashOf("v3") {
		t.Errorf("Changes(0) = %+v, want only a.md at seq 3 with hash of v3", changes)
	}
}

func TestGetBlob(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	mustPut(t, s, "a.md", "hello", Precondition{MustNotExist: true})

	got, err := s.GetBlob(ctx, hashOf("hello"))
	if err != nil || !bytes.Equal(got, []byte("hello")) {
		t.Errorf("GetBlob = (%q, %v), want (\"hello\", nil)", got, err)
	}

	for _, hash := range []string{hashOf("missing"), "x' OR 1=1 --"} {
		if _, err := s.GetBlob(ctx, hash); !errors.Is(err, ErrNotFound) {
			t.Errorf("GetBlob(%q) err = %v, want ErrNotFound", hash, err)
		}
	}
}

func TestGC(t *testing.T) { // AT10, I8
	s := newTestStore(t)
	ctx := context.Background()
	mustPut(t, s, "a.md", "old", Precondition{MustNotExist: true})
	mustPut(t, s, "a.md", "recent", Precondition{BaseHash: hashOf("old")})
	mustPut(t, s, "a.md", "live", Precondition{BaseHash: hashOf("recent")})

	// Backdate: "old" replaced 31 days ago, "recent" 1 day ago, "live" untouched for 90 days.
	now := time.Now()
	for hash, age := range map[string]time.Duration{
		hashOf("old"):    31 * 24 * time.Hour,
		hashOf("recent"): 24 * time.Hour,
		hashOf("live"):   90 * 24 * time.Hour,
	} {
		if _, err := s.db.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", now.Add(-age).Unix(), hash); err != nil {
			t.Fatalf("backdate: %v", err)
		}
	}

	n, err := s.GC(ctx, now.Add(-30*24*time.Hour))
	if err != nil {
		t.Fatalf("GC: %v", err)
	}
	if n != 1 {
		t.Errorf("GC deleted %d blobs, want 1", n)
	}
	for content, wantKept := range map[string]bool{"old": false, "recent": true, "live": true} {
		_, err := s.GetBlob(ctx, hashOf(content))
		if kept := err == nil; kept != wantKept {
			t.Errorf("blob %q kept=%v, want %v (err %v)", content, kept, wantKept, err)
		}
	}
}

func TestInvariant_BlobHashMatchesData(t *testing.T) { // I4
	s := newTestStore(t)
	mustPut(t, s, "a.md", "v1", Precondition{MustNotExist: true})
	mustPut(t, s, "a.md", "v2", Precondition{BaseHash: hashOf("v1")})
	mustPut(t, s, "b.md", "v1", Precondition{MustNotExist: true}) // same content: shares a blob

	rows, err := s.db.QueryContext(context.Background(), "SELECT hash, data FROM blobs")
	if err != nil {
		t.Fatalf("query blobs: %v", err)
	}
	defer rows.Close()
	n := 0
	for rows.Next() {
		var hash string
		var data []byte
		if err := rows.Scan(&hash, &data); err != nil {
			t.Fatalf("scan: %v", err)
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != hash {
			t.Errorf("blob %s: data hashes to %x", hash, sum)
		}
		n++
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("rows: %v", err)
	}
	if n != 2 {
		t.Errorf("blob count = %d, want 2 (v1 shared by a.md and b.md)", n)
	}
}

func TestPut_CaseCollision(t *testing.T) { // AT7, I7
	create := Precondition{MustNotExist: true}

	t.Run("live path collides", func(t *testing.T) {
		s := newTestStore(t)
		mustPut(t, s, "Note.md", "a", create)
		before := metaSeq(t, s)

		_, err := s.Put(context.Background(), "note.md", "test", []byte("b"), create)

		var cc *CaseCollisionError
		if !errors.As(err, &cc) || cc.ExistingPath != "Note.md" {
			t.Fatalf("Put note.md err = %v, want *CaseCollisionError{ExistingPath: Note.md}", err)
		}
		if got := metaSeq(t, s); got != before {
			t.Errorf("seq = %d after rejected put, want %d", got, before)
		}
	})

	t.Run("tombstone does not collide", func(t *testing.T) {
		s := newTestStore(t)
		mustPut(t, s, "Note.md", "a", create)
		if _, err := s.Delete(context.Background(), "Note.md", "test", hashOf("a")); err != nil {
			t.Fatalf("Delete: %v", err)
		}

		mustPut(t, s, "note.md", "b", create)
	})

	// A case-only rename is DELETE first, then PUT (api.md Renames).
	t.Run("case-only rename", func(t *testing.T) {
		s := newTestStore(t)
		mustPut(t, s, "Note.md", "a", create)
		if _, err := s.Delete(context.Background(), "Note.md", "test", hashOf("a")); err != nil {
			t.Fatalf("Delete: %v", err)
		}

		mustPut(t, s, "note.md", "a", create)
	})
}

// I3 holds only while one connection serialises writers; a second connection would let seq n+1 commit first.
func TestOpen_SingleConnection(t *testing.T) { // I3
	s := newTestStore(t)

	if got := s.db.Stats().MaxOpenConnections; got != 1 {
		t.Errorf("MaxOpenConnections = %d, want 1", got)
	}
}

// Backdating the blob first means only the touch in Put/Delete can save it from GC (I8).
func TestGC_RetentionRestartsOnReplace(t *testing.T) { // I8
	ctx := context.Background()
	cutoff := func() time.Time { return time.Now().Add(-30 * 24 * time.Hour) }

	for name, replace := range map[string]func(t *testing.T, s *Store){
		"overwrite": func(t *testing.T, s *Store) { mustPut(t, s, "a.md", "new", Precondition{BaseHash: hashOf("old")}) },
		"delete": func(t *testing.T, s *Store) {
			if _, err := s.Delete(ctx, "a.md", "test", hashOf("old")); err != nil {
				t.Fatalf("Delete: %v", err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			mustPut(t, s, "a.md", "old", Precondition{MustNotExist: true})
			if _, err := s.db.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", cutoff().Add(-24*time.Hour).Unix(), hashOf("old")); err != nil {
				t.Fatalf("backdate: %v", err)
			}

			replace(t, s)

			if _, err := s.GC(ctx, cutoff()); err != nil {
				t.Fatalf("GC: %v", err)
			}
			got, err := s.GetBlob(ctx, hashOf("old"))
			if err != nil || string(got) != "old" {
				t.Errorf("GetBlob(old) = %q, %v; want old content kept", got, err)
			}
		})
	}
}

func TestPut_PathConflict(t *testing.T) { // I9
	create := Precondition{MustNotExist: true}

	tests := []struct{ name, existing, path string }{
		{"file is a folder of the new path", "f.md", "f.md/g.md"},
		{"file is a deeper folder of the new path", "a", "a/b/c.md"},
		{"new path is a folder of a file", "f.md/g.md", "f.md"},
		{"new path is a deeper folder of a file", "a/b/c.md", "a"},
		{"file is a folder of the new path, other case", "F.md", "f.md/g.md"},
		{"new path is a folder of a file, other case", "F.md/g.md", "f.md"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestStore(t)
			mustPut(t, s, tt.existing, "a", create)
			before := metaSeq(t, s)

			_, err := s.Put(context.Background(), tt.path, "test", []byte("b"), create)

			var pc *PathConflictError
			if !errors.As(err, &pc) || pc.ExistingPath != tt.existing {
				t.Fatalf("Put %s err = %v, want *PathConflictError{ExistingPath: %s}", tt.path, err, tt.existing)
			}
			if got := metaSeq(t, s); got != before {
				t.Errorf("seq = %d after rejected put, want %d", got, before)
			}
			if _, err := s.GetBlob(context.Background(), hashOf("b")); !errors.Is(err, ErrNotFound) {
				t.Errorf("rejected put stored its blob: err = %v, want ErrNotFound", err)
			}
		})
	}
}

// I9 forbids only a file and a folder with the same name, so none of these may be rejected.
func TestPut_PathConflict_Allowed(t *testing.T) { // I9
	create := Precondition{MustNotExist: true}

	tests := []struct {
		name     string
		existing []string
		path     string
	}{
		{"same folder", []string{"a/x.md"}, "a/y.md"},
		{"string prefix, file first", []string{"f.md"}, "f.mdx"},
		{"string prefix, longer file first", []string{"f.mdx"}, "f.md"},
		{"string prefix of a folder name", []string{"a/b"}, "a/bc.md"},
		{"folder name is a string prefix", []string{"a/bc.md"}, "a/b"},
		// '_' and '%' are wildcards in LIKE but literal in a path.
		{"underscore in the new path", []string{"ab/x.md"}, "a_"},
		{"percent in the new path", []string{"abc/x.md"}, "a%"},
		{"underscore in the live path", []string{"a_"}, "ab/x.md"},
		{"percent in the live path", []string{"a%"}, "abc/x.md"},
		{"path that sorts just after the folder", []string{"a0"}, "a"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestStore(t)
			for _, p := range tt.existing {
				mustPut(t, s, p, "a", create)
			}

			mustPut(t, s, tt.path, "b", create)
		})
	}

	// Tombstones never block, in either direction, as in I7.
	for name, tt := range map[string]struct{ deleted, path string }{
		"tombstoned file at a folder of the new path": {"f.md", "F.md/g.md"},
		"tombstoned file under the new path":          {"f.md/g.md", "F.md"},
	} {
		t.Run(name, func(t *testing.T) {
			s := newTestStore(t)
			mustPut(t, s, tt.deleted, "a", create)
			if _, err := s.Delete(context.Background(), tt.deleted, "test", hashOf("a")); err != nil {
				t.Fatalf("Delete: %v", err)
			}

			mustPut(t, s, tt.path, "b", create)
		})
	}
}

// A write can break I7 and I9 at once only if the data already breaks I9, as data written before
// I9 existed can. case_collision still wins then.
func TestPut_PathConflict_CaseCollisionFirst(t *testing.T) { // I9, I7
	s := newTestStore(t)
	mustPut(t, s, "F.md", "a", Precondition{MustNotExist: true})
	if _, err := s.db.Exec(`INSERT INTO files (path, hash, seq, device, updated) SELECT 'f.md/g.md', hash, 99, device, updated FROM files`); err != nil {
		t.Fatalf("seed row that breaks I9: %v", err)
	}

	_, err := s.Put(context.Background(), "f.md", "test", []byte("b"), Precondition{MustNotExist: true})

	var cc *CaseCollisionError
	if !errors.As(err, &cc) || cc.ExistingPath != "F.md" {
		t.Errorf("err = %v, want *CaseCollisionError{ExistingPath: F.md}", err)
	}
}

var epochFormat = regexp.MustCompile(`^[0-9a-f]{32}$`)

func epochOf(t *testing.T, s *Store) string {
	t.Helper()

	_, _, _, epoch, err := s.Changes(context.Background(), 0, 1)
	if err != nil {
		t.Fatalf("Changes: %v", err)
	}

	return epoch
}

// A v1 database (migration 0001 only) keeps its data on upgrade and gets a random epoch (I10).
func TestMigrate_0002_UpgradesV1(t *testing.T) { // I10
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "v1.db")

	v1, err := migrations.ReadFile("migrations/0001_init.sql")
	if err != nil {
		t.Fatal(err)
	}

	raw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}

	hash := hashOf("one")
	for _, q := range []string{
		string(v1),
		"PRAGMA user_version = 1",
		"UPDATE meta SET seq = 1",
		"INSERT INTO blobs (hash, data, size, touched) VALUES ('" + hash + "', 'one', 3, 1)",
		"INSERT INTO files (path, hash, seq, device, updated) VALUES ('a.md', '" + hash + "', 1, 'd', 1)",
	} {
		if _, err := raw.Exec(q); err != nil {
			t.Fatalf("build v1 db: %v", err)
		}
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}

	s, err := Open(ctx, path)
	if err != nil {
		t.Fatalf("Open v1 db: %v", err)
	}
	t.Cleanup(func() { _ = s.Close() })

	changes, next, _, epoch, err := s.Changes(ctx, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(changes) != 1 || changes[0].Path != "a.md" || *changes[0].Hash != hash || next != 1 {
		t.Errorf("data after upgrade = %+v next %d, want a.md at seq 1", changes, next)
	}
	if !epochFormat.MatchString(epoch) {
		t.Errorf("epoch = %q, want 32 lowercase hex characters", epoch)
	}
}

// Only a restore changes the epoch: writes, deletes, GC and a restart leave it alone (I10, AT19).
func TestEpoch_StableAcrossWritesGCAndRestart(t *testing.T) { // I10, AT19
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "test.db")

	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	want := epochOf(t, s)
	if !epochFormat.MatchString(want) {
		t.Fatalf("epoch = %q, want 32 lowercase hex characters", want)
	}

	mustPut(t, s, "a.md", "one", Precondition{MustNotExist: true})
	mustPut(t, s, "a.md", "two", Precondition{BaseHash: hashOf("one")})
	if _, err := s.Delete(ctx, "a.md", "d", hashOf("two")); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GC(ctx, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got := epochOf(t, s); got != want {
		t.Errorf("epoch after put, delete and GC = %q, want %q", got, want)
	}

	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })

	if got := epochOf(t, s); got != want {
		t.Errorf("epoch after reopen = %q, want %q", got, want)
	}
}

// Each database gets its own random epoch; a constant would make a restored copy look like the original (I10).
func TestEpoch_DiffersBetweenDatabases(t *testing.T) { // I10
	if a, b := epochOf(t, newTestStore(t)), epochOf(t, newTestStore(t)); a == b {
		t.Errorf("two new databases share epoch %q", a)
	}
}
