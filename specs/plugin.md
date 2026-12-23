# obsidian-syncd — Plugin spec

Status: draft v0.1 (2026-12-21). Scope: the TypeScript Obsidian plugin in `plugin/`. Read [api.md](api.md) first: it is the contract this plugin consumes, and its goal and non-goals apply here.

## 1. Decisions

| Decision | Reason |
|---|---|
| TypeScript only, bundled with esbuild, type-checked with `tsc` (`strict`), linted with type-aware eslint and `eslint-plugin-obsidianmd` | The setup of Obsidian's sample plugin template, tightened: see "TypeScript only" and "No `any`" below |
| Vitest for tests | Fast, TypeScript-native, no Obsidian runtime needed |
| All HTTP through Obsidian's `requestUrl` | It isn't subject to CORS, which matters on mobile |
| Sync engine behind a small `Vault` interface | Unit tests use an in-memory vault; only `main.ts` touches Obsidian's API |
| No runtime dependencies | Hashing (`crypto.subtle`) and HTTP (`requestUrl`) are built in |
| Plugin id `syncd`, name "Syncd" | Obsidian forbids "obsidian" in a plugin's id and name. Matching the server binary makes the pair read as one product, and both were free in the community directory (2026-12-21) |
| `minAppVersion` 1.13.2 | The first version with the declarative settings API's `secret` control, which keeps the token in `app.secretStorage` (2026-12-21). The declarative API also puts the settings in Obsidian's settings search |
| Paths matched in NFC, local names kept (2026-12-21) | The server stores NFC and iOS can name files in NFD; renaming local files would surprise the user and other apps |
| Whole-file transfers, pull before push in every pass | Matches the API; pulling first turns most conflicts into a clean `If-Match` |

**Allowed dependencies (all dev-only):** `obsidian`, `typescript`, `esbuild`, `eslint`, `@eslint/js`, `typescript-eslint`, `eslint-plugin-obsidianmd`, `globals`, `jiti`, `@types/node`, `vitest`. Ask before adding any other.

**Conventions:**
- Run npm commands from `plugin/`.
- Before calling a task done: `npm run lint`, `npm run build` (which runs `tsc`) and `npm test` pass.
- Integration tests start a real `syncd` built from `server/` and don't mock the API. Unit tests use the in-memory `Vault`.

**TypeScript only.** Every source, test, build and config file in `plugin/` is `.ts` or `.mts`. The only JavaScript is the generated `main.js`: it is gitignored and attached to releases. The build config is `esbuild.config.mts`, run by Node's built-in type stripping, so CI pins a Node version that has it (23.6 or later). `tsconfig.json` sets `strict: true` and `allowJs: false`. CI fails if any `.js`, `.mjs` or `.cjs` file is tracked in `plugin/`.

**No `any`.**
- eslint runs with type information. `@typescript-eslint/no-explicit-any` and the `no-unsafe-*` rules (`assignment`, `member-access`, `call`, `return`, `argument`) are errors, so `any` coming from a library can't spread either. Examples are `requestUrl(...).json`, `JSON.parse` and `loadData()`.
- Take such values as `unknown` and narrow them where they enter. `api.ts` checks every response's shape before the engine sees it, and the settings loader does the same for `data.json`.
- There is no escape hatch: `eslint-plugin-obsidianmd` refuses any `eslint-disable` of `no-explicit-any`, even with a reason, and that's kept (2026-12-21). An `any` from a library can always be taken as `unknown` and narrowed.
- Disabling any other rule needs `// eslint-disable-next-line <rule> -- <why>`. CI fails on an `eslint-disable` comment without a `-- <why>`, and `reportUnusedDisableDirectives` is an error, so stale disables don't pile up.

## 2. Settings

| Setting | Stored in | Rule |
|---|---|---|
| Server URL | `data.json` | `https://` only, e.g. `https://<host>.<tailnet>.ts.net` |
| Device name | `data.json` | Required; sent as `X-Device-Id`, so it must meet api.md's rules (1–64 bytes, `0x21`–`0x7E`). Used in conflict copy names |
| Token | `app.secretStorage` | `data.json` stores only the name of a secret in `app.secretStorage`, chosen through Obsidian's secret UI, never the token. The token is never written to `data.json`, a notice or the console (PI4) |

