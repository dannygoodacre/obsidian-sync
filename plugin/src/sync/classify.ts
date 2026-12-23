import { sha256Hex } from './hash';
import type { NfcVault } from './nfc';
import type { Base, SyncState } from './state';
import type { FileStat } from './vault';

// 'waiting': no base, and deleted elsewhere, so it's neither uploaded nor taken for a moved file.
export type LocalStatus = 'unchanged' | 'changed' | 'new' | 'waiting' | 'deleted';

// More local deletes than this within the window wait for the user (PI6). Not per pass: passes start
// on their own, so files that go slowly are spread over many.
const MAX_DELETES = 20;
const WINDOW_MS = 10 * 60_000;

// abs: a clock set back must not keep a delete recent for hours.
export const isRecent = (at: number): boolean => Math.abs(Date.now() - at) < WINDOW_MS;

// How many files this device deleted on the server within the window without asking. One that still
// has a base is missing or back, not deleted there: its request failed, or it was restored.
export const sentRecently = ({ recentDeletes, files }: SyncState): number =>
	[...recentDeletes].filter(([path, at]) => isRecent(at) && !files.has(path)).length;

export interface Classified {
	status: LocalStatus;
	stat: FileStat | null; // null when deleted
	hash: string | null; // the current hash when known: always for unchanged, sometimes for new, and for changed unless skipped
}

// Changed: the current hash differs from the base. New: no base. Deleted: a base but no file.
// Updates `state` in place (touched files' stat, Unicode collisions, settled deletedElsewhere paths, moves, held deletes); the
// pass's flush saves it.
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
			out.set(path, { status: state.deletedElsewhere.has(path) ? 'waiting' : 'new', stat, hash: null });
			continue;
		}
		delete base.held; // it's back, so there is no delete to hold
		delete base.movedTo;
		if (stat.mtime === base.mtime && stat.size === base.size) {
			// shortcut: an edit that keeps both mtime and size reads as unchanged until the file next
			// changes, upgrade to re-hashing every file if that's ever seen in practice.
			out.set(path, { status: 'unchanged', stat, hash: base.hash });
			continue;
		}
		const skip = state.skipped.get(path);
		if (skip?.mtime === stat.mtime && skip.size === stat.size) {
			// Refused as it is now, so known to differ from the base. It may be huge: not read every minute.
			out.set(path, { status: 'changed', stat, hash: null });
			continue;
		}
		const hash = await sha256Hex(await vault.read(path));
		// Only touched: remember the new stat so it isn't hashed again. The hash stays (PI5).
		if (hash === base.hash) state.files.set(path, { hash, mtime: stat.mtime, size: stat.size });
		out.set(path, { status: hash === base.hash ? 'unchanged' : 'changed', stat, hash });
	}

	// Settled: the file is gone, or the server has a live one there again. A colliding path is still there.
	for (const path of state.deletedElsewhere) {
		if (out.get(path)?.status !== 'waiting' && !vault.collisions.has(path)) state.deletedElsewhere.delete(path);
	}
	for (const [path, { reason }] of state.skipped) {
		const status = out.get(path)?.status;
		// One the server refused is dropped once there is nothing to send: the file is gone, or matches its base.
		const still = reason === 'unicode_collision' ? vault.collisions.has(path) : status === 'new' || status === 'changed';
		if (!still) state.skipped.delete(path);
	}
	for (const [path, names] of vault.collisions) {
		if (state.skipped.get(path)?.reason === 'unicode_collision') continue; // one notice per path
		state.skipped.set(path, { reason: 'unicode_collision' });
		notify(`Syncd: skipped ${names.join(', ')}: the names differ only in Unicode form. Rename all but one to sync it.`);
	}

	const missing: Base[] = [];
	for (const [path, base] of state.files) {
		// A colliding path isn't deleted: its files are still there, just not synced (PI1).
		if (out.has(path) || vault.collisions.has(path)) continue;
		out.set(path, { status: 'deleted', stat: null, hash: null });
		missing.push(base);
	}
	await findMoves(vault, out, missing);
	const deleted = missing.filter((b) => b.movedTo === undefined);
	const synced = state.files.size - (missing.length - deleted.length); // a moved file counts on neither side
	// PI6: a vault that didn't load looks like this too, and must not wipe the server. Marked here
	// because the pull and the uploads add bases, after which "every file" may no longer be true.
	if (deleted.length + sentRecently(state) > MAX_DELETES || deleted.length === synced || deleted.some((b) => b.held)) {
		for (const base of deleted) base.held = true;
	}
	return out;
}

// Marks each missing file whose exact content is at a new path as moved there. One new file accounts
// for one missing file, so a new empty note can't explain away many deleted ones (PI6).
async function findMoves(vault: NfcVault, out: Map<string, Classified>, missing: Base[]): Promise<void> {
	for (const base of missing) {
		if (base.movedTo === undefined) continue;
		const target = out.get(base.movedTo);
		// Checked each time: if that file is gone or edited too, this is a delete like any other. One
		// that's still new is matched again below.
		if (!target || target.status === 'new' || target.hash !== base.hash) delete base.movedTo;
	}

	const unexplained = missing.filter((b) => b.movedTo === undefined);
	const sizes = new Set(unexplained.map((b) => b.size)); // so only files that could match are read
	const found = new Map<string, string[]>();
	for (const [path, file] of out) {
		if (file.status !== 'new' || !file.stat || !sizes.has(file.stat.size)) continue;
		file.hash = await sha256Hex(await vault.read(path));
		found.set(file.hash, [...(found.get(file.hash) ?? []), path]);
	}
	for (const base of unexplained) {
		const path = found.get(base.hash)?.shift();
		if (path === undefined) continue;
		base.movedTo = path;
		delete base.held; // it's no longer a delete, so there is nothing to ask
	}
}
