# obsidian-syncd — Server spec

Status: draft v0.3 (2026-12-21). Scope: the Go server in `server/`. Read [api.md](api.md) first: it is the contract this server implements, and its goal and non-goals apply here.

## 1. Decisions

| Decision | Reason |
|---|---|
| Go stdlib `net/http` (1.22+ routing patterns) | No framework needed for ~6 routes |
| SQLite via `modernc.org/sqlite` (pure Go, no cgo) | One file, transactional, an index gives the change feed for free |
| File content stored in SQLite, addressed by SHA-256 | Blob and metadata commit atomically; one file to back up; renames and duplicates cost nothing |
| One global monotonic `seq` | Clients catch up with `seq > cursor`; no clock comparison |
| Single DB connection (`SetMaxOpenConns(1)`) + DSN `_txlock=immediate` | Serialises writes, so `seq` commits in order (see I3) |
| Optimistic concurrency with `If-Match` / `If-None-Match` and `412` | Standard HTTP; the ETag is the content hash |
| Whole-file uploads, no diffs | Notes are KB-sized; diffs add failure modes |
| No Temporal, no Postgres, no KV store | Every operation is a millisecond request; one user |

## 2. Data model

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE meta (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL,
  epoch TEXT NOT NULL               -- 32 lowercase hex chars; identifies this copy of the history (I10)
);
-- Migration 0002 adds epoch with a constant default, then sets it to lower(hex(randomblob(16))),
-- because ALTER TABLE ADD COLUMN can't take a non-constant default.
INSERT INTO meta (id, seq) VALUES (1, 0);

CREATE TABLE blobs (
  hash    TEXT PRIMARY KEY,          -- lowercase hex sha256 of data
  data    BLOB NOT NULL,
  size    INTEGER NOT NULL,
  touched INTEGER NOT NULL           -- unix seconds; last time a file row started or stopped pointing here
);