An invalid server URL or device name is shown under the field and not saved, and the token is never displayed (2026-12-21). Values read from `data.json` are checked again, since they may predate a rule.

Sync doesn't start until all three are set. A **Test connection** button calls `/healthz`, then `GET /v1/changes?since=0&limit=1`, and reports which step failed (unreachable, `401`, other). A `/v1/changes` response with no `epoch` comes from a server older than 0.2.0, so it reports "server too old: needs 0.2.0 or later" rather than a malformed response.

## 3. Local state

One object under `sync` in `data.json`, beside the settings, saved with `saveData` at most every 5 s and at the end of each sync pass, unless nothing has changed since the last save (2026-12-22). Saving either part keeps the other. A `sync` part with the wrong shape is replaced by an empty state with one notice, so the next pass treats it as a first link (§7):

- `epoch`: the server epoch the cursor belongs to.
- `cursor`: the `seq` up to which every server change is applied here (PI2).
- `linked`: `true` once this device has fully caught up with the server at least once, meaning a pull has applied every page of changes (2026-12-22). Until then the device is in its first link, and a local file that the server lists as deleted may be an old copy rather than a new note, so it waits for the user (§7). Combining (§7) removes it until that has caught up. A saved `epoch` doesn't prove the first link finished, because it's saved with the first page. State from 0.3.1 or earlier has no `linked`, so it counts as unfinished until the next complete pull.
- `combining`: present from the moment a device starts combining with a server's history (§7) until a push has also got to its end, with how many files were downloaded, uploaded and saved as conflict copies so far (2026-12-23). Optional: 0.6.0 and earlier have none.
- `deletedElsewhere`: the paths with a local file that the server listed as deleted during a first link (§7, 2026-12-23). Optional: 0.6.0 and earlier have none.
- `files`: for each synced path, the **base**: the hash both sides last agreed on, plus the local `mtime` and `size` when that hash was last seen. The `mtime` and `size` are only a cache for skipping re-hashes: a file whose `mtime` or `size` differs is re-hashed, and if the hash still matches they are refreshed. That isn't a base change. A base can also be marked as held: its file is missing locally and the delete waits for the user (PI6). Or it can be marked as moved, with the new path (`movedTo`, 2026-12-22): its file is missing locally, but one with exactly the base's hash is at that path (§8). Every pass checks the mark again and drops it once that file is gone or its content differs; it goes with the base when the old path is deleted on the server.
- `skipped`: paths left out of sync and why (`too_large`, `case_collision`, `path_conflict`, `unicode_collision`). For the three the server decides, also the local file's `mtime` and `size` when it was refused (2026-12-22), so a change is noticed even if it was made while Obsidian was closed. An entry without them, as 0.5.0 and earlier saved it (just the reason), is valid and is sent again in the next pass.
- `recentDeletes`: when this device last sent each delete the user wasn't asked about, for the 10-minute count (PI6, 2026-12-22). Saved before the deletes are sent, so a restart doesn't start the count again. It's optional, since 0.5.0 and earlier have none. Expired entries are removed only when the next delete is sent, so expiring doesn't rewrite `data.json`.

Paths are matched in NFC, as the server stores them: every path the engine sees and every key in `files` and `skipped` is the NFC form (`String.prototype.normalize('NFC')`). Local files keep their names: reads and writes of an NFC path go to the local file whose NFC form matches, and a path with no local file is created under its NFC name. If two local files have the same NFC form, the engine sees neither, the NFC path goes in `skipped` as `unicode_collision`, and one notice names both files.

A file is **locally changed** if its current hash differs from its base, **new** if it has no base, and **locally deleted** if it has a base but no file, unless it was **moved** (§8).

## 4. Sync triggers

- A local create, modify, delete or rename schedules a push of that path 2 s after the last event for it.
- A full pass runs every 60 s while Obsidian is open, when the plugin loads, and when the app returns to the foreground.
- Only one pass runs at a time (PI3). A trigger during a pass runs one more pass after it. If "Sync now" is one of those triggers, that pass counts as "Sync now" (2026-12-22).

