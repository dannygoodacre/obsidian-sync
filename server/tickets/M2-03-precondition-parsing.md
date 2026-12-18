# M2-03: Parse precondition headers

## Spec

specs/api.md §4 `PUT` and `DELETE`.

**PUT:** exactly one precondition header is required.

| Headers | Result |
|---|---|
| `If-Match: "<hash>"` (exactly one double-quoted hash) | `Precondition{BaseHash: "<hash>"}` |
| `If-None-Match: *` | `Precondition{MustNotExist: true}` |
| Neither | `428 precondition_required` |
| Both | `400 bad_request` |
| `If-Match` unquoted, weak `W/"…"`, `*`, or a list | `400 bad_request` |
| `If-None-Match` with any value other than `*` | `400 bad_request` |

**DELETE:** `If-Match` is required, in the same format.

| Headers | Result |
|---|---|
| `If-Match: "<hash>"` | the base hash |
| No `If-Match` | `428 precondition_required` |
| `If-Match` malformed | `400 bad_request` |
| `If-None-Match` present | `400 bad_request` |

`store.Precondition` holds exactly one of `BaseHash` or `MustNotExist`.

## Scope

1. Add parsing in `internal/api` that both handlers use. How it's shaped is up to you: for example, one function that takes a flag for whether `If-None-Match` is allowed, or two small functions that share the `If-Match` parser.
2. Use distinct sentinel errors (like `errInvalidPath`) so handlers can tell `428` from `400` with `errors.Is`.
3. Add a one-line comment on the both-headers case: the RFC allows both together, and this API is deliberately stricter.
4. Write a table test covering every row in both tables, with no server and no database.

## Acceptance criteria

- Every row above produces the expected precondition or error.
- Handlers never pass a `Precondition` with both fields set, or with neither, to the store.

## Decisions

- **Q3.** A malformed `If-Match` gives `400 bad_request`. Only exactly `"<hash>"` is accepted.
- **Q4.** `If-None-Match` with a value other than `*` gives `400 bad_request`.
- **Q10** (shared with M2-05). `DELETE` without `If-Match` gives `428`. `DELETE` with `If-None-Match` gives `400`.
