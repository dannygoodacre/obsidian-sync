# M2-02: Path normalisation

## Spec

specs/api.md §3. The server normalises each path, then validates it. If validation fails it returns `400 invalid_path`.

- Normalise to Unicode NFC (`golang.org/x/text/unicode/norm`).
- Paths are relative and use `/` as the separator.
- A path must not start with `/`, contain an empty, `.` or `..` segment, or contain a backslash or NUL.
- No segment starts with `.` (this excludes `.obsidian/`, `.trash/` and `.git/`).
- At most 1024 bytes.
- Literal `.`, `..` and empty segments in the URL are resolved by URL normalisation before routing (`307` from `ServeMux`). Percent-encoded forms (`%2E%2E`) reach the handler and get `400 invalid_path`.

`golang.org/x/text` is listed in api.md §3, so adding it needs no approval (CLAUDE.md).

## Current state

`normalizePath` in `internal/api/path.go` is a stub. `TestNormalizePath` in `path_test.go` has a full table and is skipped.

## Scope

1. `go get golang.org/x/text` from `server/`.
2. Implement `normalizePath`. Every failure wraps `errInvalidPath`.
3. Unskip `TestNormalizePath`. Keep its `../x.md` and `a//b.md` cases: at unit level they still have to be rejected, because the encoded forms reach the handler decoded.
4. The table's comment on `../x.md` cites server.md §9.12. server.md §9.12 now uses the encoded form, so update the comment.

## Acceptance criteria

- Every valid case in the table returns the expected NFC path.
- Every invalid case returns an error that satisfies `errors.Is(err, errInvalidPath)`.
- NFD `cafe\u0301.md` normalises to NFC `caf\u00e9.md` (server.md §9.8, unit level).
- `../x.md` and `.obsidian/app.json` are rejected at unit level.

## Verified router behaviour (Go 1.27 `ServeMux`)

`normalizePath` only sees what the router passes to the handler. I tested this in a scratch program:

| Request path | Result |
|---|---|
| `/v1/files/../x.md` | `307` redirect to `/v1/x.md`. The handler never runs. |
| `/v1/files/a/../b.md` | `307` redirect to `/v1/files/b.md` |
| `/v1/files/a//b.md` | `307` redirect to `/v1/files/a/b.md` |
| `/v1/files/%2E%2E/x.md` | Reaches the handler as `../x.md` |
| `/v1/files/a%2Fb.md` | Reaches the handler as `a/b.md` |
| `/v1/files/.obsidian/app.json` | Reaches the handler unchanged |

## Decisions

- **Q2.** Keep the router's redirect for literal dot and empty segments. This is standard URL normalisation (RFC 3986 §5.2.4). api.md §3 and server.md §9.12 were updated to match.
