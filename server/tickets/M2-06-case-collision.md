# M2-06: Case collision (I7)

## Spec

specs/server.md §3 I7: no two live (not tombstoned) paths are equal case-insensitively. Known limit (MVP): `COLLATE NOCASE` folds ASCII only, so `Été.md` and `été.md` are not detected.

api.md §4 PUT: a case collision gives `409 case_collision`, plus `"existing_path"`. A request that fails both the precondition and I7 gets `412`. server.md §9.7: given `Note.md`, `PUT note.md` with `If-None-Match: *` gives `409 case_collision`.

api.md §4 Renames: a case-only rename does `DELETE` the old path first, then `PUT` the new one.

server.md §3: each invariant needs at least one test.

## Current state

`store.Put` checks for collisions with `COLLATE NOCASE` inside the write transaction and returns `*CaseCollisionError`. A `shortcut:` comment notes the ASCII-only limit. There is no store-level test. In a scratch run:

| Existing | PUT | Result |
|---|---|---|
| `Note.md` (live) | `note.md` | `CaseCollisionError`, seq unchanged |
| `Note.md` (tombstoned) | `note.md` | allowed |
| `Été.md` (live) | `été.md` | allowed (the accepted known limit) |

## Scope

1. Add `TestPut_CaseCollision` in `internal/store/store_test.go`:
   - Live `Note.md`, then `note.md`: `*CaseCollisionError` with `ExistingPath == "Note.md"`, and seq unchanged.
   - Tombstoned `Note.md`, then `note.md`: succeeds.
   - Case-only rename flow: delete `Note.md`, then create `note.md`. It succeeds.
2. The HTTP-level test (server.md §9.7) is in M2-04.
3. No code change for non-ASCII. Keep the `shortcut:` comment.

## Acceptance criteria

- All three cases pass.
- The `Été.md` case is not tested as a collision. It's a documented limit, not a requirement.

## Decisions

- **Q11.** Ship with ASCII-only folding. The limit is documented in I7 and in the `shortcut:` comment.
- **Q12.** A case-only rename is DELETE first, then PUT, documented in api.md §4 Renames. No server change.
