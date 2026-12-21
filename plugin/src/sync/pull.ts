// The pull half of a sync pass: page through /v1/changes and apply each change to the vault.

import { describeError, type ApiClient, type Change } from '../api';
import { classify, type Classified } from './classify';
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

// Applies one change where the local file is unchanged or missing. Anything else is 'blocked'.
async function apply(deps: PullDeps, change: Change, local: Classified | undefined): Promise<Applied | { error: string }> {
	const { vault, store } = deps;
	const state = store.state;
	const base = state.files.get(change.path);
	if (change.hash !== null && base?.hash === change.hash) return 'applied'; // nothing to pull
	if (vault.collisions.has(change.path)) return 'blocked';
	if (local && local.status !== 'unchanged' && local.status !== 'deleted') return 'blocked';
	// Re-stat: an edit since classify would otherwise be overwritten or trashed (PI1).
	const before = local?.stat ?? null;
	if (!sameStat(await vault.stat(change.path), before)) return 'blocked';

	if (change.hash === null) {
		if (before) await vault.moveToTrash(change.path); // unchanged: it's on the server (PI1)
		state.files.delete(change.path);
	} else {
		const got = await deps.api.blob(change.hash);
		if (!got.ok) return { error: describeError(got.error) };
		if (got.value === null) return 'blob_gone';
		await vault.write(change.path, got.value);
		const stat = await vault.stat(change.path);
		if (!stat) throw new Error(`${change.path} vanished after writing it`);
		// Only now the download is complete and on disk does the base take its hash (PI5).
		state.files.set(change.path, { hash: change.hash, mtime: stat.mtime, size: stat.size });
	}
	store.changed();
	return 'applied';
}

// One pull. Notifies on every stop; throws only if the vault or saving state fails.
export async function pull(deps: PullDeps): Promise<void> {
	const { store, notify } = deps;
	const state = store.state;
	try {
		const local = await classify(deps.vault, state, notify);
		if (state.epoch === null && state.files.size > 0) {
			notify('Syncd: the sync state has files but no server epoch. Sync is paused: reconciling it comes in a later version.');
			return;
		}
		let since = state.cursor; // 0 on first link: no saved epoch and an empty state
		for (;;) {
			const res = await deps.api.changes(since, deps.limit);
			if (!res.ok) {
				notify(`Syncd: sync failed: ${describeError(res.error)}`);
				return;
			}
			const page = res.value;
			// A new epoch or a cursor past the end means the server was restored: the saved cursor
			// and bases can't be trusted, so change nothing until reconciliation exists.
			if ((state.epoch !== null && page.epoch !== state.epoch) || page.next < since) {
				notify('Syncd: the server was restored from a backup. Sync is paused: reconciling with it comes in a later version.');
				return;
			}
			state.epoch = page.epoch; // set before any base, so a mid-page save never has bases without it

			let last: number | null = null; // the seq of the last change applied in this page
			for (const change of page.changes) {
				const done = await apply(deps, change, local.get(change.path));
				if (typeof done === 'object') {
					notify(`Syncd: sync failed: ${done.error}`);
					return; // the cursor stays before this page (PI2)
				}
				// The listing moved on: the next pass sees the newer change, so keep the cursor (PI2).
				if (done === 'blob_gone') return;
				if (done === 'blocked') {
					// shortcut: a remote change to a locally changed, new or colliding file stops the pull
					// here, since skipping it would move the cursor past a change /v1/changes never lists
					// again; upgrade when P3/P4 add push, conflicts and reconciliation.
					if (last !== null) state.cursor = last; // every change up to `last` is applied (PI2)
					notify(`Syncd: sync is waiting: ${change.path} has local changes, and uploading them comes in a later version.`);
					return;
				}
				last = change.seq;
			}
			// Every change in the page is applied; the cursor is saved with them, never before (PI2).
			state.cursor = page.next;
			store.changed();
			if (!page.more) return;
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
