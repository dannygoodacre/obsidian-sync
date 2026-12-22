// Names that can't exist side by side: equal without case, or a file with the name of another's folder.

import type { Vault } from './vault';

// The path and each folder above it, without case: 'A/n.md' gives 'a' and 'a/n.md'.
const levels = (path: string): string[] =>
	path.toLowerCase().split('/').map((_, i, all) => all.slice(0, i + 1).join('/'));

// Whether the server would refuse a path while any of `others` is live (api.md's case_collision and
// path_conflict). Sets rather than pairs, since renaming a folder can bring thousands of each.
export function clashingWith(others: string[]): (path: string) => boolean {
	const whole = new Set(others.map((p) => p.toLowerCase()));
	const any = new Set(others.flatMap(levels));
	return (path) => any.has(path.toLowerCase()) || levels(path).some((l) => whole.has(l));
}

// Makes room for a new file at `path`, or returns the local file in its way. The filesystem decides,
// since only some ignore case. Only folders holding no file at all are moved out of the way: a rename
// elsewhere leaves them behind, and no other device knows of them (PI1).
export async function clearWay(vault: Vault, path: string): Promise<string | null> {
	const parts = path.split('/');
	for (let i = 1; i <= parts.length; i++) {
		const wanted = parts.slice(0, i).join('/');
		const there = await vault.occupant(wanted);
		if (!there) return null; // so nothing is below it either
		if (!there.folder) return there.path;
		if (i < parts.length && there.path === wanted) continue; // the folder the file goes in
		return vault.trashEmptyFolder(there.path);
	}
	return null;
}
