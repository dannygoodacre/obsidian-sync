// The engine's Vault in memory, for unit tests. Each write ticks a clock for mtime; tests can
// edit `files` directly to set up a stat that a real filesystem would give. Like Obsidian, lookups
// are exact-case, but creating a file or folder fails if the filesystem already has that name, which
// with `ignoresCase` includes one that differs only in case.

import { isSyncablePath, type FileStat, type Vault } from '../src/sync/vault';

export interface MemoryFile extends FileStat {
	data: ArrayBuffer;
}

export class MemoryVault implements Vault {
	files = new Map<string, MemoryFile>();
	folders = new Set<string>(); // they stay when emptied, as on disk
	trashed: string[] = [];
	reads = 0;
	typing = new Map<string, string>(); // a note's unsaved text in an open editor
	editorSaves: string[] = []; // each path asked about
	private clock = 1_000;

	constructor(private readonly ignoresCase = false) {}

	list(): Promise<string[]> {
		return Promise.resolve([...this.files.keys()].filter(isSyncablePath));
	}

	stat(path: string): Promise<FileStat | null> {
		const f = this.files.get(path);
		return Promise.resolve(f ? { mtime: f.mtime, size: f.size } : null);
	}

	read(path: string): Promise<ArrayBuffer> {
		this.reads++;
		const f = this.files.get(path);
		return f ? Promise.resolve(f.data.slice(0)) : Promise.reject(new Error(`No file at ${path}`));
	}

	async saveEditors(path: string): Promise<void> {
		this.editorSaves.push(path);
		const typed = this.typing.get(path);
		if (typed === undefined) return;
		await this.write(path, bytes(typed));
		this.typing.delete(path);
	}

	// eslint-disable-next-line @typescript-eslint/require-await -- async so that a refused name rejects, as Obsidian's does
	async write(path: string, data: ArrayBuffer): Promise<void> {
		if (!this.files.has(path)) this.makeRoom(path);
		this.files.set(path, { data: data.slice(0), mtime: ++this.clock, size: data.byteLength });
	}

	moveToTrash(path: string): Promise<void> {
		if (!this.files.delete(path)) return Promise.reject(new Error(`No file at ${path}`));
		this.trashed.push(path);
		return Promise.resolve();
	}

	occupant(path: string): Promise<{ path: string; folder: boolean } | null> {
		const real = this.find(path);
		return Promise.resolve(real === undefined ? null : { path: real, folder: this.folders.has(real) });
	}

	trashEmptyFolder(path: string): Promise<string | null> {
		const file = [...this.files.keys()].find((p) => p.startsWith(`${path}/`));
		if (file !== undefined) return Promise.resolve(file);
		for (const f of this.folders) if (f === path || f.startsWith(`${path}/`)) this.folders.delete(f);
		return Promise.resolve(null);
	}

	// The user renaming a file or a folder: contents and mtimes stay, and nothing goes to the trash.
	rename(from: string, to: string): void {
		const moved = [...this.files].filter(([p]) => p === from || p.startsWith(`${from}/`));
		if (moved.length === 0) throw new Error(`Nothing at ${from}`);
		for (const [p] of moved) this.files.delete(p);
		for (const f of this.folders) if (f === from || f.startsWith(`${from}/`)) this.folders.delete(f);
		for (const [p, file] of moved) {
			const target = to + p.slice(from.length);
			this.makeRoom(target);
			this.files.set(target, file);
		}
	}

	private find(path: string): string | undefined {
		const same = (p: string) => p === path || (this.ignoresCase && p.toLowerCase() === path.toLowerCase());
		if (this.files.has(path) || this.folders.has(path)) return path;
		return [...this.files.keys(), ...this.folders].find(same);
	}

	private makeRoom(path: string): void {
		const parts = path.split('/');
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join('/');
			if (this.folders.has(dir)) continue;
			if (this.find(dir) !== undefined) throw new Error('Folder already exists.');
			this.folders.add(dir);
		}
		if (this.find(path) !== undefined) throw new Error('File already exists.');
	}
}

export const bytes = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;
