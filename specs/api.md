# obsidian-syncd — API contract

Status: draft v0.3 (2026-12-21), implemented by server 0.2.0 and later. The draft number counts revisions of this document and is separate from server and plugin release versions. This is the contract between the server ([server.md](server.md)) and the Obsidian plugin ([plugin.md](plugin.md)). A change here can break both sides, so treat every change as a possible breaking change and update both implementations together.

## 1. Goal

Sync one Obsidian vault between one user's devices (Linux desktop, iPhone, home server) through a single self-hosted Go binary and an Obsidian plugin. Replaces a CouchDB-based plugin that is clunky and unreliable.

## 2. Non-goals (MVP)

Do not build these. If a task seems to need one, stop and ask.

- Multiple users or vaults
- Automatic merging (conflicts are resolved by conflict copies on the client)
- Real-time push (WebSocket is server milestone M4)
- TLS termination. `tailscale serve` provides HTTPS on the tailnet and proxies to `127.0.0.1:8080`
- Syncing `.obsidian/` settings
- End-to-end encryption
- Diffs on the wire or in storage
- An admin UI

## 3. Paths

The server normalises each path, then validates it. If validation fails, it returns `400 invalid_path`.

- Normalise to Unicode NFC (`golang.org/x/text/unicode/norm`). iOS can produce NFD filenames.
- Paths are relative and use `/` as the separator.
- A path must not:
  - start with `/`
  - contain an empty, `.` or `..` segment
  - contain a backslash or NUL
  - contain invalid UTF-8: JSON can't represent it, so different paths would look the same in `/v1/changes`
- No segment starts with `.` (this excludes `.obsidian/`, `.trash/` and `.git/`).
- At most 1024 bytes.

Literal `.` and `..` segments and empty segments (`a//b`) in the request URL are resolved by URL normalisation (RFC 3986 §5.2.4) before routing: clients resolve them before sending, and Go's `ServeMux` answers any that remain with a `307` redirect to the cleaned path. Percent-encoded forms (`%2E%2E`) are not resolved; they reach the handler and get `400 invalid_path`.

## 4. HTTP API

All routes are under `/v1`. Requests and responses use JSON unless the route carries file bytes.

**Headers on every `/v1` request**
- `Authorization: Bearer <SYNC_TOKEN>`, compared in constant time. If it's missing or wrong: `401 unauthorized`.
- `X-Device-Id: <string>`, 1–64 bytes of printable ASCII with no spaces (`0x21`–`0x7E`). It's required on writes. If it's missing, invalid or sent more than once on a write: `400 bad_request`.

