# obsidian-syncd

Self-hosted sync for an Obsidian vault: a single Go binary backed by SQLite, plus an Obsidian plugin. Built for one user's devices over Tailscale.

## Status

In development, not yet usable.

| Component | State |
|---|---|
| Server: store (M1) | Done |
| Server: HTTP API (M2) | Done |
| Server: config, shutdown, GC ticker (M3) | Done |
| Plugin: settings and Test connection (P1) | Done |
| Plugin: pull (P2) | Done |
| Plugin: push, conflicts and automatic sync (P3) | Done |
| Plugin: first link and hardening (P4) | In progress |

## Repository layout

```
specs/      the specs: api.md (shared contract), server.md, plugin.md
server/     Go server (module root)
CLAUDE.md   instructions for coding agents working in this repo
```

## Development

The server needs the Go version in `server/go.mod`.

```sh
cd server
go test ./...
```

CI runs `gofmt`, `go vet` and `go test -race` on every pull request.

## Running the server

### Build

There are no release binaries. Build from source with the Go version in `server/go.mod`:

```sh
cd server
go build -o syncd ./cmd/syncd
```

### Generate a token

```sh
openssl rand -hex 32
```

The plugin needs the same token.

### Configure

syncd is configured with environment variables. Only `SYNC_TOKEN` is required.

| Var | Default | Notes |
|---|---|---|
| `SYNC_ADDR` | `127.0.0.1:8080` | Listen address |
| `SYNC_DB` | `./vault.db` | SQLite file path |
| `SYNC_TOKEN` | none (required) | At least 32 bytes, no whitespace |
| `SYNC_MAX_BYTES` | `52428800` (50 MiB) | Max upload size |
| `SYNC_BLOB_RETENTION` | `720h` | How long unreferenced blobs are kept before GC deletes them |
| `SYNC_SHUTDOWN_TIMEOUT` | `10s` | How long shutdown waits for in-flight requests |

Durations use Go's `time.ParseDuration` format (`90m`, `720h`). An invalid value stops syncd at startup with exit code `2` and a message naming the variable.

Each upload is held in memory while it's written, so `SYNC_MAX_BYTES` is also roughly the RAM one upload can use. There's deliberately no upper limit, so size it to your machine.

To try it out:

```sh
SYNC_TOKEN=<token> ./syncd
curl http://127.0.0.1:8080/healthz   # ok
```

### Run as a service

A minimal systemd unit. It runs as a dedicated `syncd` user, keeps the database in `/var/lib/syncd`, and logs to journald.

Install the binary, create the user and the token file. The token file is readable only by root; systemd reads it before dropping to the `syncd` user.

```sh
sudo install -m 0755 server/syncd /usr/local/bin/syncd
sudo useradd --system --home-dir /var/lib/syncd --shell /usr/sbin/nologin syncd
sudo install -m 0600 -o root -g root /dev/null /etc/syncd.env
printf 'SYNC_TOKEN=%s\n' "$(openssl rand -hex 32)" | sudo tee /etc/syncd.env >/dev/null
sudo cat /etc/syncd.env   # the token, for the plugin
```

`/etc/systemd/system/syncd.service`:

```ini
[Unit]
Description=syncd, the obsidian-syncd server
After=network.target

[Service]
User=syncd
Group=syncd
ExecStart=/usr/local/bin/syncd
EnvironmentFile=/etc/syncd.env
Environment=SYNC_DB=/var/lib/syncd/vault.db
# Creates /var/lib/syncd, owned by the syncd user and private to it: the database holds your notes.
StateDirectory=syncd
StateDirectoryMode=0700
Restart=on-failure
# Exit code 2 is invalid config: restarting won't fix it.
RestartPreventExitStatus=2

[Install]
WantedBy=multi-user.target
```

Enable and start it, then read its logs:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now syncd
journalctl -u syncd -f
```

### Expose on the tailnet

syncd listens on `127.0.0.1` only. Tailscale Serve proxies it to your tailnet over HTTPS:

```sh
sudo tailscale serve --bg 8080
```

The [Tailscale docs](https://tailscale.com/kb/1242/tailscale-serve) say only `http://127.0.0.1` targets are supported, which is syncd's default. `--bg` keeps the config across reboots. syncd is then at `https://<host>.<tailnet>.ts.net`.

