// Conflict copies: this device's version of a file that also changed on the server, saved beside it.

import { clearWay } from './clash';
import { sha256Hex } from './hash';
import type { PullDeps } from './pull';

const two = (n: number): string => String(n).padStart(2, '0');

// The name up to its extension, and the extension.
function split(path: string): [string, string] {
	const slash = path.lastIndexOf('/') + 1;
	const dot = path.lastIndexOf('.');
	const end = dot > slash ? dot : path.length; // a dot in a folder's name starts no extension
	return [path.slice(0, end), path.slice(end)];
}

// A device name may hold characters that no file name can on some system, or that break Obsidian's
// links, so they become "-" here; the server still gets the name as it was set.
export function copyName(path: string, device: string, at: Date, n: number): string {
	const [stem, ext] = split(path);
	const when = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}${two(at.getMinutes())}`;
	const label = `(conflict ${device.replace(/[/\\:*?"<>|#^[\]]/g, '-')} ${when})`;
	return `${stem} ${label}${n > 1 ? ` ${n}` : ''}${ext}`;
}

// Whether copyName could have made `copy` for `path`, on any device. A device name has no spaces, so
// a copy of a copy doesn't match.
export function isCopyOf(copy: string, path: string): boolean {
	const [stem, ext] = split(path);
	return (
		copy.startsWith(stem) &&
		copy.endsWith(ext) &&
		/^ \(conflict [^/ ]+ \d{4}-\d{2}-\d{2} \d{4}\)( \d+)?$/.test(copy.slice(stem.length, copy.length - ext.length))
	);
}

// The copy of `path` with exactly this content that another device already sent, so devices holding
// the same newer text after a restore make one copy between them (PAT17). It's written here now rather
// than left to the listing: if it was deleted on the server meanwhile, this text would be lost (PI1).
async function sharedCopy({ vault, live }: Pick<PullDeps, 'vault' | 'live'>, path: string, data: ArrayBuffer): Promise<string | null> {
	if (!live) return null;
	const hash = await sha256Hex(data);
	for (const [copy, theirs] of live) {
		if (theirs !== hash || !isCopyOf(copy, path) || vault.collisions.has(copy)) continue;
		if (await vault.stat(copy)) {
			if ((await sha256Hex(await vault.read(copy))) === hash) return copy;
		} else if ((await clearWay(vault, copy)) === null) {
			await vault.write(copy, data);
			return copy;
		}
		// Another file has that name here, so this text still needs a copy of its own (PI1).
	}
	return null;
}

// Saves `data`, this device's version of `path`, under a free name and returns that name. The copy
// gets no base, so the next push sends it as a new file.
// shortcut: a name too long for the filesystem once the suffix is added fails the pass, leaving the
// original alone, upgrade to shortening the name if that's ever seen in practice.
export async function saveCopy(
	{ vault, store, notify, device, live }: Pick<PullDeps, 'vault' | 'store' | 'notify' | 'device' | 'live'>,
	path: string,
	data: ArrayBuffer,
): Promise<string> {
	// Without case, since iOS and the server take names that differ only in case as the same file.
	const listed = await vault.list();
	const shared = await sharedCopy({ vault, live }, path, data);
	if (shared !== null) return shared;
	const taken = new Set([...listed, ...vault.collisions.keys(), ...store.state.files.keys()].map((p) => p.toLowerCase()));
	const at = new Date();
	let n = 1;
	let copy = copyName(path, device, at, n);
	// stat as well: list() leaves out paths the server wouldn't accept, and a copy's can be too long.
	while (taken.has(copy.toLowerCase()) || (await vault.stat(copy))) copy = copyName(path, device, at, ++n);
	await vault.write(copy, data);
	const { combining } = store.state;
	if (combining) combining.copies++; // in the summary, since a first link can make hundreds
	else notify(`Syncd: ${path} also changed on another device. Your version is saved as ${copy.slice(copy.lastIndexOf('/') + 1)}`);
	return copy;
}
