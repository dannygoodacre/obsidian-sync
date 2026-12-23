// The pull half of a sync pass: page through /v1/changes and apply each change to the vault.

import { describeError, type ApiClient, type ApiError, type Change } from '../api';
import { clearWay } from './clash';
import { classify, type Classified } from './classify';
import { saveCopy } from './conflict';
import { sha256Hex } from './hash';
import type { NfcVault } from './nfc';
import type { Problem } from './passes';
import type { StateStore } from './state';
import type { FileStat, Vault } from './vault';

export interface PullDeps {
	api: Pick<ApiClient, 'changes' | 'blob'>;
	vault: NfcVault;
	store: StateStore;
	notify: (message: string) => void; // one-off news, always shown
	problem: Problem;
	device: string; // names conflict copies
	limit?: number; // page size; the server's default when unset
}

const sameStat = (a: FileStat | null, b: FileStat | null): boolean =>
	a === b || (a !== null && b !== null && a.mtime === b.mtime && a.size === b.size);

// The file as it is with any unsaved typing in it. Without that, a note open in an editor looks unchanged,
// and Obsidian then merges the typing into the new content, dropping what doesn't fit (PI1).
async function statWithTyping(vault: Vault, path: string): Promise<FileStat | null> {
	await vault.saveEditors(path);
	return vault.stat(path);
}

// `copy`: applied, with this device's version saved under that path first. `clash`: not applied,
// because of the local file at that path.
type Applied = 'applied' | 'blocked' | 'blob_gone' | { copy: string } | { clash: string } | { error: ApiError };

// shortcut: a clash stops the pull, and so the push, until the user renames a file, upgrade to
// saving one of the two under a conflict copy's name if that's ever seen in practice.
export const describeClash = (path: string, clash: string): string =>
	`Syncd: ${path} is waiting: it can't be saved on this device next to ${clash}. Rename or move ${clash}, then sync again.`;

// One problem per kind of failure: the detail of an unreachable server varies while a phone is offline.
export const failed = ({ problem }: Pick<PullDeps, 'problem'>, e: ApiError): void =>
	problem(`Syncd: sync failed: ${describeError(e)}`, 'status' in e ? `${e.kind} ${e.status}` : e.kind);

// Downloads a blob to a path and sets its base. `expected` is the local file's stat as last seen
// (null: no file). It's compared after the download, however long that took, so a file edited or
// created meanwhile isn't overwritten (PI1). `conflict` means the local content isn't on the server,
// so it's saved as a copy first; only after the download, so a failed one leaves no stray copy.
export async function download(
	deps: PullDeps,
	path: string,
	hash: string,
	expected: FileStat | null,
	conflict = false,
): Promise<Applied> {
	const { api, vault, store } = deps;
	const got = await api.blob(hash);
	if (!got.ok) return { error: got.error };
	if (got.value === null) return 'blob_gone';
	if (!expected) {
		const clash = await clearWay(vault, path);
		// If the file is there now it was created meanwhile, which the next line catches.
		if (clash !== null && !(await vault.stat(path))) return { clash };
	}
	if (!sameStat(await statWithTyping(vault, path), expected)) return 'blocked';
	let copy: string | null = null;
	if (conflict) {
		copy = await saveCopy(deps, path, await vault.read(path));
		// An edit since the read isn't in the copy (PI1).
		if (!sameStat(await statWithTyping(vault, path), expected)) return 'blocked';
	}
	await vault.write(path, got.value);
	const stat = await vault.stat(path);
	if (!stat) throw new Error(`${path} vanished after writing it`);
	// Only now the download is complete and on disk does the base take its hash (PI5).
	store.state.files.set(path, { hash, mtime: stat.mtime, size: stat.size });
	store.changed();
	return copy === null ? 'applied' : { copy };
}

