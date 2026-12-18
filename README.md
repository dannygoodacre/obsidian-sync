# obsidian-sync

Self-hosted sync for an Obsidian vault: a single Go binary backed by SQLite, plus an Obsidian plugin. Built for one user's devices over Tailscale.

## Status

In development, not yet usable.

| Component | State |
|---|---|
| Server: store (M1) | Done |
| Server: HTTP API (M2) | In progress |
| Server: config, shutdown, GC ticker (M3) | Not started |
| Plugin | Not started |

## Repository layout

```
specs/      the specs: api.md (shared contract), server.md, plugin.md
server/     Go server (module root), with tickets/ for the current milestone
CLAUDE.md   instructions for coding agents working in this repo
```

## Development

The server needs the Go version in `server/go.mod`.

```sh
cd server
go test ./...
```

CI runs `gofmt`, `go vet` and `go test -race` on every pull request.

## How this is built

This project is a deliberate exercise in spec-driven development with a coding agent (Claude Code).

1. **Spec first.** Behaviour is defined in `specs/` before code is written: data model, invariants, HTTP contract and Given/When/Then acceptance tests. The API contract lives apart from the component specs, because both the server and the plugin depend on it.
2. **Tickets from the spec.** Each milestone is broken into tickets that quote the spec sections they implement. Anything the spec doesn't answer is raised as a question for the human, not guessed by the agent, and the answer is written back into the spec.
3. **The human decides, the agent builds.** The agent writes code, tests, CI and docs. Every open question about behaviour goes to the human, and the agent doesn't guess. Reviews are done by running the code in a scratch copy rather than by reading it. M1 (the store) was written by hand. From M2 on, the agent writes the code.
4. **Verification as the gate.** Every invariant and acceptance test maps to at least one Go test against a real SQLite database, and CI must pass before merge.
5. **Small, conventional PRs.** One concern per PR, conventional commit titles, and release-please for versioning.

The rules the agent follows are in [CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE)