"Schedules a push of that path" means a normal full pass, pull then push, since every pass pulls first. The 2 s timer is per path (2026-12-22).

Returning to the foreground is `visibilitychange` on `document` with the state `visible` (2026-12-22). Obsidian 1.16.2's own mobile code listens to it.

Vault events count only once the layout is ready, because Obsidian raises `create` for every file while it loads. The plugin's own writes raise events too, so a pass that changes local files is followed by one more.

Mobile plugins run only while Obsidian is open; there is no background sync.

**Notices** (2026-12-22). A problem is anything that keeps a pass from finishing, or that leaves a file for the next pass: the server can't be reached, a `401`, a `5xx`, names that clash, a blocked change, combining that waits for the user (§7), an error in the plugin.
- Each problem is shown once. An automatic pass that hits the same problem as the pass before stays quiet, until the problem changes or a pass succeeds. An unreachable server is one problem, whatever the network error says.
- "Sync now" always shows it.
- One-off news, such as a conflict copy being made or combining having finished, is always shown.

**Status** (2026-12-22). The command "Show sync status" opens a dialog, the same on desktop and mobile, with the last successful sync, the current problem if any, the skipped files with the reason in plain words, and the files that wait because they were deleted on another device (§7).
- A sync is successful if it got to the end with no problem. Skipped files, and files deleted on another device, don't count against it.
- The time isn't saved, because that would rewrite `data.json` on every idle pass. After a restart it reads "none since Obsidian was opened" until a pass succeeds.
- While the settings are incomplete, that is the problem shown.

## 5. A sync pass

**Pull.** Call `GET /v1/changes?since=<cursor>` until `more` is false. If there is no saved epoch, the epoch differs from the saved one, or `next < since`, combine first (§7). For each change:

| Remote | Local | Action |
|---|---|---|
| hash = base | any | Nothing to pull (a local change is pushed later) |
| new hash | unchanged or missing | Download the blob, write the file, set the base |
| new hash | changed or new, and its current hash is the new hash | Set the base: both sides already match, as after a `PUT` whose response was lost |
| new hash | changed or new, with any other hash | Conflict (§6) |
| tombstone | unchanged | Move the file to Obsidian's trash, drop the base |
| tombstone | changed | Keep the edit: drop the base, so the push sends it as a create (`If-None-Match: *`) |
| tombstone | new | The same: keep the file and push it as a create (2026-12-22). During a first link (no `linked`, §3) it goes on the deleted-elsewhere list instead (§7) |
| tombstone | missing | Drop the base |

"Local" is the file as it is when the change is applied, not when the pass began, so an edit made during the pull counts. If the file changes while its own change is being applied, nothing is overwritten or trashed: the pull stops before that change with a notice, and the next pass handles it (PI1). A pull also stops, with a notice, before a change to a `unicode_collision` path.

**Unsaved typing** (2026-12-22). Obsidian saves an open note 2 s after the last keystroke. If the file changes before that, Obsidian merges the typing into the new content and silently drops the parts that don't fit. So before a change is compared with a local file, and again right before that file is overwritten or trashed, the plugin saves the typing in every pane showing it. The typing then counts as a local edit, with the results in the table above. If it can't be saved, the file isn't touched. Notes with no incoming change aren't saved early.

**Names that clash on this device** (2026-12-22). A download to a path with no local file first checks what the filesystem has under that name and its folders' names. A filesystem that ignores case can't hold `note.md` beside `Note.md`, and none can hold a file and a folder of one name.

- A folder in the way that holds no file at all, hidden ones included, is moved to Obsidian's trash. A rename on another device leaves such folders behind.
- Anything else is left alone (PI1). The pull stops before that change with a notice naming both paths, and goes on once the user has renamed or moved the local file.
- The same check covers a `412` on a `DELETE` and restoring held files. There the path is left for the next pass, with the same notice, and the other paths carry on.

If a blob is `404`, the file changed again after the listing; end the pass without saving the cursor, and the next pass picks up the newer change. Save `cursor` at the last change applied, never past one that isn't, in the same save as the bases it covers (PI2). Usually that is the end of a page; a pass that stops partway through a page saves it at the last change it applied.

