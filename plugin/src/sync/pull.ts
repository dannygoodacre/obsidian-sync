// The pull half of a sync pass: page through /v1/changes and apply each change to the vault.

import { describeError, type ApiClient, type ApiError, type Change } from '../api';
import { classify, type Classified } from './classify';
import { sha256Hex } from './hash';
import type { NfcVault } from './nfc';
import type { StateStore } from './state';
import type { FileStat } from './vault';

export interface PullDeps {
	api: Pick<ApiClient, 'changes' | 'blob'>;
	vault: NfcVault;
	store: StateStore;
	notify: (message: string) => void;
	limit?: number; // page size; the server's default when unset
}

const sameStat = (a: FileStat | null, b: FileStat | null): boolean =>
	a === b || (a !== null && b !== null && a.mtime === b.mtime && a.size === b.size);

type Applied = 'applied' | 'blocked' | 'blob_gone';

// Downloads a blob to a path and sets its base. `expected` is the local file's stat as last seen
// (null: no file). It's compared after the download, however long that took, so a file edited or
// created meanwhile isn't overwritten (PI1).
export async function download(
	{ api, vault, store }: Pick<PullDeps, 'vault' | 'store'> & { api: Pick<ApiClient, 'blob'> },
	path: string,
	hash: string,
	expected: FileStat | null,
): Promise<Applied | { error: ApiError }> {
	const got = await api.blob(hash);
	if (!got.ok) return { error: got.error };
	if (got.value === null) return 'blob_gone';
	if (!sameStat(await vault.stat(path), expected)) return 'blocked';
	await vault.write(path, got.value);
	const stat = await vault.stat(path);
	if (!stat) throw new Error(`${path} vanished after writing it`);
	// Only now the download is complete and on disk does the base take its hash (PI5).
	store.state.files.set(path, { hash, mtime: stat.mtime, size: stat.size });
	store.changed();
	return 'applied';
}

// Applies one change where the local file is unchanged, missing, or already what the server has.
// Anything else is 'blocked'.
async function apply(deps: PullDeps, change: Change, local: Classified | undefined): Promise<Applied | { error: ApiError }> {
	const { vault, store } = deps;
	const state = store.state;
	const base = state.files.get(change.path);
	if (change.hash !== null && base?.hash === change.hash) return 'applied'; // nothing to pull
	if (vault.collisions.has(change.path)) return 'blocked';
	// Re-stat: an edit since classify would otherwise be overwritten or trashed (PI1).
	const before = local?.stat ?? null;
	const now = await vault.stat(change.path);
	if (local?.status === 'changed' || local?.status === 'new' || !sameStat(now, before)) {
		// Both sides already hold the same content, as after a PUT whose response was lost.
		if (now === null || change.hash === null || (await sha256Hex(await vault.read(change.path))) !== change.hash) return 'blocked';
		state.files.set(change.path, { hash: change.hash, mtime: now.mtime, size: now.size });
		store.changed();
		return 'applied';
	}

	if (change.hash !== null) return download(deps, change.path, change.hash, before);
	if (before) await vault.moveToTrash(change.path); // unchanged: it's on the server (PI1)
	state.files.delete(change.path);
	store.changed();
	return 'applied';
}

// One pull: true if it applied every change. Notifies when it stops early, except for a blob that's
// gone; throws only if the vault or saving state fails.
export async function pull(deps: PullDeps): Promise<boolean> {
	const { store, notify } = deps;
	const state = store.state;
	try {
		const local = await classify(deps.vault, state, notify);
		if (state.epoch === null && state.files.size > 0) {
			notify('Syncd: the sync state has files but no server epoch. Sync is paused: reconciling it comes in a later version.');
			return false;
		}
		let since = state.cursor; // 0 on first link: no saved epoch and an empty state
		for (;;) {
			const res = await deps.api.changes(since, deps.limit);
			if (!res.ok) {
				notify(`Syncd: sync failed: ${describeError(res.error)}`);
				return false;
			}
			const page = res.value;
			// A new epoch or a cursor past the end means the server was restored: the saved cursor
			// and bases can't be trusted, so change nothing until reconciliation exists.
			if ((state.epoch !== null && page.epoch !== state.epoch) || page.next < since) {
				notify('Syncd: the server was restored from a backup. Sync is paused: reconciling with it comes in a later version.');
				return false;
			}
			state.epoch = page.epoch; // set before any base, so a mid-page save never has bases without it

			let last: number | null = null; // the seq of the last change applied in this page
			for (const change of page.changes) {
				const done = await apply(deps, change, local.get(change.path));
				if (typeof done === 'object') {
					notify(`Syncd: sync failed: ${describeError(done.error)}`);
					return false; // the cursor stays before this page (PI2)
				}
				// The listing moved on: the next pass sees the newer change, so keep the cursor (PI2).
				if (done === 'blob_gone') return false;
				if (done === 'blocked') {
					// shortcut: a remote change to a locally changed, new or colliding file stops the pull
					// here, and so the push, since skipping it would move the cursor past a change
					// /v1/changes never lists again; upgrade when conflict copies are added.
					if (last !== null) state.cursor = last; // every change up to `last` is applied (PI2)
					notify(`Syncd: sync is waiting: ${change.path} changed on the server and also has local changes. Resolving that comes in a later version.`);
					return false;
				}
				last = change.seq;
			}
			// Every change in the page is applied; the cursor is saved with them, never before (PI2).
			state.cursor = page.next;
			store.changed();
			if (!page.more) return true;
			since = page.next;
		}
	} finally {
		await store.flush();
	}
}

// At most one pass at a time (PI3): a trigger during a pass gets one more pass after it, however
// many triggers arrive, since that pass sees every change they could have.
export class Passes {
	private running: Promise<void> | null = null;
	private again = false;

	constructor(
		private readonly pass: () => Promise<void>,
		private readonly onError: (e: unknown) => void,
	) {}

	run(): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			try {
				do {
					this.again = false;
					await this.pass().catch(this.onError);
				} while (this.again);
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}
}
