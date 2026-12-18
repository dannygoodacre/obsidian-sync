# M2-04: `PUT /v1/files/{path...}`

## Spec

specs/api.md §4 `PUT /v1/files/{path...}`. The body is the raw file bytes, up to `SYNC_MAX_BYTES`. An empty body is valid.

| Result | Status | Body |
|---|---|---|
| Written | `200` | `{"path", "hash", "seq"}` + `ETag` |
| Same content already there (I6) | `200` | same as above, seq unchanged |
| Precondition failed | `412` | `{"error":"conflict","message":<text>,"current_hash":<hash or null>,"seq":<n>}` |
| No precondition header | `428` | `precondition_required` |
| Both headers, or a malformed value | `400` | `bad_request` |
| Case collision (I7) | `409` | `case_collision`, plus `"existing_path"` |
| Too large | `413` | `too_large` |
| Bad path | `400` | `invalid_path` |

Also from api.md §4:
- `X-Device-Id`: 1–64 bytes of printable ASCII with no spaces (`0x21`–`0x7E`). Missing or invalid on a write gives `400 bad_request`.
- **Validation order:** auth, path, device ID, precondition headers, body size, then the store (`412` before `409`).

The write steps (hash, read, I6, precondition then I7, blob, seq, upsert, commit) already live in `store.Put`. This ticket only maps HTTP to `store.Put` and back.

## Current state

`handlePut` is a partial draft:
- An error from `normalizePath` currently returns `500 internal`. The spec says `400 invalid_path`.
- The device ID is read but not used, which stops the package from building (`declared and not used: id`).
- `deviceID` in `api.go` checks length only. It needs the printable-ASCII rule too.
- `conflictBody` in `api.go` has no `Message` field. The `412` body now needs one.

## Scope

Steps in the spec's validation order:

1. Path: `normalizePath(r.PathValue("path"))`, with failure giving `400 invalid_path` (M2-02).
2. Device: `deviceID(r)`, with failure giving `400 bad_request`. Add the `0x21`–`0x7E` check.
3. Precondition: the M2-03 parser. A missing precondition gives `428`, and a bad one gives `400`.
4. Body: read with a cap of `s.maxBytes` (`http.MaxBytesReader`). Over the cap gives `413 too_large`. A zero-byte body is fine.
5. Call `store.Put`, then map the result:
   - `*store.ConflictError` gives `412` with `conflictBody` (including `message`).
   - `*store.CaseCollisionError` gives `409` with `caseCollisionBody`.
   - Any other error gives `500`.
6. Success, including I6: `ETag: "<hash>"` and `200` with `putBody`. The body `path` is the normalised path.

## Tests (unskip the stubs in `api_test.go`)

| Test | Covers |
|---|---|
| `TestPut_HTTP_CreateUpdate` | server.md §9.1 create gives seq 1 and appears in `/changes`. server.md §9.2 update gives seq 2. |
| `TestPut_HTTP_Conflict` | server.md §9.3 stale `If-Match` gives `412` with `message` and `current_hash`, and seq is unchanged |
| new: `TestPut_HTTP_IdempotentRetry` | server.md §9.4 same content with a stale `If-Match` gives `200`, seq unchanged |
| new: `TestPut_HTTP_Recreate` | server.md §9.6 `If-None-Match: *` on a tombstone gives `200` (delete through the store, or via M2-05) |
| `TestPut_HTTP_PreconditionRequired` | neither header gives `428` |
| new: `TestPut_HTTP_BadPrecondition` | both headers, unquoted `If-Match`, `W/"…"`, `If-None-Match: "H"`: each gives `400 bad_request` |
| `TestPut_HTTP_MissingDeviceID` | no `X-Device-Id`, a 65-byte ID, and an ID with a space each give `400` |
| `TestPut_HTTP_TooLarge` | body over the 1 KiB test cap gives `413 too_large` |
| new: `TestPut_HTTP_EmptyBody` | zero-byte body gives `200`, with the hash of empty content |
| `TestPut_HTTP_InvalidPath` | server.md §9.12 `.obsidian/app.json` and `%2E%2E/x.md` give `400 invalid_path` |
| `TestPut_HTTP_CaseCollision` | server.md §9.7 `Note.md` then `note.md` gives `409 case_collision` with `existing_path` |
| `TestPut_HTTP_NFDPath` | server.md §9.8 PUT NFD `café.md`, then `If-Match` on the NFC form updates the same row |
| new: `TestPut_HTTP_ValidationOrder` | one request with a bad path, no precondition and an oversized body gives `400 invalid_path` |

The `call` test helper builds URLs from a path string. Check that `%2E%2E` reaches the server still encoded. If Go's client resolves it, set `req.URL.Opaque` or `RawPath` for that case.

## Decisions

- **Q5.** Validation order: auth, path, device, precondition, size, store.
- **Q6.** The `412` body includes `message`.
- **Q7.** Device ID: 1–64 bytes, printable ASCII, no spaces.
- **Q8.** An empty body is a valid PUT.
- **Q9.** `412` wins over `409`. The store already checks in this order, so no change is needed.
