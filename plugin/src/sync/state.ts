// Sync state, kept under `sync` in data.json beside the settings. Both go through DataFile,
// which merges each part into the file, so saving one never drops the other.

import { EPOCH, HASH, isRecord, isSeq } from '../api';
import type { DataStore } from '../settings';
import type { FileStat } from './vault';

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
// `mtime` and `size` are the local file's when the server refused it, so a change is noticed even if
// it was made while Obsidian was closed. Without them the next pass sends the file again.
export interface Skipped extends Partial<FileStat> {
	reason: SkipReason;
}

export function describeSkip(reason: SkipReason): string {
	switch (reason) {
		case 'too_large':
			return "it's larger than the server accepts.";
		case 'case_collision':
			return 'another file on the server has this name with different upper or lower case.';
		case 'path_conflict':
			return 'the server would have a file and a folder with the same name.';
		case 'unicode_collision':
			return 'two or more files here have this name, with accents stored differently. Rename all but one to sync it.';
	}
}

const SKIP_REASONS: readonly string[] = ['too_large', 'case_collision', 'path_conflict', 'unicode_collision'];

// Keyed by NFC path. Maps, not objects, so a file named __proto__ is just another key.
export interface SyncState {
	epoch: string | null; // null until first link
	cursor: number;
	// Set once a pull has applied the whole listing. The epoch can't say so: it's saved partway
	// through a first link. States saved before this field existed lack it, which reads as
	// not finished: the safe way round (PAT12).
	linked?: true;
	// Present from the moment a device starts combining with a server's history until its files are
	// uploaded too, with what was done so far. Saved, so an interrupted one goes on without asking again.
	combining?: { downloaded: number; uploaded: number; copies: number };
	// Paths with a local file that the server listed as deleted during a first link. Saved, because the
	// cursor passes those changes, and without this the files would look new and be uploaded (PAT12).
	deletedElsewhere: Set<string>;
	files: Map<string, Base>;
	skipped: Map<string, Skipped>;
	// When this device last sent each delete nobody was asked about, in ms. Saved, because iOS restarts
	// the app often and a slow mass delete must not start again from zero each time (PI6).
	recentDeletes: Map<string, number>;
}

export function emptyState(): SyncState {
	return { epoch: null, cursor: 0, deletedElsewhere: new Set(), files: new Map(), skipped: new Map(), recentDeletes: new Map() };
}

// Forgets what belonged to another server history, in place, and starts combining with this one.
// `recentDeletes` stays, so PI6's count goes on.
export function startCombining(state: SyncState, epoch: string): void {
	state.epoch = epoch;
	state.cursor = 0;
	delete state.linked;
	state.combining = { downloaded: 0, uploaded: 0, copies: 0 };
	state.files.clear();
	state.deletedElsewhere.clear();
	// Refused by that history, not this one: without the stat they're sent again.
	for (const skip of state.skipped.values()) delete skip.mtime;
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

const isCounts = (v: unknown): v is NonNullable<SyncState['combining']> =>
	isRecord(v) && isSeq(v.downloaded) && isSeq(v.uploaded) && isSeq(v.copies);

const isPaths = (v: unknown): v is string[] => Array.isArray(v) && v.every((p) => typeof p === 'string');

const isTime = (v: unknown): v is number => Number.isFinite(v);

function isSkipped(v: unknown): v is Skipped {
	return (
		isRecord(v) &&
		typeof v.reason === 'string' &&
		SKIP_REASONS.includes(v.reason) &&
		(v.mtime === undefined || Number.isFinite(v.mtime)) &&
		(v.size === undefined || isSeq(v.size))
	);
}

// 0.5.0 and earlier saved only the reason. Refusing that would reset the state and lose the bases.
function withReason(v: unknown): unknown {
	if (!isRecord(v)) return v;
	return Object.fromEntries(Object.entries(v).map(([path, x]) => [path, typeof x === 'string' ? { reason: x } : x]));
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
	const { epoch, cursor, linked, combining, deletedElsewhere = [] } = raw; // 0.6.0 and earlier have neither of the last two
	const files = parseMap(raw.files, isBase);
	const skipped = parseMap(withReason(raw.skipped), isSkipped);
	const recentDeletes = parseMap(raw.recentDeletes ?? {}, isTime); // 0.5.0 and earlier have none
	if (!(epoch === null || (typeof epoch === 'string' && EPOCH.test(epoch))) || !isSeq(cursor) || !(linked === undefined || linked === true) || !files || !skipped || !recentDeletes) {
		return null;
	}
	if (!(combining === undefined || isCounts(combining)) || !isPaths(deletedElsewhere)) return null;
	return { epoch, cursor, linked, combining, deletedElsewhere: new Set(deletedElsewhere), files, skipped, recentDeletes };
}

function serialise(s: SyncState): unknown {
	return {
		epoch: s.epoch,
		cursor: s.cursor,
		linked: s.linked,
		combining: s.combining,
		deletedElsewhere: [...s.deletedElsewhere],
		files: Object.fromEntries(s.files),
		skipped: Object.fromEntries(s.skipped),
		recentDeletes: Object.fromEntries(s.recentDeletes),
	};
}

const SAVE_DELAY_MS = 5000;

export class StateStore {
	state = emptyState();
	private timer: number | undefined;
	private saved: string | null = null; // the state as last written, null if unknown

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

	// Saves now; call at the end of each pass, before trusting the saved cursor (PI2). A pass runs every
	// minute, so a state that's already on disk isn't written again.
	async flush(): Promise<void> {
		window.clearTimeout(this.timer);
		this.timer = undefined;
		const sync = serialise(this.state);
		const json = JSON.stringify(sync);
		if (json === this.saved) return;
		this.saved = null; // a failed write leaves the file unknown, so the next flush writes again
		await this.data.saveData({ sync });
		this.saved = json;
	}
}
