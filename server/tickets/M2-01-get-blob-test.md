# M2-01: Test `GET /v1/blobs/{hash}`

## Spec

specs/api.md §4 `GET /v1/blobs/{hash}`:

- `200`: the raw bytes, with `ETag: "<hash>"` and `Cache-Control: private, max-age=31536000, immutable`.
- `404 not_found`: the blob was pruned or never existed. A malformed hash also gets `404`, since no blob can have it.

## Current state

`handleGetBlob` is implemented and already returns `404` for anything not in the table. `TestGetBlob_HTTP` in `internal/api/api_test.go` is skipped.

## Scope

1. Unskip and write `TestGetBlob_HTTP`. It goes through `httptest.NewServer` against a real store (CLAUDE.md).
2. Put content through the store or `PUT`, then fetch it by hash.

## Acceptance criteria

- Known hash: `200`, body equals the stored bytes, `ETag` is the hash in double quotes, and `Cache-Control` matches the spec string exactly.
- Unknown well-formed hash: `404` with body `{"error": "not_found", "message": ...}`.
- Malformed hash (e.g. `xyz`): `404 not_found`.
- No token: `401` (already covered by `TestAuth`, so no new test is needed).

## Decisions

- **Q1.** A malformed hash returns `404 not_found`. There's no separate validation.
