package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var migrations embed.FS

var ErrNotFound = errors.New("not found")

// ConflictError is returned when a precondition fails.
type ConflictError struct {
	CurrentHash *string // nil = no row, or a tombstone
	Seq         int64
}

func (e *ConflictError) Error() string { return "conflict" }

// CaseCollisionError is returned when another live path differs only by case.
type CaseCollisionError struct {
	ExistingPath string
}

func (e *CaseCollisionError) Error() string { return "case collision with " + e.ExistingPath }

// PathConflictError is returned when a live path would be both a file and a folder.
type PathConflictError struct {
	ExistingPath string
}

func (e *PathConflictError) Error() string { return "path conflict with " + e.ExistingPath }

// Precondition contains exactly one of BaseHash or MustNotExist.
type Precondition struct {
	BaseHash     string // the current live hash must equal this
	MustNotExist bool   // the path must have no row, or only a tombstone
}

// Change is one row of the change feed. Hash is nil for a tombstone.
type Change struct {
	Path string
	Hash *string
	Seq  int64
}

// PutResult describes the row after a Put.
type PutResult struct {
	Path      string
	Hash      string
	Seq       int64
	Unchanged bool // the content was already stored, so seq was not incremented
}

type Store struct {
	db *sql.DB
}

// Open opens (or creates) the database at path and applies migrations.
func Open(ctx context.Context, path string) (*Store, error) {
	// shortcut: a path containing '?' or '#' breaks this DSN; fine for ./vault.db, escape if paths become user input.
	dsn := "file:" + path +
		"?_pragma=journal_mode(WAL)" +
		"&_pragma=foreign_keys(1)" +
		"&_pragma=busy_timeout(5000)" +
		"&_txlock=immediate"

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}

	// One connection serialises writes, so each seq commits before the next one is taken (I3).
	db.SetMaxOpenConns(1)

	if err = db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}

	store := &Store{db: db}

	if err = store.migrate(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}

	return store, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

// migrate applies every migrations/NNNN_*.sql newer than PRAGMA user_version.
func (s *Store) migrate(ctx context.Context) error {
	var version int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return fmt.Errorf("read user_version: %w", err)
	}

	entries, err := fs.ReadDir(migrations, "migrations")
	if err != nil {
		return fmt.Errorf("list migrations: %w", err)
	}

	for _, entry := range entries {
		name := entry.Name()
		prefix, _, _ := strings.Cut(name, "_")

		n, err := strconv.Atoi(prefix)
		if err != nil {
			return fmt.Errorf("migration %s: bad number prefix: %w", name, err)
		}

		if n <= version {
			continue
		}

		if err := s.applyMigration(ctx, n, name); err != nil {
			return fmt.Errorf("migration %s: %w", name, err)
		}
	}

	return nil
}

// applyMigration runs one migration file and sets user_version = n, atomically.
func (s *Store) applyMigration(ctx context.Context, n int, name string) error {
	file, err := fs.ReadFile(migrations, "migrations/"+name)
	if err != nil {
		return err
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err = tx.ExecContext(ctx, string(file)); err != nil {
		return err
	}

	if _, err = tx.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", n)); err != nil {
		return err
	}

	return tx.Commit()
}

