// Sync state, kept under `sync` in data.json beside the settings. Both go through DataFile,
// which merges each part into the file, so saving one never drops the other.

import { EPOCH, HASH, isRecord, isSeq } from '../api';
import type { DataStore } from '../settings';

export interface Base {
	hash: string; // the hash both sides last agreed on
	// The local file's mtime and size when that hash was last seen: only a cache for skipping
	// re-hashes, so refreshing them isn't a base change (PI5 covers the hash).
	mtime: number;
	size: number;
	// This file is missing locally and its delete waits for the user (PI6). Saved, because the next
	// pass or a restart may no longer see a mass delete once other files have synced.
	held?: true;
	// This file is missing locally because it was moved: a file with exactly this content is at that
	// path, so its delete doesn't count towards a mass delete (PI6). Saved, because once the new path
	// is uploaded it no longer looks new, and an interrupted move would turn into deletes (PAT15).
	movedTo?: string;
}

export type SkipReason = 'too_large' | 'case_collision' | 'path_conflict' | 'unicode_collision';
const SKIP_REASONS: readonly string[] = ['too_large', 'case_collision', 'path_conflict', 'unicode_collision'];

// Keyed by NFC path. Maps, not objects, so a file named __proto__ is just another key.
export interface SyncState {
	epoch: string | null; // null until first link
	cursor: number;
	// Set once a pull has applied the whole listing. The epoch can't say so: it's saved partway
	// through a first link. States saved before this field existed lack it, which reads as
	// not finished: the safe way round (PAT12).
	linked?: true;
	files: Map<string, Base>;
	skipped: Map<string, SkipReason>;
}

export function emptyState(): SyncState {
	return { epoch: null, cursor: 0, files: new Map(), skipped: new Map() };
}

function isBase(v: unknown): v is Base {
	return (
		isRecord(v) &&
		typeof v.hash === 'string' &&
		HASH.test(v.hash) &&
		Number.isFinite(v.mtime) &&
		isSeq(v.size) &&
		(v.held === undefined || v.held === true) &&
		(v.movedTo === undefined || typeof v.movedTo === 'string')
	);
}

function isSkipReason(v: unknown): v is SkipReason {
	return typeof v === 'string' && SKIP_REASONS.includes(v);
}

function parseMap<T>(v: unknown, isValue: (x: unknown) => x is T): Map<string, T> | null {
	if (!isRecord(v)) return null;
	const map = new Map<string, T>();
	for (const [k, x] of Object.entries(v)) {
		if (!isValue(x)) return null;
		map.set(k, x);
	}
	return map;
}

// null if any part is the wrong shape: a half-trusted state could hold a wrong base.
export function parseState(raw: unknown): SyncState | null {
	if (!isRecord(raw)) return null;
	const { epoch, cursor, linked } = raw;
	const files = parseMap(raw.files, isBase);
	const skipped = parseMap(raw.skipped, isSkipReason);
	if (!(epoch === null || (typeof epoch === 'string' && EPOCH.test(epoch))) || !isSeq(cursor) || !(linked === undefined || linked === true) || !files || !skipped) {
		return null;
	}
	return { epoch, cursor, linked, files, skipped };
}

function serialise(s: SyncState): unknown {
	return { epoch: s.epoch, cursor: s.cursor, linked: s.linked, files: Object.fromEntries(s.files), skipped: Object.fromEntries(s.skipped) };
}

const SAVE_DELAY_MS = 5000;

export class StateStore {
	state = emptyState();
	private timer: number | undefined;

	constructor(
		private readonly data: DataStore,
		private readonly notify: (message: string) => void,
	) {}

	// No `sync` part is a first run. A bad one falls back to an empty state, which the next pass
	// treats as a first link: it compares every file with the server, so no local edit is lost.
	async load(): Promise<void> {
		const raw = await this.data.loadData();
		const part = isRecord(raw) ? raw.sync : undefined;
		if (part === undefined) {
			this.state = emptyState();
			return;
		}
		const parsed = parseState(part);
		if (!parsed) this.notify('Syncd: the saved sync state was unreadable, so it was reset. The next sync compares every file with the server.');
		this.state = parsed ?? emptyState();
	}

	// Call after changing `state`. Saves 5 s after the first unsaved change, so a busy pass writes
	// data.json at most every 5 s and a long one still saves along the way.
	changed(): void {
		this.timer ??= window.setTimeout(() => {
			this.flush().catch((e: unknown) => this.notify(`Syncd: couldn't save sync state (${String(e)}).`));
		}, SAVE_DELAY_MS);
	}

	// Saves now; call at the end of each pass, before trusting the saved cursor (PI2).
	async flush(): Promise<void> {
		window.clearTimeout(this.timer);
		this.timer = undefined;
		await this.data.saveData({ sync: serialise(this.state) });
	}
}