If the machine already serves something else over HTTPS (port 443), give syncd its own port instead, so it doesn't replace that service. syncd is then at `https://<host>.<tailnet>.ts.net:8443`:

```sh
sudo tailscale serve --bg --https=8443 8080
```

To check the config, or to turn off only syncd's part of it:

```sh
tailscale serve status
sudo tailscale serve --https=443 off    # or --https=8443, whichever port syncd uses
```

`tailscale serve reset` removes every Serve config on the machine, including other services'.

### Back up

Back up with `VACUUM INTO`, which writes a consistent copy while syncd keeps serving writes. It needs the `sqlite3` CLI on the server. Run it as the `syncd` user, so any `-wal` or `-shm` file it creates is one syncd can still open, and keep the backups private too:

```sh
sudo install -d -m 0700 -o syncd -g syncd /backups
sudo -u syncd sqlite3 /var/lib/syncd/vault.db "VACUUM INTO '/backups/vault-$(date +%F).db'"
```

`VACUUM INTO` fails if the target file already exists, so use a new filename each time. To run it daily from the `syncd` user's crontab (`sudo crontab -u syncd -e`), with `%` escaped as `\%` because cron treats a bare `%` as a newline:

```
0 3 * * * sqlite3 /var/lib/syncd/vault.db "VACUUM INTO '/backups/vault-$(date +\%F).db'"
```

Don't use `sqlite3 .backup`: under steady writes it can restart indefinitely, and a killed run leaves a file that passes `PRAGMA integrity_check` but has no tables.

### Restore

1. Stop syncd: `sudo systemctl stop syncd`.
2. Replace the database with the backup, and delete any leftover `-wal` and `-shm` files so they aren't applied to the restored copy:

   ```sh
   sudo install -m 0600 -o syncd -g syncd /backups/vault-<date>.db /var/lib/syncd/vault.db
   sudo rm -f /var/lib/syncd/vault.db-wal /var/lib/syncd/vault.db-shm
   ```

3. Give the restored database a new epoch, so devices can tell it is a different history:

   ```sh
   sudo -u syncd sqlite3 /var/lib/syncd/vault.db "UPDATE meta SET epoch = lower(hex(randomblob(16)))"
   ```

4. Start syncd: `sudo systemctl start syncd`.

> [!WARNING]
> Don't skip step 3. Without a new epoch, a device can tell that the server was restored only while its cursor is ahead of the server's seq. Usually that's just the first device to sync, and the others silently miss edits. If you forgot it, stop syncd, do step 3 and start it again: every device then asks.

Anything written after the backup is gone from the server, but not from your devices. At its next sync, each device sees the new epoch and asks before it combines its files with the server's. Nothing syncs on that device until you choose **Combine**; "Sync now" asks again if you closed the dialog. Then:

- Files that only one side has are copied to the other.
- Where the two differ, the server's version keeps the name, and the device's is saved beside it as a conflict copy.
- Files you deleted after the backup come back, since the restored server still has them.
- Files the restored server has recorded as deleted stay on the device but aren't synced until you choose, in a second dialog, to keep and upload them or delete them there. "Show sync status" lists the ones that wait.

This needs a plugin newer than 0.6.0. With 0.6.0 or older, sync pauses after a restore.

## How this is built

This project is a deliberate exercise in spec-driven development with a coding agent (Claude Code).

1. **Spec first.** Behaviour is defined in `specs/` before code is written: data model, invariants, HTTP contract and Given/When/Then acceptance tests. The API contract lives apart from the component specs, because both the server and the plugin depend on it.
2. **Tickets from the spec.** Each milestone is broken into GitHub issues that quote the spec sections they implement. Anything the spec doesn't answer is raised as a question for the human, not guessed by the agent, and the answer is written back into the spec.
3. **The human decides, the agent builds.** The agent writes code, tests, CI and docs. Every open question about behaviour goes to the human, and the agent doesn't guess. Reviews are done by running the code in a scratch copy rather than by reading it. M1 (the store) was written by hand. From M2 on, the agent writes the code.
4. **Verification as the gate.** Every invariant and acceptance test maps to at least one Go test against a real SQLite database, and CI must pass before merge.
5. **Small, conventional PRs.** One concern per PR, conventional commit titles, and release-please for versioning.

The rules the agent follows are in [CLAUDE.md](CLAUDE.md).

## License

[MIT](LICENSE)
