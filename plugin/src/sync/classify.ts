import { sha256Hex } from './hash';
import type { Base } from './state';
import type { FileStat, Vault } from './vault';

export type LocalStatus = 'unchanged' | 'changed' | 'new' | 'deleted';

export interface Classified {
	status: LocalStatus;
	stat: FileStat | null; // null when deleted
	hash: string | null; // the current hash when known: always for unchanged and changed
}

// Changed: the current hash differs from the base. New: no base. Deleted: a base but no file.
export async function classify(vault: Vault, files: ReadonlyMap<string, Base>): Promise<Map<string, Classified>> {
	const out = new Map<string, Classified>();
	for (const path of await vault.list()) {
		const stat = await vault.stat(path);
		if (!stat) continue; // removed since the listing: the loop below marks it deleted if it has a base
		const base = files.get(path);
		if (!base) {
			out.set(path, { status: 'new', stat, hash: null });
			continue;
		}
		// shortcut: an edit that keeps both mtime and size reads as unchanged until the file next
		// changes, upgrade to re-hashing every file if that's ever seen in practice.
		const hash = stat.mtime === base.mtime && stat.size === base.size ? base.hash : await sha256Hex(await vault.read(path));
		out.set(path, { status: hash === base.hash ? 'unchanged' : 'changed', stat, hash });
	}
	for (const path of files.keys()) {
		if (!out.has(path)) out.set(path, { status: 'deleted', stat: null, hash: null });
	}
	return out;
}