// Put writes data at path if pre holds.
// Returns *ConflictError when the precondition fails, *CaseCollisionError
// when another live path differs only by case, and *PathConflictError when
// the write would make a live path both a file and a folder.
func (s *Store) Put(ctx context.Context, path, device string, data []byte, pre Precondition) (PutResult, error) {
	sum := sha256.Sum256(data)
	newHash := hex.EncodeToString(sum[:])

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PutResult{}, fmt.Errorf("put %s: %w", path, err)
	}
	defer func() { _ = tx.Rollback() }()

	var (
		currentHash *string
		currentSeq  int64
	)
	err = tx.QueryRowContext(ctx, "SELECT hash, seq FROM files WHERE path = ?", path).Scan(&currentHash, &currentSeq)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return PutResult{}, fmt.Errorf("put %s: read current: %w", path, err)
	}

	// Same content already stored: most likely a retry after a lost response,
	// so succeed (I6). Not under If-None-Match: RFC 9110 gives a failed
	// If-None-Match no 2xx, so a live file is a 412 and the client compares
	// current_hash with its own hash (AT14).
	if !pre.MustNotExist && currentHash != nil && *currentHash == newHash {
		return PutResult{Path: path, Hash: newHash, Seq: currentSeq, Unchanged: true}, nil
	}

	canCreate := pre.MustNotExist && currentHash == nil
	canUpdate := pre.BaseHash != "" && currentHash != nil && *currentHash == pre.BaseHash
	if !canCreate && !canUpdate {
		return PutResult{}, &ConflictError{CurrentHash: currentHash, Seq: currentSeq}
	}

	// Case-insensitive filesystems (iOS) can't hold two paths that differ only by case (I7).
	// shortcut: COLLATE NOCASE folds ASCII only (Été.md vs été.md is not caught); fold in Go if non-ASCII names collide.
	var existingPath string
	err = tx.QueryRowContext(ctx,
		`SELECT path FROM files WHERE path = ? COLLATE NOCASE AND path != ? AND hash IS NOT NULL LIMIT 1`,
		path, path).Scan(&existingPath)
	switch {
	case err == nil:
		return PutResult{}, &CaseCollisionError{ExistingPath: existingPath}
	case !errors.Is(err, sql.ErrNoRows):
		return PutResult{}, fmt.Errorf("put %s: case check: %w", path, err)
	}

	// No filesystem can hold a file and a folder with the same name (I9). After I7, so case_collision wins.
	existingPath, err = folderConflict(ctx, tx, path)
	if err != nil {
		return PutResult{}, fmt.Errorf("put %s: folder check: %w", path, err)
	}
	if existingPath != "" {
		return PutResult{}, &PathConflictError{ExistingPath: existingPath}
	}

	now := time.Now().Unix()

	if _, err = tx.ExecContext(ctx, `INSERT INTO blobs (hash, data, size, touched) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO UPDATE SET touched = excluded.touched`, newHash, data, len(data), now); err != nil {
		return PutResult{}, fmt.Errorf("put %s: insert blob: %w", path, err)
	}

	// This row no longer references the old blob, so its retention period starts now (I8).
	if currentHash != nil {
		if _, err = tx.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", now, *currentHash); err != nil {
			return PutResult{}, fmt.Errorf("put %s: touch old blob: %w", path, err)
		}
	}

	// Taken inside the write's transaction, so the seq and the row change commit together (I1).
	var seq int64
	if err = tx.QueryRowContext(ctx, "UPDATE meta SET seq = seq + 1 WHERE id = 1 RETURNING seq").Scan(&seq); err != nil {
		return PutResult{}, fmt.Errorf("put %s: next seq: %w", path, err)
	}

	if _, err = tx.ExecContext(ctx,
		`INSERT INTO files (path, hash, seq, device, updated) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (path) DO UPDATE SET
		   hash = excluded.hash, seq = excluded.seq, device = excluded.device, updated = excluded.updated`,
		path, newHash, seq, device, now); err != nil {
		return PutResult{}, fmt.Errorf("put %s: upsert file: %w", path, err)
	}

	if err = tx.Commit(); err != nil {
		return PutResult{}, fmt.Errorf("put %s: commit: %w", path, err)
	}

	return PutResult{Path: path, Hash: newHash, Seq: seq}, nil
}

// folderConflict returns a live path that is a folder of path, or has path as a folder (I9), or "".
// shortcut: COLLATE NOCASE folds ASCII only, as in I7; fold in Go if non-ASCII names collide.
func folderConflict(ctx context.Context, tx *sql.Tx, path string) (string, error) {
	var existing string

	// A live file at any folder of path.
	var folders []any
	for i := range len(path) {
		if path[i] == '/' {
			folders = append(folders, path[:i])
		}
	}
	if len(folders) > 0 {
		err := tx.QueryRowContext(ctx,
			`SELECT path FROM files WHERE path COLLATE NOCASE IN (?`+strings.Repeat(", ?", len(folders)-1)+`) AND hash IS NOT NULL LIMIT 1`,
			folders...).Scan(&existing)
		if !errors.Is(err, sql.ErrNoRows) {
			return existing, err
		}
	}

	// A live path under path + "/". A range on the NOCASE index rather than LIKE, so '%' and '_'
	// stay literal; '0' is the byte after '/', and neither changes under case folding.
	err := tx.QueryRowContext(ctx,
		`SELECT path FROM files WHERE path COLLATE NOCASE >= ? AND path COLLATE NOCASE < ? AND hash IS NOT NULL
		 ORDER BY path COLLATE NOCASE LIMIT 1`,
		path+"/", path+"0").Scan(&existing)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return existing, err
}

