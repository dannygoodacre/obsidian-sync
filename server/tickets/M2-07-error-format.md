# M2-07: Error format for router responses

## Spec

specs/api.md §4: **Error body** (every 4xx/5xx, including the router's own responses): `{"error": "<code>", "message": "<human text>"}`. An unknown route is `404 not_found`; a wrong method on a known route is `405 method_not_allowed`.

## Current state

Handlers use `writeError`, so their errors already match. The router produces some responses itself, as plain text. I verified this in a scratch program on Go 1.27:

| Request | Response today |
|---|---|
| `POST /v1/files/a.md` (wrong method) | `405`, `text/plain`, body `Method Not Allowed` |
| Unknown route under `/v1/` | `404`, `text/plain` (Go's default; I haven't tested this exact case here) |

Literal `..` or `//` gives a `307` redirect. That's not an error, so it's out of scope (api.md §3).

## Scope

1. Make router-generated `404` and `405` responses under `/v1/` use `writeError` with `not_found` and `method_not_allowed`.
   - Keep the `Allow` header on `405`. Go sets it, and HTTP requires it on a `405`.
   - Auth still runs first, so a request with no token to an unknown route gets `401`.
2. Add tests for each case.

## Acceptance criteria

- `POST /v1/files/a.md` with a valid token gives `405`, `Content-Type: application/json`, `{"error": "method_not_allowed", ...}`, and an `Allow` header.
- `GET /v1/nope` with a valid token gives `404`, `Content-Type: application/json`, `{"error": "not_found", ...}`.
- Existing codes are unchanged: `unauthorized`, `bad_request`, `invalid_path`, `not_found`, `precondition_required`, `conflict`, `case_collision`, `too_large`, `internal`.

## Decisions

- **Q13.** The router's `404` and `405` use the JSON error format, with the codes `not_found` and `method_not_allowed`.
