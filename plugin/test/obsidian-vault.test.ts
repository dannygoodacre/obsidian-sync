import { expect, test, vi } from 'vitest';
import type { Vault, Workspace } from 'obsidian';

// The package has types only, so main.ts needs stand-ins for the classes it extends or checks.
vi.mock('obsidian', () => {
	const stub = () => class {};
	return { ButtonComponent: stub(), Modal: stub(), Notice: stub(), Plugin: stub(), PluginSettingTab: stub(), Setting: stub(), TextFileView: stub(), TFolder: stub(), requestUrl: undefined };
});

const { ObsidianVault } = await import('../src/main');
const { TextFileView } = await import('obsidian');

// A disk that ignores case, with a folder Notes, and an index that knows it only by that name.
function vaultWith(listing: Record<string, { files: string[]; folders: string[] }>) {
	const trashed: string[] = [];
	const fake = {
		getAbstractFileByPath: () => null,
		getAllLoadedFiles: () => [{ path: '/' }, { path: 'Notes' }],
		adapter: {
			stat: (p: string) => Promise.resolve(p.toLowerCase() === 'notes' ? { type: 'folder' } : null),
			list: (p: string) => Promise.resolve(listing[p]),
			trashLocal: (p: string) => Promise.resolve(void trashed.push(p)),
		},
	};
	return { trashed, vault: new ObsidianVault(fake as unknown as Vault, {} as Workspace) };
}

test('occupant finds a folder in another case under its real name', async () => {
	const { vault } = vaultWith({});
	expect(await vault.occupant('notes')).toEqual({ path: 'Notes', folder: true });
	expect(await vault.occupant('other')).toBeNull();
});

// PI1: the index leaves out hidden files, so only the disk can say that a folder is empty.
test('PI1: only a folder with no file at any depth is trashed', async () => {
	const nested = { Notes: { files: [], folders: ['Notes/s'] } };
	const hidden = vaultWith({ ...nested, 'Notes/s': { files: ['Notes/s/.hidden'], folders: [] } });
	expect(await hidden.vault.trashEmptyFolder('Notes')).toBe('Notes/s/.hidden');
	expect(hidden.trashed).toEqual([]);

	const empty = vaultWith({ ...nested, 'Notes/s': { files: [], folders: [] } });
	expect(await empty.vault.trashEmptyFolder('Notes')).toBeNull();
	expect(empty.trashed).toEqual(['Notes']);
});

// PI1: any pane may hold typing that isn't on disk yet, and a failed save must stop the overwrite.
test('PI1: saveEditors saves every pane showing the file, and no other', async () => {
	const saved: string[] = [];
	const pane = (name: string, path: string | null, save = () => Promise.resolve(void saved.push(name))) => {
		const view = Object.create(TextFileView.prototype) as object;
		return { view: Object.assign(view, { file: path === null ? null : { path }, save }) };
	};
	const vaultOn = (...leaves: { view: object }[]) =>
		new ObsidianVault({} as Vault, { iterateAllLeaves: (f: (leaf: { view: object }) => void) => leaves.forEach(f) } as unknown as Workspace);

	await vaultOn(pane('left', 'n.md'), pane('other', 'm.md'), { view: { file: { path: 'n.md' } } }, pane('empty', null), pane('right', 'n.md')).saveEditors('n.md');
	expect(saved).toEqual(['left', 'right']);
	await expect(vaultOn(pane('full', 'n.md', () => Promise.reject(new Error('disk full')))).saveEditors('n.md')).rejects.toThrow('disk full');
});
