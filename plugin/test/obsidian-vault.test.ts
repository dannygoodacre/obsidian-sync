import { expect, test, vi } from 'vitest';
import type { Vault } from 'obsidian';

// The package has types only, so main.ts needs stand-ins for the classes it extends or checks.
vi.mock('obsidian', () => {
	const stub = () => class {};
	return { Modal: stub(), Notice: stub(), Plugin: stub(), PluginSettingTab: stub(), Setting: stub(), TFolder: stub(), requestUrl: undefined };
});

const { ObsidianVault } = await import('../src/main');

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
	return { trashed, vault: new ObsidianVault(fake as unknown as Vault) };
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
