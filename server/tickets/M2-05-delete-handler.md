# M2-05: `DELETE /v1/files/{path...}`

## Spec

specs/api.md §4 `DELETE /v1/files/{path...}`. `If-Match: "<base hash>"` is required, in the same format as for PUT. Missing: `428 precondition_required`. Malformed, or `If-None-Match` sent: `400 bad_request`.

- `200`: returns `{"path", "seq"}`. This includes deleting an existing tombstone (I6).
- `412 conflict`: the base doesn't match. Same body as for PUT, including `message`.
- `404 not_found`: the path never existed.

The delete sets `touched = now` on the blob the row pointed to. `store.Delete` already does this.

Also from api.md §4: `X-Device-Id` follows the same rule as PUT (1–64 bytes of printable ASCII, required on writes). Validation order: auth, path, device ID, precondition, then the store.

## Current state

`handleDelete` is a stub that returns `501`. `store.Delete` returns `ErrNotFound`, `*ConflictError` or the row's seq.

## Scope

1. Path: `normalizePath`, with failure giving `400 invalid_path`.
2. Device: `deviceID`, with failure giving `400 bad_request`.
3. Precondition: the M2-03 parser in its DELETE form.
4. Call `store.Delete`, then map the result:
   - `store.ErrNotFound` gives `404 not_found`.
   - `*store.ConflictError` gives `412` with `conflictBody`.
   - Any other error gives `500`.
5. Success: `200` with `deleteBody` (normalised path and seq).

## Tests

Unskip `TestDelete_HTTP`, and split it if that's clearer:

- server.md §9.5: `a.md` at H2, `DELETE` with `If-Match: "H2"` gives `200`, and `/changes` returns `a.md` with `hash: null`.
- Stale `If-Match` gives `412` with `message` and `current_hash`, and seq is unchanged.
- Unknown path gives `404 not_found`.
- Deleting an existing tombstone gives `200` with the same seq, and seq is unchanged (I6).
- No `If-Match` gives `428`. `If-None-Match: *` gives `400`.
- No `X-Device-Id` gives `400`.

## Decisions

- **Q5, Q6** (shared with M2-04). Same validation order. The `412` body includes `message`.
- **Q10.** Missing `If-Match` gives `428`. `If-None-Match` on DELETE gives `400`.