**Push.** Only after a pull that applied every change: if it ended early, nothing is pushed in that pass. For each locally changed, new, deleted or moved path, uploads before deletes, except where a rename needs the reverse (§8):

| Local | Request | Result |
|---|---|---|
| changed | `PUT` with `If-Match: "<base>"` | `200`: set the base |
| new | `PUT` with `If-None-Match: *` | `201`: set the base |
| deleted, or moved (§8) | `DELETE` with `If-Match: "<base>"` | `200` or `404`: drop the base |

- `412` on a PUT: if `current_hash` equals the hash sent, the write already happened (api.md client rule), so set the base. If `current_hash` is `null`, the file was deleted on the server and an edit beats a delete: drop the base and send it again as a create. Otherwise it's a conflict (§6), and the copy is uploaded in the same pass.
- `412` on a DELETE: someone changed the file, and an edit beats a delete, so download the server's version and set the base, unless a local file has appeared at the path (PI1). If `current_hash` is `null`, the file is already deleted: drop the base.
- `409 case_collision` or `path_conflict`, or `413 too_large`: add to `skipped`, show one notice naming the file, and carry on. Automatic passes leave a skipped path alone until it next changes locally. If it's then refused for the same reason, there is no second notice. "Sync now" sends every skipped path again and shows a notice for each one still refused (2026-12-22). A path also goes up again if what it clashes with is being deleted in the same pass, for example once a mass delete is confirmed. It leaves `skipped` when it's uploaded, or when there is nothing left to send: its local file is gone or matches its base. A `unicode_collision` is found when listing local files, not by the server, and is dropped from `skipped` once only one local file has that NFC form.
- A `401`, a network error, a `5xx` or an unreadable response ends the push with one notice, and the remaining paths stay queued for the next pass. Any other `4xx` is about one file: show a notice naming it and carry on.

**No answer** (2026-12-22). A request with no answer after 5 minutes counts as the server being unreachable, and the next pass tries again. `requestUrl` has no timeout of its own, and a request that never settles would block every later pass (PI3). It can't be aborted either, so a late answer is ignored and a late write may still land. The next pull finds it like any lost response: if the note was edited in between, the version that landed keeps the path and the newer text becomes a conflict copy (§6).

The base changes only after the server confirms a write or a download completes (PI5). An upload reads the file once and sends the bytes it hashed. The base gets that hash and the `mtime` and `size` from before the read, so an edit during the upload is seen as a change in the next pass.

A confirmed write whose `seq` is exactly `cursor + 1` moves the cursor to it: the server numbers writes without gaps (server I1), so no unseen change lies before it (PI2). Without this, a device's own delete would come back in the next pull and clash with a file created again at that path.

**Mass deletes** (2026-12-22). A vault that didn't load, or iOS moving files out to iCloud, looks like the user deleting everything, and must not wipe the server (PI6). If more than 20 files are locally deleted within 10 minutes, or every synced file is, all the deletes not yet sent are held and a dialog lists them: "Delete N files on the server" or "Restore them here". Uploads and downloads carry on.

- The 10 minutes cover any number of passes, since files that go slowly are spread over many (2026-12-22). The count is the files missing now plus those this device deleted on the server in the last 10 minutes without asking. So up to 20 files may already be deleted there when the question comes. The dialog then says how many, and **Restore** doesn't bring those back.
- **Delete** starts the count again from zero, and confirmed deletes never count. **Restore** leaves the count as it is.
- Files that go missing while the dialog is open are held but not covered by its answer. The pass after the answer asks about them.
- A moved file (§8) isn't a delete: it isn't held, and it counts neither towards the 20 nor as one of the synced files (2026-12-22).
- The check runs before the pull as well as after it, and the hold is saved (§3), because files synced since then would otherwise make the rest look like an ordinary delete. A delete stays held until the user answers or the file is back, and while any delete is held, new ones are held with it.
- **Delete** covers only the paths that were listed, and lapses for a file that comes back. Every `DELETE` first checks that the file is still missing locally.
- **Restore** downloads each file's base hash to its path and sets the base, unless a local file has appeared there (PI1). A blob `404` leaves the file for the next pass.
- Closing the dialog without answering changes nothing. It's shown again on the next "Sync now" or plugin load, not on every pass, and there is never more than one.
- An answer is used once: when its files have been deleted or restored, deleting them again asks again.
- The pass doesn't wait for the dialog (PI3). An answer triggers a pass.

