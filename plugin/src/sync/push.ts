// A whole sync pass, and its push half: send each local create, edit and delete to the server.

import { describeError, type ApiClient, type ApiError, type WriteResult } from '../api';
import { clashingWith } from './clash';
import { classify, isRecent, sentRecently } from './classify';
import { describeCombined } from './combine';
import type { DeletedElsewhere } from './deleted-elsewhere';
import { sha256Hex } from './hash';
import type { MassDelete } from './mass-delete';
import { describeClash, download, failed, pull, type PullDeps } from './pull';
import { describeSkip, type SkipReason, type SyncState } from './state';

export interface SyncDeps extends PullDeps {
	api: Pick<ApiClient, 'changes' | 'blob' | 'put' | 'delete'>;
	massDelete: MassDelete;
	deletedElsewhere: DeletedElsewhere;
	manual: boolean; // "Sync now": sends skipped files again
}

// Pull before push, and no push after a pull that stopped early: the bases may be behind the
// server's files, or belong to another history. True if it got to the end.
export async function syncPass(deps: SyncDeps): Promise<boolean> {
	return (await pull(deps)) && (await push(deps));
}

// Each step handles one path and changes its base only once the server confirms (PI5). Returning
// null means done, or left as it is for the next pass.
type Step = (deps: SyncDeps, path: string) => Promise<ApiError | null>;

// The server numbers writes without gaps, so a write numbered right after the cursor has no unseen
// change before it and the cursor can pass it (PI2). Otherwise this device's own delete would come
// back in the next pull and clash with a file created again at that path.
function passOwnWrite(state: SyncState, res: WriteResult): void {
	if (res.written && res.seq === state.cursor + 1) state.cursor = res.seq;
}

// The refusals that last until the file or the server's other files change (PAT9).
function skipReason(e: ApiError): SkipReason | null {
	if (e.kind !== 'status') return null;
	const { status, code } = e;
	if (status === 413 && code === 'too_large') return code;
	return status === 409 && (code === 'case_collision' || code === 'path_conflict') ? code : null;
}

const upload: Step = async (deps, path) => {
	const { api, vault, store, notify, manual } = deps;
	const { skipped } = store.state;
	// Before the read: an edit from here on gives another stat, so the next pass sees it as changed.
	const stat = await vault.stat(path);
	if (!stat) return null; // deleted since classify
	const data = await vault.read(path);
	const hash = await sha256Hex(data);
	const base = store.state.files.get(path);
	const res = await api.put(path, data, hash, base?.hash ?? null);
	if (!res.ok) {
		const reason = skipReason(res.error);
		if (!reason) return res.error;
		// One notice per file and reason: a note that's too large is refused again after every edit.
		if (manual || skipped.get(path)?.reason !== reason) notify(`Syncd: ${path} wasn't synced: ${describeSkip(reason)}`);
		skipped.set(path, { reason, mtime: stat.mtime, size: stat.size });
		store.changed();
		return null;
	}
	skipped.delete(path);
	// A 412 whose current hash is the one sent means an earlier attempt landed (api.md client rule).
	if (!res.value.written && res.value.current !== hash) {
		const { current } = res.value;
		if (current === null) {
			// Deleted on the server: an edit beats a delete (PAT6), so send it again as a create.
			if (!base) return { kind: 'malformed', status: 412, detail: 'a create was refused, but there is no live file' };
			store.state.files.delete(path);
			store.changed();
			return upload(deps, path);
		}
		const done = await download(deps, path, current, stat, true);
		if (typeof done === 'object' && 'copy' in done) return upload(deps, done.copy);
		return typeof done === 'object' && 'error' in done ? done.error : null; // null: edited meanwhile, or changed again on the server
	}
	store.state.files.set(path, { hash, mtime: stat.mtime, size: stat.size });
	passOwnWrite(store.state, res.value);
	if (store.state.combining) store.state.combining.uploaded++;
	store.changed();
	return null;
};

// `waiting`: new paths the server refuses until a clashing delete is done.
const remove = async (deps: SyncDeps, path: string, waiting: ReadonlySet<string>): Promise<ApiError | null> => {
	const { api, vault, store } = deps;
	const base = store.state.files.get(path);
	// The file may be back since classify, or since the user confirmed its delete (PI6).
	if (!base || (await vault.stat(path))) return null;
	const { movedTo } = base;
	if (movedTo !== undefined) {
		if (!(await vault.stat(movedTo))) return null; // gone since classify: no longer a move (PI6)
		// The old path holds the server's only copy until the new one is confirmed, so an upload that
		// was refused keeps it, unless that upload can't come first.
		if (store.state.files.get(movedTo)?.hash !== base.hash && !waiting.has(movedTo)) return null;
	}
	const res = await api.delete(path, base.hash);
	if (!res.ok) return res.error;
	if (!res.value.written && res.value.current !== null) {
		return fetchTo(deps, path, res.value.current); // changed on the server: an edit beats a delete
	}
	store.state.files.delete(path);
	passOwnWrite(store.state, res.value);
	store.changed();
	return null;
};

