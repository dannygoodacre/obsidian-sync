// The engine's Vault in memory, for unit tests. Each write ticks a clock for mtime; tests can
// edit `files` directly to set up a stat that a real filesystem would give.

import { isSyncablePath, type FileStat, type Vault } from '../src/sync/vault';

export interface MemoryFile extends FileStat {
	data: ArrayBuffer;
}

export class MemoryVault implements Vault {
	files = new Map<string, MemoryFile>();
	trashed: string[] = [];
	reads = 0;
	private clock = 1_000;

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

	write(path: string, data: ArrayBuffer): Promise<void> {
		this.files.set(path, { data: data.slice(0), mtime: ++this.clock, size: data.byteLength });
		return Promise.resolve();
	}

	moveToTrash(path: string): Promise<void> {
		if (!this.files.delete(path)) return Promise.reject(new Error(`No file at ${path}`));
		this.trashed.push(path);
		return Promise.resolve();
	}
}

export const bytes = (s: string): ArrayBuffer => new TextEncoder().encode(s).buffer;
