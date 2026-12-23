import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DataFile } from '../src/data';
import { SettingsStore } from '../src/settings';
import { classify } from '../src/sync/classify';
import { sha256Hex } from '../src/sync/hash';
import { NfcVault } from '../src/sync/nfc';
import { StateStore, emptyState, type Base, type SyncState } from '../src/sync/state';
import { isSyncablePath } from '../src/sync/vault';
import { MemoryVault, bytes } from './memory-vault';

// Node has no window; state.ts uses window's timers, which fake timers then replace.
beforeEach(() => {
	vi.stubGlobal('window', globalThis);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const settings = { serverUrl: 'https://h', deviceName: 'd', tokenSecret: 's' };
const epoch = '3f1c9a47be0d4e2a8c5b6d7e90a1f2b3';

// A plugin's loadData/saveData over one in-memory data.json.
function plugin(initial: unknown) {
	const p = { saved: structuredClone(initial), saves: 0 };
	return Object.assign(p, {
		loadData: () => Promise.resolve(structuredClone(p.saved)),
		saveData: (d: unknown) => {
			p.saves++;
			p.saved = structuredClone(d);
			return Promise.resolve();
		},
	});
}

function stores(initial: unknown) {
	const raw = plugin(initial);
	const file = new DataFile(raw);
	const notices: string[] = [];
	return {
		raw,
		notices,
		settings: new SettingsStore(file, { getSecret: () => null }),
		state: new StateStore(file, (m) => notices.push(m)),
	};
}

test('listing rules follow api.md, leaving out .obsidian/ and .trash/', () => {
	for (const p of ['n.md', 'a/b/c.png', 'café.md', 'a.b/c', 'x'.repeat(1024)]) expect(isSyncablePath(p), p).toBe(true);
	for (const p of ['.obsidian/app.json', '.trash/n.md', 'a/.git/x', '/n.md', 'a//b', 'a/', 'a\\b', 'a\0b', '\uD800.md', 'x'.repeat(1025), 'é'.repeat(513)]) {
		expect(isSyncablePath(p), p).toBe(false);
	}
});

test('the memory vault lists only syncable paths', async () => {
	const vault = new MemoryVault();
	for (const p of ['n.md', '.obsidian/app.json', '.trash/old.md']) await vault.write(p, bytes('x'));
	expect(await vault.list()).toEqual(['n.md']);
});

// Hashes compare as strings with the server's, which are lowercase hex.
test('sha256Hex is lowercase hex SHA-256', async () => {
	expect(await sha256Hex(bytes('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
	expect(await sha256Hex(new ArrayBuffer(0))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});

async function based(vault: MemoryVault, path: string): Promise<Base> {
	const f = vault.files.get(path);
	if (!f) throw new Error(path);
	return { hash: await sha256Hex(f.data), mtime: f.mtime, size: f.size };
}

function stateWith(files: Map<string, Base>) {
	return { ...emptyState(), files };
}

async function run(local: MemoryVault, state: SyncState, notices: string[] = []) {
	return classify(new NfcVault(local), state, (m) => notices.push(m));
}

test('classifies changed, new, deleted and unchanged', async () => {
	const vault = new MemoryVault();
	for (const p of ['same.md', 'edited.md', 'gone.md']) await vault.write(p, bytes(`v1 ${p}`));
	const files = new Map<string, Base>();
	for (const p of ['same.md', 'edited.md', 'gone.md']) files.set(p, await based(vault, p));
	await vault.write('edited.md', bytes('v2, longer'));
	await vault.moveToTrash('gone.md');
	await vault.write('fresh.md', bytes('new'));

	const got = await run(vault, stateWith(files));
	const status = Object.fromEntries([...got].map(([p, c]) => [p, c.status]));
	expect(status).toEqual({ 'same.md': 'unchanged', 'edited.md': 'changed', 'gone.md': 'deleted', 'fresh.md': 'new' });
	expect(got.get('edited.md')?.hash).toBe(await sha256Hex(bytes('v2, longer')));
	expect(got.get('same.md')?.hash).toBe(files.get('same.md')?.hash);
});

test('re-hashes only when mtime or size differ from the base', async () => {
	const vault = new MemoryVault();
	await vault.write('n.md', bytes('hello'));
	const base = await based(vault, 'n.md');
	const state = stateWith(new Map([['n.md', base]]));
	const f = vault.files.get('n.md');
	if (!f) throw new Error('n.md');

	// Same mtime and size: trusted without reading, even though the bytes changed. This is the
	// shortcut in classify, pinned so a change to it is deliberate.
	f.data = bytes('jello');
	expect((await run(vault, state)).get('n.md')?.status).toBe('unchanged');
	expect(vault.reads).toBe(0);

	// Size differs: read and hashed, changed, and the base is left alone (PI5).
	f.data = bytes('hello!');
	f.size = 6;
	expect((await run(vault, state)).get('n.md')?.status).toBe('changed');
	expect(vault.reads).toBe(1);
	expect(state.files.get('n.md')).toEqual(base);
});

// A touched file (new mtime, same bytes) is hashed once; its stat is then remembered, keeping the
// hash, so the next classify trusts it again instead of re-hashing every pass.
test('a touched file is hashed once, then not again', async () => {
	const vault = new MemoryVault();
	await vault.write('n.md', bytes('hello'));
	const base = await based(vault, 'n.md');
	const state = stateWith(new Map([['n.md', base]]));
	await vault.write('n.md', bytes('hello'));

	expect((await run(vault, state)).get('n.md')?.status).toBe('unchanged');
	expect(vault.reads).toBe(1);
	expect(state.files.get('n.md')).toEqual({ ...base, mtime: base.mtime + 1 });
	expect((await run(vault, state)).get('n.md')?.status).toBe('unchanged');
	expect(vault.reads).toBe(1);
});

// Hashing every new file on each pass would read a whole imported vault twice.
test('a new file is read only if its size matches a missing file\'s', async () => {
	const vault = new MemoryVault();
	await vault.write('old.md', bytes('hello'));
	const state = stateWith(new Map([['old.md', await based(vault, 'old.md')]]));
	await vault.write('longer.md', bytes('hello, world'));
	await run(vault, state);
	expect(vault.reads).toBe(0); // nothing is missing

	vault.rename('old.md', 'new.md');
	await run(vault, state);
	expect(vault.reads).toBe(1);
	expect(state.files.get('old.md')?.movedTo).toBe('new.md');
});

const nfc = 'caf\u00e9.md';
const nfd = 'cafe\u0301.md';

// The server keys paths in NFC; iOS may name the file in NFD. The engine and state use NFC.
test('an NFD local file is classified under its NFC key', async () => {
	const vault = new MemoryVault();
	await vault.write(nfd, bytes('x'));
	const got = await run(vault, emptyState());
	expect([...got.keys()]).toEqual([nfc]);
	expect(got.get(nfc)?.status).toBe('new');
});

test('a write to the NFC path updates the NFD-named file, and a missing one is created in NFC', async () => {
	const local = new MemoryVault();
	await local.write(nfd, bytes('old'));
	const vault = new NfcVault(local);
	await vault.list();
	await vault.write(nfc, bytes('new'));
	expect([...local.files.keys()]).toEqual([nfd]);
	expect(new TextDecoder().decode(await vault.read(nfc))).toBe('new');

	await vault.write('na\u0303o.md'.normalize('NFC'), bytes('y'));
	expect([...local.files.keys()]).toEqual([nfd, 'n\u00e3o.md']);
});

test('two names that collide in NFC are both skipped, with one notice, and never deleted', async () => {
	const vault = new MemoryVault();
	await vault.write(nfc, bytes('a'));
	await vault.write(nfd, bytes('b'));
	const state = stateWith(new Map([[nfc, { hash: 'a'.repeat(64), mtime: 1, size: 1 }]]));
	const notices: string[] = [];

	expect((await run(vault, state, notices)).size).toBe(0);
	expect(state.skipped.get(nfc)).toEqual({ reason: 'unicode_collision' });
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain(nfc);
	expect(notices[0]).toContain(nfd);
	await run(vault, state, notices);
	expect(notices).toHaveLength(1); // once per path

	await vault.moveToTrash(nfd); // resolved: synced again
	expect((await run(vault, state, notices)).get(nfc)?.status).toBe('changed');
	expect(state.skipped.has(nfc)).toBe(false);
});

test('state round-trips through data.json beside the settings', async () => {
	const a = stores(settings);
	await a.state.load();
	a.state.state.epoch = epoch;
	a.state.state.cursor = 7;
	a.state.state.linked = true;
	a.state.state.combining = { downloaded: 1, uploaded: 2, copies: 3 };
	a.state.state.deletedElsewhere.add('waiting.md');
	a.state.state.files.set('__proto__', { hash: 'a'.repeat(64), mtime: 1.5, size: 3, movedTo: 'b/n.md' });
	a.state.state.skipped.set('big.bin', { reason: 'too_large', mtime: 1.5, size: 9 });
	a.state.state.skipped.set(nfc, { reason: 'unicode_collision' });
	a.state.state.recentDeletes.set('gone.md', 1_766_400_000_000);
	await a.state.flush();

	const b = stores(a.raw.saved);
	await b.state.load();
	expect(b.state.state).toEqual(a.state.state);
	expect(b.notices).toEqual([]);
});

test('saving state keeps the settings, and saving settings keeps the state', async () => {
	const s = stores(settings);
	await s.settings.load();
	await s.state.load();
	s.state.state.cursor = 3;
	await s.state.flush();
	expect(s.raw.saved).toMatchObject(settings);

	await s.settings.update({ deviceName: 'phone' });
	expect(s.raw.saved).toMatchObject({ ...settings, deviceName: 'phone', sync: { cursor: 3 } });

	const again = stores(s.raw.saved);
	await again.state.load();
	expect(again.state.state.cursor).toBe(3);
});

// A reset would lose every base, turning each note edited on two devices into a conflict.
test('state saved by 0.5.0, with bare reasons in `skipped` and no recent deletes, loads without a reset', async () => {
	const files = { 'n.md': { hash: 'a'.repeat(64), mtime: 1, size: 1 } };
	const skipped = { 'a.md': 'too_large', 'b.md': 'case_collision', 'c.md': 'path_conflict', [nfc]: 'unicode_collision' };
	const s = stores({ ...settings, sync: { epoch, cursor: 7, linked: true, files, skipped } });
	await s.state.load();
	expect(s.notices).toEqual([]);
	expect(s.state.state).toMatchObject({ epoch, cursor: 7, linked: true });
	expect(Object.fromEntries(s.state.state.files)).toEqual(files);
	expect(s.state.state.recentDeletes.size).toBe(0);
	expect(Object.fromEntries(s.state.state.skipped)).toEqual(Object.fromEntries(Object.entries(skipped).map(([p, reason]) => [p, { reason }])));
});

test('state saved by 0.6.0 loads without a reset, and as neither combining nor waiting', async () => {
	const files = { 'n.md': { hash: 'a'.repeat(64), mtime: 1, size: 1 } };
	const s = stores({ ...settings, sync: { epoch, cursor: 7, linked: true, files, skipped: {}, recentDeletes: { 'x.md': 5 } } });
	await s.state.load();
	expect(s.notices).toEqual([]);
	expect(s.state.state).toEqual({
		epoch, cursor: 7, linked: true, files: new Map(Object.entries(files)), skipped: new Map(), recentDeletes: new Map([['x.md', 5]]), deletedElsewhere: new Set(),
	});
});

// A pass runs every minute, and data.json may be watched by backups or other sync tools.
test('a flush with nothing new writes nothing, unless the last write failed', async () => {
	const s = stores(settings);
	await s.state.load();
	await s.state.flush();
	await s.state.flush();
	expect(s.raw.saves).toBe(1);

	const { saveData } = s.raw;
	s.raw.saveData = () => Promise.reject(new Error('disk full'));
	s.state.state.cursor = 1;
	await expect(s.state.flush()).rejects.toThrow('disk full');
	s.raw.saveData = saveData;
	s.state.state.cursor = 0; // what was last known to be on disk: the failed write may have changed it
	await s.state.flush();
	expect(s.raw.saves).toBe(2);
});

test('no sync part is a first run: empty state, no notice', async () => {
	const s = stores(settings);
	await s.state.load();
	expect(s.state.state).toMatchObject({ epoch: null, cursor: 0 });
	expect(s.notices).toEqual([]);
});

test('a corrupt or wrongly shaped sync part falls back to an empty state with one notice; the settings survive', async () => {
	const good = { epoch, cursor: 1, files: {}, skipped: {} };
	const bad: unknown[] = [
		'garbage',
		null,
		[],
		{ ...good, epoch: 'nope' },
		{ ...good, cursor: -1 },
		{ ...good, linked: 'yes' },
		{ ...good, combining: true },
		{ ...good, combining: { downloaded: 1, uploaded: -1, copies: 0 } },
		{ ...good, deletedElsewhere: { 'n.md': true } },
		{ ...good, deletedElsewhere: [7] },
		{ ...good, files: [] },
		{ ...good, files: { 'n.md': { hash: 'A'.repeat(64), mtime: 1, size: 1 } } },
		{ ...good, files: { 'n.md': { hash: 'a'.repeat(64), mtime: '1', size: 1 } } },
		{ ...good, files: { 'n.md': { hash: 'a'.repeat(64), mtime: 1, size: 1, movedTo: 7 } } },
		{ ...good, skipped: { 'n.md': 'whatever' } },
		{ ...good, recentDeletes: { 'n.md': 'now' } },
		{ ...good, skipped: { 'n.md': { reason: 'whatever' } } },
		{ ...good, skipped: { 'n.md': { reason: 'too_large', mtime: '1' } } },
	];
	for (const sync of bad) {
		const s = stores({ ...settings, sync });
		await s.settings.load();
		await s.state.load();
		expect(s.state.state, JSON.stringify(sync)).toMatchObject({ epoch: null, cursor: 0 });
		expect(s.state.state.files.size).toBe(0);
		expect(s.notices).toHaveLength(1);
		expect(s.settings.settings).toEqual(settings);
		await s.state.flush();
		expect(s.raw.saved).toMatchObject(settings);
	}
});

describe('saving', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test('saves at most every 5 s, and flush saves at once', async () => {
		const s = stores(settings);
		await s.state.load();
		s.state.changed();
		s.state.changed();
		await vi.advanceTimersByTimeAsync(4999);
		s.state.changed();
		expect(s.raw.saves).toBe(0);
		await vi.advanceTimersByTimeAsync(1);
		expect(s.raw.saves).toBe(1);

		s.state.state.cursor++;
		s.state.changed();
		await vi.advanceTimersByTimeAsync(2000);
		await s.state.flush();
		expect(s.raw.saves).toBe(2);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(s.raw.saves).toBe(2); // flush cancelled the pending save
	});
});