## 6. Conflicts

The server's version keeps the path. The local version is saved as `<name> (conflict <device> <YYYY-MM-DD HHmm>)<.ext>` in the same folder, using local time. If that name is taken, ` 2`, ` 3` and so on are added before the extension. A name is taken if a local file or a known base has it, compared in NFC and without case, because iOS and the server treat names that differ only in case as the same file. The extension starts at the last dot of the file name; a name without one gets the suffix at its end. A copy never replaces an existing file.

A device name can hold characters that some filesystems refuse or that break Obsidian's links. Each of `/ \ : * ? " < > | # ^ [ ]` becomes `-` in the copy's name only (2026-12-22).

The order keeps every version (PI1):

1. Download and verify the server's version, so a failed download leaves no copy behind for a retry to repeat.
2. Check that the local file hasn't changed since it was compared, then save its content as the copy.
3. Check the original again, then overwrite it with the server's version and set its base. If it was edited in between, it's left alone: the copy stays, and the next pass handles the newer edit.

The copy has no base, so the push half of the same pass uploads it as a new file.

Making a copy shows one notice, on that device only (2026-12-22): `Syncd: <path> also changed on another device. Your version is saved as <copy name>`. While combining (§7) there is no notice per copy, only the count at the end (2026-12-23).

## 7. First link and epoch change

On a first link (no saved epoch), a different epoch (a restored server, or another one) or `next < since`, the device **combines** its files with the server's: once the user agrees, discard `cursor`, `linked` and the bases, list from `since=0`, and compare per path:

| Server | Device | Action |
|---|---|---|
| live, same hash | file | Set the base |
| live | no file | Download |
| no row | file | Push as new |
| live, different hash | file | Conflict (§6) |
| tombstone | file | Add to the **deleted elsewhere** list |
| tombstone | no file | Nothing |

"File" is the file as it is when its change is applied, with the typing saved first, as in every pull (§5).

**The question** (2026-12-23).
- If the device and the server both have files, a dialog says how many each has and asks whether to combine them. If the device synced before, it also says that the server was restored or is another one. If either side has no files, there is no question.
- The count covers the whole listing, and every local file, also those of a `unicode_collision`. The server may change after it: what's applied is always a new listing.
- Until the user agrees, nothing changes on either side, and the saved epoch, cursor, `linked` and base hashes stay as they were.
- Closing the dialog without agreeing means not now. Nothing syncs, that is the current problem in "Show sync status", and the question comes back on "Sync now" or plugin load, not on every pass. The pass doesn't wait for the dialog (PI3), and there is never more than one.
- An answer holds for the epoch it was given for. Agreeing saves the new epoch with cursor 0, no `linked`, no bases, and `combining` (§3). From then on an interrupted combine goes on by itself, also after a restart, unless the epoch changes again.

**What is forgotten** (2026-12-23).
- A file deleted here whose delete was never sent comes back, because without its base it's "live, no file". Held mass deletes go the same way, and a move that wasn't sent leaves the file under both names. The 10-minute count (PI6) is kept.
- A path the server refused is sent again, since another history may accept it.

**One copy of the same text** (2026-12-23). After a restore the server's version keeps the path and the device's newer text becomes a conflict copy. If several devices hold the same newer text, one copy is enough. So while combining, no copy is made if the server's listing has a live conflict copy of that note (same folder, §6's name pattern for any device, same extension) with exactly that content.
- The text is then saved here under that copy's name straight away, so it isn't lost if the copy is deleted on the server in the meantime (PI1).
- If a different local file has that name, this device makes its own copy after all.
- Two devices that combine at the same moment may still make two. That's accepted.

**When it finishes** (2026-12-23), once a pull and a push have both got to the end, one notice says how many files were downloaded, uploaded and saved as conflict copies, and how many are on the list below. A conflict counts as a download, a copy and, when the copy is sent, an upload. The counts are saved, so they go on after a restart.

