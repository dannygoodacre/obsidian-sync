// What the engine needs from a vault. main.ts adapts Obsidian's Vault to it; tests use an
// in-memory one. Contents are ArrayBuffers, never strings, because vaults hold attachments.

export interface FileStat {
	mtime: number;
	size: number;
}

export interface Vault {
	// Every file, as a vault-relative path, that passes isSyncablePath. Local vaults give on-disk
	// names; NfcVault, which the engine uses, gives NFC paths.
	list(): Promise<string[]>;
	stat(path: string): Promise<FileStat | null>;
	read(path: string): Promise<ArrayBuffer>;
	// Writes typing that's still only in an open editor to the file. Rejects if that fails.
	saveEditors(path: string): Promise<void>;
	// Creates the file and any missing folders, or replaces its contents.
	write(path: string, data: ArrayBuffer): Promise<void>;
	// To Obsidian's .trash, so a removed file can still be recovered by hand. Not named trash():
	// the Obsidian lint takes any Vault.trash() call for Obsidian's own.
	moveToTrash(path: string): Promise<void>;
	// What the filesystem has under this name, with its real spelling: one that ignores case finds
	// 'Note.md' for 'note.md', which stat() doesn't. null if the name is free.
	occupant(path: string): Promise<{ path: string; folder: boolean } | null>;
	// Moves a folder to .trash, unless it holds a file at any depth, hidden ones included: then it
	// returns that file's path and changes nothing.
	trashEmptyFolder(path: string): Promise<string | null>;
}

// api.md's path rules, so the engine never sees a path the server would reject. The dot rule
// also leaves out .obsidian/ and .trash/. NFC isn't checked: the server normalises it.
export function isSyncablePath(path: string): boolean {
	return (
		!/[\\\0]/.test(path) &&
		!/\p{Cs}/u.test(path) && // a lone surrogate has no UTF-8 form
		new TextEncoder().encode(path).length <= 1024 &&
		path.split('/').every((s) => s !== '' && !s.startsWith('.'))
	);
}