const restore: Step = async (deps, path) => {
	const base = deps.store.state.files.get(path);
	return base ? fetchTo(deps, path, base.hash) : null;
};

// Only where no local file is. If one appeared, or the blob is gone, the next pass sorts it out.
async function fetchTo(deps: SyncDeps, path: string, hash: string): Promise<ApiError | null> {
	const done = await download(deps, path, hash, null);
	if (typeof done === 'object' && 'clash' in done) deps.problem(describeClash(path, done.clash));
	return typeof done === 'object' && 'error' in done ? done.error : null;
}

// The server refused this one file; anything else (401, 5xx, no usable response) would fail for
// every other path too.
const isAboutOneFile = (e: ApiError): boolean => e.kind === 'status' && e.status < 500 && e.status !== 401;

async function push(deps: SyncDeps): Promise<boolean> {
	const { vault, store, notify, problem, massDelete, manual } = deps;
	const { files, skipped, recentDeletes } = store.state;
	const isHeld = (path: string) => files.get(path)?.held === true;
	try {
		const local = await classify(vault, store.state, notify); // again: the pull changed files and bases
		massDelete.keepOnly(isHeld); // classify has just unheld every file that's back
		await deps.deletedElsewhere.settle(vault, store, local);

		const edited: string[] = [];
		const deletes: string[] = [];
		const restores: string[] = [];
		const held: string[] = [];
		for (const [path, { status }] of local) {
			if (status === 'changed' || status === 'new') edited.push(path);
			else if (status !== 'deleted') continue;
			else if (massDelete.restoring.has(path)) restores.push(path);
			else if (isHeld(path) && !massDelete.confirmed.has(path)) held.push(path);
			else deletes.push(path);
		}
		// Confirming clears the count, or the next ordinary delete would ask again (PI6).
		massDelete.ask(held, sentRecently(store.state), () => recentDeletes.clear());

		if (deletes.length > 0) {
			// Expired ones go only now, so that expiring doesn't make an idle pass write data.json.
			for (const [path, at] of recentDeletes) if (!isRecent(at)) recentDeletes.delete(path);
			for (const path of deletes) {
				if (files.get(path)?.movedTo === undefined && !massDelete.confirmed.has(path)) recentDeletes.set(path, Date.now());
				else recentDeletes.delete(path);
			}
			await store.flush(); // before they're sent, so being killed partway doesn't lose the count (PI6)
		}

		const clashes = clashingWith(deletes);
		const uploads = edited.filter((path) => {
			const skip = skipped.get(path);
			if (!skip) return true;
			// What it clashed with may be going in this pass, a confirmed mass delete say. Forgetting the
			// stat sends it, and sends it again next time if this pass is interrupted between the two.
			// shortcut: if that delete can't go either, being the old path of a refused move, this is sent
			// on every pass, upgrade if that's ever seen in practice.
			if (skip.reason !== 'too_large' && clashes(path)) delete skip.mtime;
			const stat = local.get(path)?.stat;
			return manual || skip.mtime !== stat?.mtime || skip.size !== stat?.size;
		});

		// Uploads first: a rename is a create and a delete, and the content must land before the old
		// path goes. Only where the server would refuse the new path beside the old one (a case-only
		// rename, or a file turned into a folder) does that delete go before that upload (PAT8).
		const late = new Set(uploads.filter(clashes));
		const early = new Set(deletes.filter(clashingWith(uploads)));
		const steps: [Step, string[]][] = [
			[upload, uploads.filter((p) => !late.has(p))],
			[(d, p) => remove(d, p, late), [...early]],
			[upload, [...late]],
			[(d, p) => remove(d, p, new Set()), deletes.filter((p) => !early.has(p))],
			[restore, restores],
		];
		for (const [step, path] of steps.flatMap(([s, paths]) => paths.map((p): [Step, string] => [s, p]))) {
			const error = await step(deps, path);
			if (!error) continue;
			if (!isAboutOneFile(error)) {
				failed(deps, error);
				return false; // the rest stay queued: their bases haven't changed (PI5)
			}
			problem(`Syncd: ${path} wasn't synced: ${describeError(error)}`);
		}
		const { combining, deletedElsewhere } = store.state;
		if (combining) {
			delete store.state.combining;
			notify(describeCombined(combining, deletedElsewhere.size));
		}
		return true;
	} finally {
		// Used answers go now, not at the next pass: the files may be deleted again before it (PI6).
		massDelete.keepOnly(isHeld);
		await store.flush();
	}
}
