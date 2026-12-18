# M2-08: M2 sign-off

## Spec

specs/server.md §8: each milestone ends with every acceptance test for it passing. M2 covers routes, auth, path normalisation, error format, I7 and all of api.md §4.

## Scope

1. Check that every server.md §9 acceptance test in M2's scope has a passing HTTP-level test:

   | server.md §9 | Test |
   |---|---|
   | 1 Create | `TestPut_HTTP_CreateUpdate` |
   | 2 Update | `TestPut_HTTP_CreateUpdate` |
   | 3 Conflict | `TestPut_HTTP_Conflict` |
   | 4 Idempotent retry | `TestPut_HTTP_IdempotentRetry` |
   | 5 Delete | `TestDelete_HTTP` |
   | 6 Recreate | `TestPut_HTTP_Recreate` |
   | 7 Case collision | `TestPut_HTTP_CaseCollision` |
   | 8 NFD path | `TestPut_HTTP_NFDPath` |
   | 9 Paging | `TestChanges_HTTP` covers HTTP paging; `TestChanges_Paging` covers the 500/500/200 store case |
   | 11 Auth | `TestAuth` |
   | 12 Bad path | `TestPut_HTTP_InvalidPath` |

   server.md §9.10 (GC) belongs to M1 and M3.
2. No `t.Skip` remains in `internal/api`.
3. No handler returns `501 not_implemented`. Delete `notImplemented` once it's unused.
4. The specs match the behaviour. The Q1–Q13 decisions were written into server.md §3, api.md §3–§4 and server.md §9 on 2026-12-18. Any later change to them updates the spec in the same change (CLAUDE.md).
5. `gofmt -l .` prints nothing, and `go vet ./...` and `go test -race ./...` pass.
6. Tick M2 in specs/server.md §8.

## Acceptance criteria

- All of the above hold on the branch that closes M2.
