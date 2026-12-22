// The server stores every path in NFC, and iOS can name files in NFD, so the engine and the state
// see only NFC paths. This maps each one to the local file's real name, which is kept as it is.

import type { FileStat, Vault } from './vault';

export class NfcVault implements Vault {
	private real = new Map<string, string>(); // NFC path → on-disk name
	// NFC paths that two or more local files share, with their names. The engine sees none of
	// them: either file could be the one the server's copy belongs to.
	collisions = new Map<string, string[]>();

	constructor(private readonly local: Vault) {}

	async list(): Promise<string[]> {
		const names = new Map<string, string[]>();
		for (const name of await this.local.list()) {
			const nfc = name.normalize('NFC');
			names.set(nfc, [...(names.get(nfc) ?? []), name]);
		}
		this.real = new Map();
		this.collisions = new Map();
		for (const [nfc, all] of names) {
			if (all.length > 1) this.collisions.set(nfc, all);
			else if (all[0] !== undefined) this.real.set(nfc, all[0]);
		}
		return [...this.real.keys()];
	}

	// A path with no local file is created under its NFC name. As of the last list().
	private name(path: string): string {
		if (this.collisions.has(path)) throw new Error(`${path} is skipped: two local files share its name in NFC`);
		return this.real.get(path) ?? path;
	}

	stat(path: string): Promise<FileStat | null> {
		return this.local.stat(this.name(path));
	}

	read(path: string): Promise<ArrayBuffer> {
		return this.local.read(this.name(path));
	}

	saveEditors(path: string): Promise<void> {
		return this.local.saveEditors(this.name(path));
	}

	async write(path: string, data: ArrayBuffer): Promise<void> {
		const name = this.name(path);
		await this.local.write(name, data);
		this.real.set(path, name);
	}

	async moveToTrash(path: string): Promise<void> {
		await this.local.moveToTrash(this.name(path));
		this.real.delete(path);
	}

	occupant(path: string): Promise<{ path: string; folder: boolean } | null> {
		return this.local.occupant(path);
	}

	trashEmptyFolder(path: string): Promise<string | null> {
		return this.local.trashEmptyFolder(path);
	}
}