**Error body** (every 4xx/5xx, including the router's own responses): `{"error": "<code>", "message": "<human text>"}`. Some errors add fields (`412` and `409` below). An unknown route is `404 not_found`; a wrong method on a known route is `405 method_not_allowed`. An unexpected server error is `500 internal`, with the details logged rather than returned.

**Validation order.** When a request has several problems, the first check that fails decides the response: auth (`401`), path (`400 invalid_path`), device ID (`400 bad_request`), precondition headers (`428` or `400`), `Content-Range` on a PUT (`400`), body size (`413`), then the write itself (`412`, then `409 case_collision`, then `409 path_conflict`).

### GET /v1/changes?since={seq}&limit={n}

Returns rows with `seq > since`, in ascending seq order. `limit` defaults to 500 and can be at most 1000. Tombstones are included.

```json
{
  "changes": [
    {"path": "ideas.md", "hash": "9c2...", "seq": 44},
    {"path": "todo.md",  "hash": null,     "seq": 45}
  ],
  "next": 45,
  "more": false,
  "epoch": "3f1c9a47be0d4e2a8c5b6d7e90a1f2b3"
}
```

`next` is the seq of the last change returned. If there were none it is `since`, or the server's latest seq if that is lower (2026-12-23), which happens only when the server was restored. The client saves `next` only after applying every change.

`epoch` is in every response, including an empty one. It is 32 lowercase hex characters that identify this copy of the vault's history. It stays the same across writes, deletes and restarts, and changes only when the server is restored from a backup (server I10), because a restore moves `seq` backwards and a saved cursor then points past rows that don't exist yet.

**Client rule:** the client saves the epoch with its cursor. If a response has a different epoch from the saved one, or `next < since`, it discards the cursor and re-syncs from `since=0`, once the user agrees if both sides have files (2026-12-23, plugin.md). It compares each local file with the server by hash, treats any difference as a conflict (conflict copies), and never overwrites a local file. `next < since` is the backstop if the restore step that changes the epoch was forgotten. It works only until new writes take the server's seq up to the client's cursor, and the first device to re-sync can be the one that writes them, so it doesn't replace that step. Servers up to 0.2.0 never send it.

### GET /v1/blobs/{hash}

- **`200`:** the raw bytes, with `ETag: "<hash>"` and `Cache-Control: private, max-age=31536000, immutable`.
- **`404 not_found`:** the blob was pruned or never existed. A malformed hash also gets `404`, since no blob can have it.

### PUT /v1/files/{path...}

The body is the raw file bytes, up to `SYNC_MAX_BYTES`. An empty body is valid (an empty file). Exactly one precondition header is required (both together is a `400`):

- `If-Match: "<base hash>"`: update. Succeeds if the current live hash equals the base. The value must be exactly one double-quoted hash (64 lowercase hex characters); anything else (unquoted, weak `W/"…"`, `*`, a list, or not a hash) is `400 bad_request`.
- `If-None-Match: *`: create. Succeeds if there is no row, or the row is a tombstone. Any value other than `*` is `400 bad_request`.

A precondition header that is present but empty, or sent more than once, is malformed (`400 bad_request`), not missing.

| Result | Status | Body |
|---|---|---|
| Created (`If-None-Match: *`, including over a tombstone) | `201` | `{"path", "hash", "seq"}` + `ETag` |
| Updated (`If-Match`) | `200` | same as above |
| Same content already there, under `If-Match` (idempotent retry) | `200` | same as above, seq unchanged |
| Precondition failed, including `If-None-Match: *` on a live file even with identical content | `412` | `{"error":"conflict","message":<text>,"current_hash":<hash or null>,"seq":<n>}` |
| No precondition header | `428` | `precondition_required` |
| Both `If-Match` and `If-None-Match`, or a malformed value | `400` | `bad_request` |
| Case collision | `409` | `case_collision`, plus `"existing_path"` |
| A file and a folder with the same path | `409` | `path_conflict`, plus `"existing_path"` |
| Too large | `413` | `too_large` |
| `Content-Range` sent, or the body can't be read in full | `400` | `bad_request` |
| Bad path | `400` | `invalid_path` |

A request that fails more than one of the precondition, case-collision and path-conflict checks gets the first in that order.

In a `412` body, `seq` is the row's seq. If the path has never existed there is no row, so `current_hash` is `null` and `seq` is `0`; a deleted file has `current_hash` `null` and its tombstone's seq.

**Partial uploads:** not supported. A PUT with a `Content-Range` header is `400 bad_request`, so part of a file never replaces the whole file.

**Incomplete body:** if reading the body fails for any reason other than size (a dropped connection, malformed chunked encoding), nothing is stored and the response is `400 bad_request`. It's a client or network fault, so it isn't logged as a server error.

**Idempotent retry:** a PUT with `If-Match` whose body hash equals the current hash returns `200` with the current seq, so clients can retry safely after a lost response (server I6, AT4). Under `If-None-Match: *` a live file is always `412`, even with identical content, because RFC 9110 allows no `2xx` for a failed `If-None-Match` (AT14). **Client rule:** a `412` whose `current_hash` equals the hash of the content the client sent means the write already happened (for example a create whose `201` was lost), so treat it as success.

**Case collision:** no two live paths may be equal case-insensitively, because iOS filesystems are case-insensitive (server I7, including its known limit).

**Path conflict:** no live path may be a folder of another live path (`f.md` and `f.md/g.md`), compared case-insensitively like a case collision, because no filesystem can hold a file and a folder with the same name (server I9, including its known limit). `existing_path` is a live path that clashes. Paths that only share a string prefix (`f.md` and `f.mdx`) don't clash.

### DELETE /v1/files/{path...}

`If-Match: "<base hash>"` is required, in the same format as for PUT. Missing: `428 precondition_required`. Malformed, or `If-None-Match` sent (even without `If-Match`): `400 bad_request`.

- **`200`:** returns `{"path", "seq"}`. This includes deleting an existing tombstone, which does not increment seq (server I6).
- **`412 conflict`:** the base doesn't match. Same body as for PUT.
- **`404 not_found`:** the path never existed.

**Known limit (MVP):** `If-Match` compares content, not versions. If a delete's response is lost and another device recreates the file with identical content before the retry, the retry deletes the recreated file. The same gap exists if another device edits the file back to earlier content: after `H1 → H2 → H1`, a stale DELETE with `If-Match: "H1"` succeeds. In both cases the content stays in blob storage until GC removes it.

### GET /healthz

No auth. Returns `200` with the plain-text body `ok` if the DB answers. If it doesn't: `503 unavailable` (JSON error body). The response is never cached (`Cache-Control: no-store`).

### Renames

There is no rename endpoint. The client does `PUT` on the new path (`If-None-Match: *`), then `DELETE` on the old path. Because content is stored by hash, the PUT stores no new blob. These two steps are not atomic. That's acceptable for the MVP: the worst case is a duplicate file the user deletes.

A case-only rename (`Note.md` to `note.md`) reverses the order: `DELETE` the old path first, then `PUT` the new one, because the PUT would otherwise hit `409 case_collision`. Other devices briefly see a delete, then a create.

Turning a file into a folder of the same name, or the reverse (`f.md` to `f.md/g.md`), also deletes first, then PUTs, because the PUT would otherwise hit `409 path_conflict`.

## 5. Decisions

- **Tombstones on first sync (`since=0`): included** (2026-12-16). It keeps one code path. When a newly linked device has a local file whose path is tombstoned on the server, the plugin can see the file was deleted elsewhere and ask the user, instead of silently bringing it back.
- **HTTPS** (2026-12-16): `tailscale serve` gives HTTPS with a real certificate at `https://<host>.<tailnet>.ts.net`, so iOS's HTTPS requirement for non-local hosts is met.
- **Vault epoch** (2026-12-21): `GET /v1/changes` returns an `epoch` so clients can detect a restored server, whose `seq` has moved backwards. Only `/v1/changes` carries it: PUT and DELETE use `If-Match` on content hashes, which stays correct after a restore. A restore sets a new epoch with one SQL line in the README, with no subcommand and no detection at startup. The client rule is in §4.
- **M2 API details** (2026-12-18): malformed headers, validation order, device ID format, router errors and case-only renames are written into §3 and §4.