**Deleted elsewhere** (2026-12-23). A listed file is left as it is and isn't uploaded, also when it's edited, and the rest of the sync carries on. The cursor passes the tombstone, so the path is saved in `deletedElsewhere` (§3). "Show sync status" lists these files. A path leaves the list when the user has decided, when its local file is gone, or when the server has a live file there again; then the normal rules apply.

**Asking about them: choose, then Apply** (2026-12-23). One dialog lists every such file, each with a choice of "Decide later" (where every file starts), "Keep and upload" or "Delete here". "Keep all" and "Delete all" set every file's choice, but nothing happens until "Apply". Files left on "Decide later" stay on the list.

- The dialog opens by itself when a pass finds files on the list. The pass doesn't wait for it (PI3), so other paths keep syncing, and there is never more than one.
- Closing it, or applying with files left on "Decide later", means not now for those files: they come back on "Sync now" or plugin load, not on every pass. If another file has to be asked about before that, the dialog again lists every file that waits.
- **Keep and upload** makes it an ordinary new file, as it is by then, and the next pass creates it on the server.
- **Delete here** moves it to Obsidian's `.trash` and sends nothing to the server. The file has no base, so it isn't a local delete and doesn't count towards a mass delete (PI6).
- An answer covers only the files that were shown, as they were when shown. If a file was edited after the dialog opened, typing in an open pane included, "Delete here" doesn't touch it and the user is asked again (PI1). If the server has a live file at the path again when the answer is applied, the normal rules apply instead. If the file is gone, there is nothing to do.
- "Apply" starts a pass, and the answers are carried out in it, after its pull. They aren't saved: after a restart before that, the files are still on the list and the user is asked again. If a file can't be moved to `.trash`, it stays on the list and is asked about again.

## 8. Renames

Obsidian's rename events aren't used (2026-12-22). Every pass compares the local files with their bases, and a rename is one missing path and one new path. That also covers a renamed folder, and renames made while Obsidian was closed or in another app.

**Moved files** (2026-12-22). A missing file whose exact content, its base's hash, is at a new local path was moved, not deleted.
- Files are matched one for one, so one new empty note can't account for many deleted ones. New files are hashed for this only if their size matches a missing file's.
- A file renamed and also edited before the same sync counts as a delete and a new file.
- The match is saved (§3), because a new path stops looking new once it's uploaded. An interrupted move goes on in the next pass, or after a restart, without turning into a mass delete. If the new file is later deleted or edited before the old path is gone, the old path counts as a delete again.

**Order.** Uploads go before deletes, and a moved file's old path is deleted only once the server has its content at the new path. If that upload was refused or failed, the old path stays on the server for a later pass.

The exception is api.md's: a new path that clashes with one being deleted in the same pass (equal without case, or one is a folder of the other) is uploaded after that delete. The old path of a move is then deleted first only if its own new path is one of those waiting. A held delete is never sent early (PI6).

The two steps aren't atomic. If the second fails, the next pass does it. If another device edited the note under its old name, the edit beats the delete and both paths stay: a duplicate the user deletes.

## 9. Release

- Plugin releases are cut by release-please as the `plugin` component. Tags are the bare version (`0.1.0`: no component, no `v`), because Obsidian requires the tag, release name and `manifest.json` version to match.
- CI builds `main.js` and attaches it with `manifest.json` to the release.
- The release name is the bare version too. release-please names a release `<component>: v<version>` when the component is in the tag, otherwise `v<version>`; `include-v-in-release-name: false` drops the `v` (release-please 17.13.1, `buildRelease` in `src/strategies/base.ts`), so no workflow step renames it.
- Server releases are marked pre-release, because BRAT installs the release with the highest version across the whole repo (it reads `server-v0.2.0` as `0.2.0`). release-please's `prerelease: true` only sets the GitHub pre-release flag, and only for versions with a pre-release suffix or major 0 (`src/manifest.ts`); it doesn't change the version scheme. So a server `1.0.0` would be published as a full release: revisit before the server reaches 1.0.
- Install on each device with BRAT, from this repo.

