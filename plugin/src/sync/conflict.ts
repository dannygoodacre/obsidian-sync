// Conflict copies: this device's version of a file that also changed on the server, saved beside it.

import type { PullDeps } from './pull';

const two = (n: number): string => String(n).padStart(2, '0');

// A device name may hold characters that no file name can on some system, or that break Obsidian's
// links, so they become "-" here; the server still gets the name as it was set.
export function copyName(path: string, device: string, at: Date, n: number): string {
	const slash = path.lastIndexOf('/') + 1;
	const dot = path.lastIndexOf('.');
	const end = dot > slash ? dot : path.length; // a dot in a folder's name starts no extension
	const when = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}${two(at.getMinutes())}`;
	const label = `(conflict ${device.replace(/[/\\:*?"<>|#^[\]]/g, '-')} ${when})`;
	return `${path.slice(0, end)} ${label}${n > 1 ? ` ${n}` : ''}${path.slice(end)}`;
}

// Saves `data`, this device's version of `path`, under a free name and returns that name. The copy
// gets no base, so the next push sends it as a new file.
// shortcut: a name too long for the filesystem once the suffix is added fails the pass, leaving the
// original alone, upgrade to shortening the name if that's ever seen in practice.
export async function saveCopy(
	{ vault, store, notify, device }: Pick<PullDeps, 'vault' | 'store' | 'notify' | 'device'>,
	path: string,
	data: ArrayBuffer,
): Promise<string> {
	// Without case, since iOS and the server take names that differ only in case as the same file.
	const listed = await vault.list();
	const taken = new Set([...listed, ...vault.collisions.keys(), ...store.state.files.keys()].map((p) => p.toLowerCase()));
	const at = new Date();
	let n = 1;
	let copy = copyName(path, device, at, n);
	// stat as well: list() leaves out paths the server wouldn't accept, and a copy's can be too long.
	while (taken.has(copy.toLowerCase()) || (await vault.stat(copy))) copy = copyName(path, device, at, ++n);
	await vault.write(copy, data);
	notify(`Syncd: ${path} also changed on another device. Your version is saved as ${copy.slice(copy.lastIndexOf('/') + 1)}`);
	return copy;
}