// Applies one change. `local` is from the start of the pull and only saves a re-hash while the
// file's stat still matches: what's at the path now decides, so an edit since then, or a conflict
// copy this pull wrote there, is never taken for a missing or unchanged file (PI1).
async function apply(deps: PullDeps, change: Change, local: Classified | undefined): Promise<Applied> {
	const { vault, store } = deps;
	const { path, hash } = change;
	const state = store.state;
	const base = state.files.get(path);
	if (hash !== null && base?.hash === hash) return 'applied'; // nothing to pull
	if (vault.collisions.has(path)) return 'blocked';
	const now = await statWithTyping(vault, path);
	if (now) {
		const known = local && sameStat(now, local.stat) ? local.hash : null;
		const current = known ?? (await sha256Hex(await vault.read(path)));
		if (current === hash) {
			// Both sides already hold the same content, as after a PUT whose response was lost.
			state.files.set(path, { hash, mtime: now.mtime, size: now.size });
			store.changed();
			return 'applied';
		}
		const edited = current !== base?.hash;
		if (hash !== null) return download(deps, path, hash, now, edited);
		// Until the first link ends, a file the server has deleted may be an old copy, not a new
		// note, so it waits for the user (PAT12).
		if (!base && !state.linked) return 'blocked';
		if (!edited) {
			if (!sameStat(await statWithTyping(vault, path), now)) return 'blocked'; // edited while it was hashed (PI1)
			await vault.moveToTrash(path); // unchanged: it's on the server (PI1)
		}
		// An edit beats a delete (PAT6): without a base, the push creates the file again.
	} else if (hash !== null) {
		return download(deps, path, hash, null);
	}
	state.files.delete(path);
	store.changed();
	return 'applied';
}

// Why the pull stopped before a change: a remote change it can't apply must stay after the cursor,
// since /v1/changes never lists it again once the cursor has passed it (PI2).
function describeBlocked({ path, hash }: Change, { vault, store: { state } }: PullDeps): string {
	// shortcut: a colliding path stops the pull, and so the push, until the user renames a file,
	// upgrade to syncing the other paths if that's ever seen in practice.
	if (vault.collisions.has(path)) return `Syncd: sync is waiting: ${path} changed on the server, and two local files share that name. Rename one of them.`;
	// shortcut: the same for a file deleted elsewhere, upgrade when the first link can ask about it.
	if (hash === null && !state.files.has(path) && !state.linked) {
		return `Syncd: sync is waiting: ${path} was deleted on another device but exists here. Choosing what to do with it comes in a later version.`;
	}
	return `Syncd: sync stopped: ${path} was edited while it was syncing. The next sync picks it up.`;
}

// One pull: true if it applied every change. Reports a problem when it stops early, except for a blob that's
// gone; throws only if the vault or saving state fails.
export async function pull(deps: PullDeps): Promise<boolean> {
	const { store, notify, problem } = deps;
	const state = store.state;
	try {
		const local = await classify(deps.vault, state, notify);
		if (state.epoch === null && state.files.size > 0) {
			problem('Syncd: the sync state has files but no server epoch. Sync is paused: reconciling it comes in a later version.');
			return false;
		}
		let since = state.cursor; // 0 on first link: no saved epoch and an empty state
		for (;;) {
			const res = await deps.api.changes(since, deps.limit);
			if (!res.ok) {
				failed(deps, res.error);
				return false;
			}
			const page = res.value;
			// A new epoch or a cursor past the end means the server was restored: the saved cursor
			// and bases can't be trusted, so change nothing until reconciliation exists.
			if ((state.epoch !== null && page.epoch !== state.epoch) || page.next < since) {
				problem('Syncd: the server was restored from a backup. Sync is paused: reconciling with it comes in a later version.');
				return false;
			}
			state.epoch = page.epoch; // set before any base, so a mid-page save never has bases without it

			let last: number | null = null; // the seq of the last change applied in this page
			for (const change of page.changes) {
				const done = await apply(deps, change, local.get(change.path));
				if (typeof done === 'object' && 'error' in done) {
					failed(deps, done.error);
					return false; // the cursor stays before this page (PI2)
				}
				// The listing moved on: the next pass sees the newer change, so keep the cursor (PI2).
				if (done === 'blob_gone') return false;
				const clash = typeof done === 'object' && 'clash' in done ? done.clash : null;
				if (done === 'blocked' || clash !== null) {
					if (last !== null) state.cursor = last; // every change up to `last` is applied (PI2)
					problem(clash === null ? describeBlocked(change, deps) : describeClash(change.path, clash));
					return false;
				}
				last = change.seq;
			}
			// Every change in the page is applied; the cursor is saved with them, never before (PI2).
			state.cursor = page.next;
			if (!page.more) state.linked = true; // the whole listing is applied: a first link ends here
			store.changed();
			if (!page.more) return true;
			since = page.next;
		}
	} finally {
		await store.flush();
	}
}
