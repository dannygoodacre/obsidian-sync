// The only writer of data.json. It holds the settings at the top level, as P1 wrote them, and the
// sync state under `sync`. Each store saves just its part and this merges it into the whole, so
// saving the settings never drops the state and saving the state never drops the settings.

import { isRecord } from './api';
import { SETTING_KEYS, type DataStore } from './settings';

const KEYS: readonly string[] = [...SETTING_KEYS, 'sync'];

// Unknown keys are dropped, as before, so a stray value (a hand-added token, say) isn't kept.
function known(v: unknown): Record<string, unknown> {
	return isRecord(v) ? Object.fromEntries(Object.entries(v).filter(([k]) => KEYS.includes(k))) : {};
}

export class DataFile implements DataStore {
	private data: Record<string, unknown> = {};
	private writes: Promise<void> = Promise.resolve();

	constructor(private readonly file: DataStore) {}

	async loadData(): Promise<unknown> {
		const raw = await this.file.loadData();
		this.data = known(raw);
		return raw;
	}

	// Writes run one at a time, each with the latest whole, so an older write can't land last.
	saveData(part: unknown): Promise<void> {
		this.data = { ...this.data, ...known(part) };
		const write = this.writes.then(() => this.file.saveData(this.data));
		this.writes = write.catch(() => undefined); // the caller sees the failure; the next write still runs
		return write;
	}
}
