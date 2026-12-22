import { sha256Hex } from './hash';
import type { NfcVault } from './nfc';
import type { Base, SyncState } from './state';
import type { FileStat } from './vault';

export type LocalStatus = 'unchanged' | 'changed' | 'new' | 'deleted';

// More local deletes than this in one pass wait for the user (PI6).
const MAX_DELETES = 20;

export interface Classified {
	status: LocalStatus;
	stat: FileStat | null; // null when deleted
	hash: string | null; // the current hash when known: always for unchanged and changed
}

// Changed: the current hash differs from the base. New: no base. Deleted: a base but no file.
// Updates `state` in place (touched files' stat, Unicode collisions, held deletes); the pass's
// flush saves it.
export async function classify(
	vault: NfcVault,
	state: SyncState,
	notify: (message: string) => void,
): Promise<Map<string, Classified>> {
	const out = new Map<string, Classified>();
	for (const path of await vault.list()) {
		const stat = await vault.stat(path);
		if (!stat) continue; // removed since the listing: the loop below marks it deleted if it has a base
		const base = state.files.get(path);
		if (!base) {
			out.set(path, { status: 'new', stat, hash: null });
			continue;
		}
		delete base.held; // it's back, so there is no delete to hold
		if (stat.mtime === base.mtime && stat.size === base.size) {
			// shortcut: an edit that keeps both mtime and size reads as unchanged until the file next
			// changes, upgrade to re-hashing every file if that's ever seen in practice.
			out.set(path, { status: 'unchanged', stat, hash: base.hash });
			continue;
		}
		const hash = await sha256Hex(await vault.read(path));
		// Only touched: remember the new stat so it isn't hashed again. The hash stays (PI5).
		if (hash === base.hash) state.files.set(path, { hash, mtime: stat.mtime, size: stat.size });
		out.set(path, { status: hash === base.hash ? 'unchanged' : 'changed', stat, hash });
	}

	for (const [path, reason] of state.skipped) {
		if (reason === 'unicode_collision' && !vault.collisions.has(path)) state.skipped.delete(path);
	}
	for (const [path, names] of vault.collisions) {
		if (state.skipped.get(path) === 'unicode_collision') continue; // one notice per path
		state.skipped.set(path, 'unicode_collision');
		notify(`Syncd: skipped ${names.join(', ')}: the names differ only in Unicode form. Rename all but one to sync it.`);
	}

	const deleted: Base[] = [];
	for (const [path, base] of state.files) {
		// A colliding path isn't deleted: its files are still there, just not synced (PI1).
		if (out.has(path) || vault.collisions.has(path)) continue;
		out.set(path, { status: 'deleted', stat: null, hash: null });
		deleted.push(base);
	}
	// PI6: a vault that didn't load looks like this too, and must not wipe the server. Marked here
	// because the pull and the uploads add bases, after which "every file" may no longer be true.
	if (deleted.length > MAX_DELETES || deleted.length === state.files.size || deleted.some((b) => b.held)) {
		for (const base of deleted) base.held = true;
	}
	return out;
}
