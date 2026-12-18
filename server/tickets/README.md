# Tickets

M2 (API) from specs/server.md §8: routes, auth, path normalisation, error format. Covers I7 and all of api.md §4.

Already done before these tickets: routes, auth middleware (server.md §9.11), response structs, `writeJSON`/`writeError`, test helpers, `GET /healthz`, `GET /v1/changes`, and the `GET /v1/blobs/{hash}` handler.

| Ticket | Title | Depends on |
|---|---|---|
| [M2-01](M2-01-get-blob-test.md) | Test `GET /v1/blobs/{hash}` | none |
| [M2-02](M2-02-path-normalisation.md) | Path normalisation | none |
| [M2-03](M2-03-precondition-parsing.md) | Parse precondition headers | none |
| [M2-04](M2-04-put-handler.md) | `PUT /v1/files/{path...}` | M2-02, M2-03 |
| [M2-05](M2-05-delete-handler.md) | `DELETE /v1/files/{path...}` | M2-02, M2-03 |
| [M2-06](M2-06-case-collision.md) | Case collision (I7) | none |
| [M2-07](M2-07-error-format.md) | Error format for router responses | none |
| [M2-08](M2-08-m2-sign-off.md) | M2 sign-off | all of the above |

The open questions (Q1–Q13) were answered on 2026-12-18 and written into the specs. Each ticket's **Decisions** section quotes the answers that apply to it.

Every ticket is done only when `gofmt -l .` prints nothing and `go vet ./...` and `go test ./...` pass (CLAUDE.md).