**Checked in P1** (#49, 2026-12-21, Obsidian 1.15.0 on Linux and 1.15.1 on iOS, BRAT installing Syncd 0.1.0 from this repo):
- A normal BRAT install ignores pre-releases: it installed plugin `0.1.0`, although the pre-release `server-v0.2.0` reads as a higher version.
- On Linux, `data.json` holds only the secret's name (`tokenSecret`), and the token appears nowhere in the vault folder or in plain text under `~/.config/obsidian`. Where Obsidian keeps it exactly (probably encrypted by the OS) wasn't traced. iOS runs the same code, but its storage couldn't be inspected.
- Test connection reports "Connected to syncd" on both devices against a `syncd` served over Tailscale.

**Checked in P2** (2026-12-22, Syncd 0.2.0 on Linux and iOS, against a `syncd` served over Tailscale):
- Both devices downloaded every file from the server: notes, an accented file name, nested folders and an image. On Linux each file matched the server's hash.
- Changes made on the server arrived by the startup pass on Linux and by "Sync now" on iOS. On Linux, the file deleted on the server was intact in the vault's `.trash`.
- With a local edit to a file that had also changed on the server, iOS applied the change before it, then stopped without requesting the server's version. Once the edit was undone, the next pass applied that file and the one after it (PI1, PI2).

**Checked in P3** (2026-12-22 and 2026-12-23, Syncd 0.3.0 to 0.6.0 on Linux and iOS, against a `syncd` served over Tailscale). After each round of 0.5.0 and 0.6.0, the files on Linux matched the server's hashes:
- **Push:** creates, edits and deletes went both ways, including an empty note and a photo.
- **Mass deletes (PI6):** with 30 notes deleted 3 s apart on Linux, exactly 20 deletes were sent before the dialog opened. **Restore** brought back the one file it listed, a second dialog covered the other nine, and after **Delete** the next ordinary delete asked nothing.
- **Conflicts:** edits on both devices, and an edit against a delete, kept both versions. When another version arrived while a note was being typed in, on both devices, the text typed after the last upload was in the conflict copy (PI1).
- **Renames:** case-only renames of a note and a folder arrived in both directions, and a move of 25 notes asked nothing. iOS also applied a file turned into a folder, and back.
- **Triggers:** returning to the app on iOS started a pass at once, 30 s before the 60 s timer was due, so `visibilitychange` fires there. Edits made offline on iOS went up without "Sync now" after reconnecting.
- **Skipped files:** iOS got the server's `413` for a photo over the limit, went on with the other files, and didn't send it again until "Sync now".

Not seen on a device: giving up on a request after 5 minutes (§5). Only the automated tests cover it.

## 10. Project layout

```
plugin/manifest.json        Obsidian manifest; version bumped by release-please
plugin/src/main.ts          Plugin entry: settings tab, triggers, Obsidian Vault adapter
plugin/src/mass-delete-modal.ts  The mass-delete dialog
plugin/src/combine-modal.ts  The dialog that asks before combining
plugin/src/deleted-elsewhere-modal.ts  The dialog for files deleted on another device
plugin/src/sync-status-modal.ts  The "Show sync status" dialog
plugin/src/sync/            Engine: passes, pull, push, conflicts, reconciliation (no Obsidian imports)
plugin/src/api.ts           Typed client for api.md over requestUrl
plugin/src/settings.ts      Settings in data.json; reads the token from app.secretStorage (no Obsidian imports)
plugin/test/                Vitest: unit tests on the in-memory vault, integration tests against syncd
```

## 11. Invariants

- **PI1.** The plugin never overwrites, trashes or deletes local content that isn't already on the server, except a file the user chose to delete in the deleted-elsewhere dialog, in the version they were shown (§7, 2026-12-23). A changed file is saved as a conflict copy or pushed first. Typing in an open pane counts as local content, and is saved to the file before the plugin decides (2026-12-22).
- **PI2.** `cursor` advances only after every change up to it has been applied and the state saved.
- **PI3.** At most one sync pass runs at a time.
- **PI4.** The token is stored only in `app.secretStorage` and is never logged or shown.
- **PI5.** A base's hash changes only when the server confirms a write, or a download of that hash completes. Refreshing its cached `mtime` and `size` isn't a base change.
- **PI6.** When more than 20 files, or every synced file, are locally deleted within 10 minutes, over any number of passes (moved files aside, §8), no further delete is sent to the server until the user confirms it, and only for the files they were shown that are still missing.

## 12. Milestones

Each milestone ends with every acceptance test for it passing.

- [x] **P1: Scaffold.** Project, CI, settings, Test connection, release pipeline, and a BRAT install on Linux and iPhone. Records what P1 checked in §9.
- [x] **P2: Pull.** Local state, the pull half of §5 for a device with no local changes, and first link into an empty vault.
- [x] **P3: Push.** Triggers, the push half of §5, conflicts, renames and skipped files.
- [ ] **P4: First link and hardening.** §7 reconciliation (including an epoch change), the deleted-elsewhere modal, and syncing the real vault between the desktop and the iPhone.

## 13. Acceptance tests

Given / When / Then, against a real `syncd`. Each becomes at least one test, which cites the test's ID. IDs are stable: never renumber or reuse one.

- **PAT1. Connection:** given valid settings, Test connection reports success; given a wrong token, it reports `401` without showing the token.
- **PAT2. Pull:** given a server with files and tombstones and an empty device, after one pass the device holds exactly the live files.
- **PAT3. Cursor:** given a pass that fails partway, the saved cursor is at or before the first unapplied change, and the next pass completes the sync.
- **PAT4. Push:** given a local create, edit and delete, after one pass the server has each change and every base matches.
- **PAT5. Conflict:** given devices A and B both editing `n.md`, after both sync, both hold the same `n.md` (the first push) and the same conflict copy of the other version.
- **PAT6. Edit beats delete:** given A deletes `n.md` while B edits it, after both sync, both hold B's version.
- **PAT7. Lost response:** given a create whose `201` was lost, the retry's `412` with a matching `current_hash` is treated as success, with no conflict copy.
- **PAT8. Renames:** a rename, a case-only rename and a file-to-folder change each arrive on another device as the same rename, also where the filesystem ignores case.
- **PAT9. Skipped:** a file over `SYNC_MAX_BYTES` is skipped with a notice, and every other file still syncs.
- **PAT10. First link:** given different files on device and server, reconciliation applies §7's table and loses no content.
- **PAT11. Epoch change:** given a server restored with a new epoch, the next pass reconciles, once the user agrees (PAT16, 2026-12-23), instead of trusting the cursor, and no local edit is lost.
- **PAT12. Deleted elsewhere:** given a local file whose path is tombstoned, first link lists it in the modal and changes nothing until the user answers. "Keep and upload" creates it on the server, "Delete here" moves it to `.trash` without a request to the server, and a file left on "Decide later" stays as it is and is asked about again only on "Sync now" or plugin load. A file edited since it was shown isn't deleted (2026-12-23).
- **PAT13. Mass delete:** given more than 20 synced files, or all of them, missing locally, a pass deletes nothing on the server, still syncs everything else, and asks. If they go missing over several passes within 10 minutes, at most 20 are deleted before it asks, also across a restart (2026-12-22). Confirming deletes only the listed files that are still missing; restoring brings them back; closing the dialog keeps the deletes held.
- **PAT14. New file over a tombstone:** given a device that has finished its first link, a new local file at a path another device deleted is kept and pushed as a create.
- **PAT15. Big move:** given more than 20 files moved, a pass moves them all on the server and asks nothing, also when it's interrupted and continued by the next pass or after a restart. Real deletes in the same pass are still counted and asked about.
- **PAT16. Asking before combining:** given files on both the device and the server, a first link, a changed epoch or `next < since` changes nothing on either side until the user agrees, and says how many files each has. Closing the dialog asks again only on "Sync now" or plugin load. Once agreed, an interrupted combine goes on after a restart without asking. If either side has no files, nothing is asked (2026-12-23).
- **PAT17. One copy after a restore:** given two devices with the same newer text of a note, after a restore and both combining one after the other, both hold the server's version and one conflict copy (2026-12-23).
