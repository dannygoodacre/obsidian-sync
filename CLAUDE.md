# Agent guide

Instructions for coding agents working in this repo. Humans can read it too: it's how this project is built.

## Read first

1. [specs/api.md](specs/api.md): the contract between the server and the plugin, plus the project's goal and non-goals.
2. The spec for the component you're working on: [specs/server.md](specs/server.md) or [specs/plugin.md](specs/plugin.md).
3. The GitHub issue you're working on.

The specs are the source of truth. If code and spec disagree, stop and ask which one is wrong.

## Working agreement

- **Ask, don't guess.** If the spec doesn't answer a question that changes behaviour, stop and ask the user. Don't pick an answer and carry on. Write the answer into the spec in the same change as the code.
- **Review by running.** When reviewing, run the code in a scratch copy to show real output.
- **Non-goals are hard limits.** If a task seems to need anything in api.md §2, stop and ask.

## Conventions

- Plugin conventions (tooling, allowed dependencies, checks) are in plugin.md §1.
- Go version: whatever `server/go.mod` says.
- Run Go commands from `server/`.
- Before calling a task done: `gofmt -l .` prints nothing, and `go vet ./...` and `go test ./...` pass. CI also runs `go test -race ./...`.
- Store tests use a real SQLite file in `t.TempDir()`. Don't mock the database.
- API tests use `httptest.NewServer` against a real store.
- Add a dependency only if it's listed in server.md §1 or api.md §3. To add any other, ask first.
- Don't change a server.md §3 invariant or an api.md contract without updating the spec in the same change. An api.md change can break the plugin too, so call it out in the PR.
- Comments explain why, not how. Reference spec rules by their stable ID (`I6`, `AT7`) at the code that enforces them and in the tests that check them, alongside the reason rather than instead of it. Never reference a spec section number (`§4`): sections are renumbered when the spec is reorganised.
- A shortcut with a known limit gets a comment: `shortcut: <the limit>, <when to upgrade>`.

## Git

- Branch from `main`, one ticket or one concern per branch: `feat/…`, `fix/…`, `docs/…`, `ci/…`, `chore/…`.
- Conventional commits. PR titles are checked by CI and become the squash-merge commit, so they must be conventional too.
- PR descriptions describe the code changes and cite the spec sections they implement.
- Don't commit, push or open PRs unless asked.
- Releases are cut by release-please from conventional commits on `main`.
