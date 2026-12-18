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

	_ "modernc.org/sqlite" // registers the "sqlite" driver
)

//go:embed migrations/*.sql
var migrations embed.FS

var ErrNotFound = errors.New("not found")

// ConflictError is returned when a precondition fails (HTTP 412).
type ConflictError struct {
	CurrentHash *string // nil = no row, or a tombstone
	Seq         int64
}

func (e *ConflictError) Error() string { return "conflict" }

// CaseCollisionError is returned when another live path differs only by case (I7, HTTP 409).
type CaseCollisionError struct {
	ExistingPath string
}

func (e *CaseCollisionError) Error() string { return "case collision with " + e.ExistingPath }

// Precondition contains exactly one of BaseHash or MustNotExist.
type Precondition struct {
	BaseHash     string // If-Match: current live hash must equal this
	MustNotExist bool   // If-None-Match: *: no row, or a tombstone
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
	Unchanged bool // true when I6 applied: same content, seq not incremented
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

// Put writes data at path if pre holds (SPEC.md §7 PUT, write steps 1-8).
// Returns *ConflictError when the precondition fails.
func (s *Store) Put(ctx context.Context, path, device string, data []byte, pre Precondition) (PutResult, error) {
	// Hash content
	sum := sha256.Sum256(data)
	newHash := hex.EncodeToString(sum[:])

	// Begin transaction
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return PutResult{}, fmt.Errorf("put %s: %w", path, err)
	}
	defer func() { _ = tx.Rollback() }()

	// No row: currentHash is nil and currentSeq is 0
	// Tombstone: row exists with hash is NULL, so currentHash is nil
	// Live: currentHash is set

	// Read current row
	var (
		currentHash *string
		currentSeq  int64
	)
	err = tx.QueryRowContext(ctx, "SELECT hash, seq FROM files WHERE path = ?", path).Scan(&currentHash, &currentSeq)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return PutResult{}, fmt.Errorf("put %s: read current: %w", path, err)
	}

	// Idempotent retry check
	if currentHash != nil && *currentHash == newHash {
		return PutResult{Path: path, Hash: newHash, Seq: currentSeq, Unchanged: true}, nil
	}

	// Precondition check
	canCreate := pre.MustNotExist && currentHash == nil
	canUpdate := pre.BaseHash != "" && currentHash != nil && *currentHash == pre.BaseHash
	if !canCreate && !canUpdate {
		return PutResult{}, &ConflictError{CurrentHash: currentHash, Seq: currentSeq}
	}

	// Case-collision check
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

	now := time.Now().Unix()

	// Upsert blob
	if _, err = tx.ExecContext(ctx, `INSERT INTO blobs (hash, data, size, touched) VALUES (?, ?, ?, ?) ON CONFLICT (hash) DO UPDATE SET touched = excluded.touched`, newHash, data, len(data), now); err != nil {
		return PutResult{}, fmt.Errorf("put %s: insert blob: %w", path, err)
	}

	// Start GC clock on old blob
	if currentHash != nil {
		if _, err = tx.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", now, *currentHash); err != nil {
			return PutResult{}, fmt.Errorf("put %s: touch old blob: %w", path, err)
		}
	}

	// Allocate seq
	var seq int64
	if err = tx.QueryRowContext(ctx, "UPDATE meta SET seq = seq + 1 WHERE id = 1 RETURNING seq").Scan(&seq); err != nil {
		return PutResult{}, fmt.Errorf("put %s: next seq: %w", path, err)
	}

	// Upsert file row
	if _, err = tx.ExecContext(ctx,
		`INSERT INTO files (path, hash, seq, device, updated) VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT (path) DO UPDATE SET
		   hash = excluded.hash, seq = excluded.seq, device = excluded.device, updated = excluded.updated`,
		path, newHash, seq, device, now); err != nil {
		return PutResult{}, fmt.Errorf("put %s: upsert file: %w", path, err)
	}

	// Commit
	if err = tx.Commit(); err != nil {
		return PutResult{}, fmt.Errorf("put %s: commit: %w", path, err)
	}

	return PutResult{Path: path, Hash: newHash, Seq: seq}, nil
}

// Delete tombstones path if baseHash matches. Returns the row's seq.
// Errors: ErrNotFound (never existed), *ConflictError (base mismatch).
func (s *Store) Delete(ctx context.Context, path, device, baseHash string) (int64, error) {
	// Begin transaction
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("delete %s: %w", path, err)
	}
	defer func() { _ = tx.Rollback() }()

	// Read current row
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

	// Idempotent retry check
	if currentHash == nil {
		return currentSeq, nil
	}

	// Precondition check
	if *currentHash != baseHash {
		return 0, &ConflictError{CurrentHash: currentHash, Seq: currentSeq}
	}

	now := time.Now().Unix()

	// Start GC clock on old blob
	// Keep the blob: a v2 merge may need it as a base. Start its GC clock (I8).
	if _, err := tx.ExecContext(ctx, "UPDATE blobs SET touched = ? WHERE hash = ?", now, *currentHash); err != nil {
		return 0, fmt.Errorf("delete %s: touch old blob: %w", path, err)
	}

	// Allocate seq
	var seq int64
	if err := tx.QueryRowContext(ctx, "UPDATE meta SET seq = seq + 1 WHERE id = 1 RETURNING seq").Scan(&seq); err != nil {
		return 0, fmt.Errorf("delete %s: next seq: %w", path, err)
	}

	// Tombstone file row
	// Keep the row as a tombstone so other devices learn of the delete (I5).
	if _, err := tx.ExecContext(ctx,
		"UPDATE files SET hash = NULL, seq = ?, device = ?, updated = ? WHERE path = ?",
		seq, device, now, path); err != nil {
		return 0, fmt.Errorf("delete %s: tombstone: %w", path, err)
	}

	// Commit
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("delete %s: commit: %w", path, err)
	}

	return seq, nil
}

// Changes returns up to limit rows with seq > since, ascending.
// next is the last returned seq (or since if none); more is true if rows remain.
func (s *Store) Changes(ctx context.Context, since int64, limit int) (changes []Change, next int64, more bool, err error) {
	if limit <= 0 {
		return nil, 0, false, fmt.Errorf("changes: limit must be positive, got %d", limit)
	}

	rows, err := s.db.QueryContext(ctx, "SELECT path, hash, seq FROM files WHERE seq > ? ORDER BY seq LIMIT ?", since, limit+1)
	if err != nil {
		return nil, since, false, fmt.Errorf("changes since %d: %w", since, err)
	}
	defer func() { _ = rows.Close() }()

	changes = []Change{}

	for rows.Next() {
		var c Change
		if err := rows.Scan(&c.Path, &c.Hash, &c.Seq); err != nil {
			return nil, since, false, fmt.Errorf("changes since %d: %w", since, err)
		}
		changes = append(changes, c)
	}
	if err := rows.Err(); err != nil {
		return nil, since, false, fmt.Errorf("changes since %d: %w", since, err)
	}

	more = len(changes) > limit
	if more {
		changes = changes[:limit]
	}

	next = since
	if len(changes) > 0 {
		next = changes[len(changes)-1].Seq
	}

	return changes, next, more, nil
}

// Ping checks the database answers (used by GET /healthz).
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