CREATE TABLE files (
  path    TEXT PRIMARY KEY,          -- normalised vault-relative path (see api.md §3)
  hash    TEXT REFERENCES blobs(hash), -- NULL = deleted (tombstone)
  seq     INTEGER NOT NULL UNIQUE,
  device  TEXT NOT NULL,             -- X-Device-Id of the last writer, for debugging
  updated INTEGER NOT NULL           -- unix seconds, server clock, informational only
);
CREATE INDEX files_seq ON files(seq);
CREATE INDEX files_path_nocase ON files(path COLLATE NOCASE);
```

Migrations: embed SQL files with `embed`, track the version in `PRAGMA user_version`. No migration library.

## 3. Invariants

Each one needs at least one test, which cites the invariant's ID. IDs are stable: never renumber or reuse one.

Before changing any sync logic, ask: *what does a device that was offline see on its next `Changes` call?*

- **I1.** Every write (create, update, delete) increments `meta.seq` by exactly 1 and stamps the affected row with the new value, in one transaction.
- **I2.** `files.seq` values are unique, and the row's `seq` is the seq of its latest write.
- **I3.** A transaction that takes seq `n` commits before any transaction that takes `n+1`. (Guaranteed by the single connection and `BEGIN IMMEDIATE`.)
- **I4.** Each `files.hash` that is not NULL refers to an existing blob, and `sha256(blobs.data) == blobs.hash`.
- **I5.** Deleting a file keeps its row as a tombstone (`hash = NULL`). Tombstones are never removed in the MVP.
- **I6.** Writes are idempotent. Under `If-Match`, a PUT whose body hash equals the current hash returns `200` with the current seq and does not increment seq. Under `If-None-Match: *`, a live file is always a failed precondition (`412`), even with identical content (RFC 9110 gives a failed `If-None-Match` no `2xx`); a tombstone still allows the create. A DELETE of an existing tombstone returns `200` and does not increment seq. This lets clients retry safely after a lost response.
- **I7.** No two live (not tombstoned) paths are equal case-insensitively. iOS filesystems are case-insensitive, so `Note.md` and `note.md` cannot coexist there. Known limit (MVP): the check uses SQLite `COLLATE NOCASE`, which folds ASCII only, so `Été.md` and `été.md` are not detected. Fix this if non-ASCII names collide in practice.
- **I8.** A blob is deleted only if no `files` row references it and `touched` is older than the retention period.
- **I9.** No live path is a folder prefix of another live path, compared case-insensitively: no filesystem can hold a file and a folder with the same name. For example, `f.md` and `F.md/g.md` can't both be live, but `f.md` and `f.mdx` can. Tombstones never block. Known limit (MVP): same as I7, ASCII-only case folding.
- **I10.** Writes, deletes, GC and restarts never change `meta.epoch`. Only the restore step does (the README's `UPDATE meta SET epoch = …`, run while syncd is stopped). So `Changes` can read the epoch and the rows separately.

## 4. Write path

**PUT** runs these steps in one `BEGIN IMMEDIATE` transaction:

1. Hash the body.
2. Read the current row.
3. Apply I6. It applies only to `If-Match`; if it applies, stop and return `200`.
4. Check the precondition, then I7, then I9. The first that fails decides the response.
5. Insert the blob (`ON CONFLICT DO NOTHING`) and set `touched = now` on both the new blob and the replaced one.
6. Increment `meta.seq`.
7. Upsert the row.
8. Commit.

**DELETE** sets `touched = now` on the blob the row pointed to, so GC can remove it after the retention period.

## 5. Background jobs

- **Blob GC:** runs every 24h from a `time.Ticker` goroutine, and once at startup:
  `DELETE FROM blobs WHERE touched < :cutoff AND hash NOT IN (SELECT hash FROM files WHERE hash IS NOT NULL)`
  with `cutoff = now - SYNC_BLOB_RETENTION`. Log the number of deleted rows.
  The startup run happens in the background, so the server accepts requests straight away. A failed run is logged at Error and the loop carries on; GC never stops the server. The loop stops when its context is cancelled, and a run in progress finishes or aborts before the store is closed.
- **Backups:** out of scope for the binary. Document in the README: `sqlite3 vault.db "VACUUM INTO '/backups/vault-$(date +%F).db'"` from cron (`%` escaped as `\%` in the crontab). Not `.backup`: under steady writes it can restart indefinitely, and a killed run leaves a file that passes `integrity_check` but has no tables.

## 6. Configuration (env vars)

| Var | Default | Notes |
|---|---|---|
| `SYNC_ADDR` | `127.0.0.1:8080` | Listen address |
| `SYNC_DB` | `./vault.db` | SQLite file path |
| `SYNC_TOKEN` | none (required) | Refuse to start if empty, under 32 bytes, or containing whitespace |
| `SYNC_MAX_BYTES` | `52428800` (50 MiB) | Max upload size |
| `SYNC_BLOB_RETENTION` | `720h` | `time.ParseDuration` format |
| `SYNC_SHUTDOWN_TIMEOUT` | `10s` | `time.ParseDuration` format. How long shutdown waits for in-flight requests |

**Validation.** If any variable is set but invalid, syncd refuses to start: it exits non-zero with a message naming the variable and the problem, and reports every problem at once. Zero or negative sizes and durations are invalid. An empty value counts as unset, so the default applies, except `SYNC_TOKEN`, which stays required. Errors and logs never include the token's value.

### Logging

`log/slog` with the text handler, to stderr, which journald captures.

- **Requests:** one line per request, at Info, written by middleware that wraps the whole server outside auth, so `401`s and the router's own `404`/`405`s are logged too. Fields: `method`, `path` (decoded, as the router sees it), `status` (an implicit `200` is logged as `200`), `duration_ms`, and `device` (the `X-Device-Id` header, only if it is a valid device ID, since the header is unauthenticated). A handler that panics is logged with status `500`. The middleware never changes a response.
- **Never logged:** the `Authorization` header, the token, query strings or request and response bodies.
- Startup, shutdown and GC are logged too. The startup line has the listen address, DB path, max bytes and blob retention.

### HTTP server

`ReadHeaderTimeout` 10s and `IdleTimeout` 120s. There's no `ReadTimeout` or `WriteTimeout`, so slow uploads of up to `SYNC_MAX_BYTES` still complete. It's reachable only over the tailnet.

### Shutdown

On SIGINT or SIGTERM:

1. Stop accepting new connections.
2. Wait up to `SYNC_SHUTDOWN_TIMEOUT` for in-flight requests.
3. Stop the GC loop.
4. Close the store.
5. Exit `0`.

If the timeout expires, close the remaining connections, log a warning, still close the store, and exit `1`. A second SIGINT or SIGTERM during the wait does the same straight away. A write that's cut off is rolled back by SQLite, and the client retries. The store is closed only once every handler has returned and the GC loop has stopped. A request that reaches syncd after the wait has ended gets `503 unavailable` (JSON error body, message `shutting down`).

A SIGINT or SIGTERM that arrives while syncd is still starting (before it listens, e.g. during the store open) is a clean stop: log `shutting down` and exit `0`. An open or listen failure with no signal still exits `1`.

Exit codes: `0` clean shutdown; `1` runtime failure (shutdown timeout expired or cut short, store failed to open or close, listen failed); `2` invalid config, before the DB is opened.

## 7. Project layout

Relative to `server/`:

```
cmd/syncd/main.go        config, wiring, graceful shutdown (SIGINT/SIGTERM)
internal/store/          SQLite: migrations, Changes, GetBlob, Put, Delete, GC
internal/api/            HTTP handlers, auth middleware, path normalisation
internal/store/migrations/*.sql
```

Two packages. No interfaces unless a test needs one. Use `log/slog` for logging.

## 8. Milestones

Each milestone ends with every acceptance test for it passing.

- [x] **M1: Store.** Schema, migrations, `Put`, `Delete`, `Changes`, `GetBlob`. Covers I1–I6 and I8.
- [x] **M2: API.** Routes, auth, path normalisation, error format. Covers I7, I9 and all of api.md §4.
- [x] **M3: Operable.** Config, graceful shutdown, GC ticker, `/healthz`, and a README covering:
  1. Generate a token: `openssl rand -hex 32`
  2. Run: `SYNC_TOKEN=<token> ./syncd`
  3. Expose on the tailnet: `tailscale serve --bg 8080` (check the syntax against `tailscale serve --help`)
  4. Back up: the `VACUUM INTO` cron line from §5
- [ ] **M4: Push (post-MVP).** `GET /v1/ws` sends `{"seq": n}` after each commit.

## 9. Acceptance tests

Given / When / Then. Each becomes at least one Go test, which cites the test's ID. IDs are stable: never renumber or reuse one, and give a new test the next free number.

- **AT1. Create:** given an empty DB, when a client does PUT `a.md` with `If-None-Match: *`, then the response is `201` with seq 1, and `/changes?since=0` returns `a.md`.
- **AT2. Update:** given `a.md` at hash H1, when a client does PUT with `If-Match: "H1"` and new content, then the response is `200` with seq 2.
- **AT3. Conflict:** given `a.md` at H2, when a client does PUT with `If-Match: "H1"`, then the response is `412` with `current_hash: H2` and seq is unchanged.
- **AT4. Idempotent retry:** given `a.md` at H2, when a client does PUT with the H2 content and `If-Match: "H1"`, then the response is `200` and seq is unchanged.
- **AT5. Delete:** given `a.md` at H2, when a client does DELETE with `If-Match: "H2"`, then `/changes` returns `a.md` with `hash: null`.
- **AT6. Recreate:** given a tombstoned `a.md`, when a client does PUT with `If-None-Match: *`, then the response is `201`.
- **AT7. Case collision:** given `Note.md`, when a client does PUT `note.md` with `If-None-Match: *`, then the response is `409 case_collision`.
- **AT8. NFD path:** when a client does PUT with an NFD-encoded `café.md`, then the stored path is NFC, and a later PUT with the NFC form matches the same row.
- **AT9. Paging:** given 1200 writes, when a client pages `/changes` with `limit=500`, then it gets 500, 500 and 200 rows, with `more` true, true, false.
- **AT10. GC:**
    - Given a blob that is unreferenced and was touched 31 days ago, when GC runs, then the blob is deleted.
    - Given a blob that is unreferenced and was touched 1 day ago, when GC runs, then the blob is kept.
- **AT11. Auth:** when a client sends no token or a wrong token, then the response is `401`.
- **AT12. Bad path:** when a client does PUT `%2E%2E/x.md` (an encoded `..`) or `.obsidian/app.json`, then the response is `400 invalid_path`. (A literal `../x.md` never reaches the handler; see api.md §3.)
- **AT13. Path conflict:** given `f.md`, when a client does PUT `f.md/g.md` with `If-None-Match: *`, then the response is `409 path_conflict` with `existing_path: "f.md"` and seq is unchanged. Given `f.md/g.md`, a PUT of `f.md` gets the same with `existing_path: "f.md/g.md"`.
- **AT14. Create retry:** given a live `a.md` at H1, when a client does PUT with the H1 content and `If-None-Match: *`, then the response is `412` with `current_hash: H1`, and seq is unchanged.
- **AT15. Config:** given invalid values (`SYNC_MAX_BYTES=abc`, `0` or `-1`; `SYNC_BLOB_RETENTION=1d`, `0s` or `-1h`; `SYNC_SHUTDOWN_TIMEOUT=x`; no token; a 31-byte token; a token containing whitespace), syncd refuses to start with an error naming the variable. Given only a valid token, every other value is its default.
- **AT16. Request log:** when a client makes a request, one log line records the method, path, status, duration and device ID, and the token never appears in the log. That includes a `401` with a wrong token.
- **AT17. GC schedule:** GC runs once at start, then on every tick. A failing run is logged and doesn't stop later runs. After the context is cancelled, the loop returns and no further run starts.
- **AT18. Graceful shutdown:** given an in-flight request when shutdown starts, it completes with its normal response, new connections are refused, and the store is closed after it. Given a request still running when the timeout expires, shutdown still completes and closes the store.
- **AT19. Epoch:** given a DB that was restored and had its epoch changed with the README line, `GET /v1/changes` returns the new epoch. Given any number of writes, deletes, GC runs and restarts without a restore, the epoch doesn't change.
- **AT20. Cursor past the end:** given a DB that was restored without a new epoch, `GET /v1/changes` with a `since` above its latest seq returns no changes and `next` equal to that latest seq, so `next < since`. Given a `since` equal to the latest seq, `next` is `since`.

## 10. Decisions log

None open.

- **Tombstone pruning: never** (2026-12-16). A tombstone is one small row, so 10,000 deletes is about 1 MB. Pruning would let a long-offline device miss deletes.
- **`BEGIN IMMEDIATE`: set through the DSN** (2026-12-16). Every transaction starts with `_txlock=immediate` (verified in the modernc v1.64.0 source).
- API-level decisions are in api.md §5.