// Delete tombstones path if baseHash matches. Returns the row's seq.
// Errors: ErrNotFound (never existed), *ConflictError (base mismatch).
func (s *Store) Delete(ctx context.Context, path, device, baseHash string) (int64, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("delete %s: %w", path, err)
	}
	defer func() { _ = tx.Rollback() }()

	var (
		currentHash *string
		currentSeq  int64
	)
	err = tx.QueryRowContext(ctx, "SELECT hash, seq FROM files WHERE path = ?", path).Scan(&currentHash, &currentSeq)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	if err != nil {
		return 0, fmt.Errorf("delete %s: read current: %w", path, err)
	}

	// Already deleted: most likely a retry after a lost response, so succeed
	// without a new seq (I6).
	if currentHash == nil {
		return currentSeq, nil
	}

	if *currentHash != baseHash {
		return 0, &ConflictError{CurrentHash: currentHash, Seq: currentSeq}
	}

	now := time.Now().Unix()

	// Keep the blob for now: a future merge may need it as a base. Its retention
	// period starts now, after which GC removes it (I8).
	if _, err := tx.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", now, *currentHash); err != nil {
		return 0, fmt.Errorf("delete %s: touch old blob: %w", path, err)
	}

	// Taken inside the delete's transaction, so the seq and the tombstone commit together (I1).
	var seq int64
	if err := tx.QueryRowContext(ctx, "UPDATE meta SET seq = seq + 1 WHERE id = 1 RETURNING seq").Scan(&seq); err != nil {
		return 0, fmt.Errorf("delete %s: next seq: %w", path, err)
	}

	// Keep the row as a tombstone so other devices learn of the delete (I5).
	if _, err := tx.ExecContext(ctx,
		"UPDATE files SET hash = NULL, seq = ?, device = ?, updated = ? WHERE path = ?",
		seq, device, now, path); err != nil {
		return 0, fmt.Errorf("delete %s: tombstone: %w", path, err)
	}

	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("delete %s: commit: %w", path, err)
	}

	return seq, nil
}

// Changes returns up to limit rows with seq > since, ascending, and the vault epoch.
// next is the last returned seq, or since if there are none; more is true if rows remain.
// If since is past the latest seq, next is the latest seq: only a restore without a new epoch does that,
// and next < since is how the client finds out (AT20).
// The epoch and rows can be read separately: the epoch only changes while syncd is stopped (I10).
// So can the seq, read first: a write in between can only make it too low for rows that are then returned.
// shortcut: no test can show the two reads are consistent, because nothing changes the epoch while
// syncd runs; if anything ever does (a restore endpoint, say), read both in one statement or read transaction.
func (s *Store) Changes(ctx context.Context, since int64, limit int) (changes []Change, next int64, more bool, epoch string, err error) {
	if limit <= 0 {
		return nil, 0, false, "", fmt.Errorf("changes: limit must be positive, got %d", limit)
	}

	var latest int64
	if err = s.db.QueryRowContext(ctx, "SELECT epoch, seq FROM meta WHERE id = 1").Scan(&epoch, &latest); err != nil {
		return nil, since, false, "", fmt.Errorf("changes since %d: meta: %w", since, err)
	}

	// Fetch one extra row to learn whether more remain, without a second query.
	rows, err := s.db.QueryContext(ctx, "SELECT path, hash, seq FROM files WHERE seq > ? ORDER BY seq LIMIT ?", since, limit+1)
	if err != nil {
		return nil, since, false, "", fmt.Errorf("changes since %d: %w", since, err)
	}
	defer func() { _ = rows.Close() }()

	changes = []Change{}

	for rows.Next() {
		var c Change
		if err := rows.Scan(&c.Path, &c.Hash, &c.Seq); err != nil {
			return nil, since, false, "", fmt.Errorf("changes since %d: %w", since, err)
		}
		changes = append(changes, c)
	}
	if err := rows.Err(); err != nil {
		return nil, since, false, "", fmt.Errorf("changes since %d: %w", since, err)
	}

	more = len(changes) > limit
	if more {
		changes = changes[:limit]
	}

	next = min(since, latest)
	if len(changes) > 0 {
		next = changes[len(changes)-1].Seq
	}

	return changes, next, more, epoch, nil
}

// Ping checks the database answers.
func (s *Store) Ping(ctx context.Context) error {
	return s.db.PingContext(ctx)
}

// GetBlob returns the content for hash, or ErrNotFound.
func (s *Store) GetBlob(ctx context.Context, hash string) ([]byte, error) {
	var content []byte

	err := s.db.QueryRowContext(ctx, "SELECT data FROM blobs WHERE hash = ?", hash).Scan(&content)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("get blob %s: %w", hash, err)
	}

	return content, nil
}

// GC deletes unreferenced blobs touched before cutoff (I8). Returns rows deleted.
func (s *Store) GC(ctx context.Context, cutoff time.Time) (int64, error) {
	res, err := s.db.ExecContext(ctx,
		`DELETE FROM blobs
		 WHERE touched < ?
		   AND hash NOT IN (SELECT hash FROM files WHERE hash IS NOT NULL)`,
		cutoff.Unix())
	if err != nil {
		return 0, fmt.Errorf("gc: %w", err)
	}

	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("gc: rows affected: %w", err)
	}

	return n, nil
}
