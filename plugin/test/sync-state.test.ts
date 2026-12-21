import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DataFile } from '../src/data';
import { SettingsStore } from '../src/settings';
import { classify } from '../src/sync/classify';
import { sha256Hex } from '../src/sync/hash';
import { StateStore, type Base } from '../src/sync/state';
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

test('classifies changed, new, deleted and unchanged', async () => {
	const vault = new MemoryVault();
	for (const p of ['same.md', 'edited.md', 'gone.md']) await vault.write(p, bytes(`v1 ${p}`));
	const files = new Map<string, Base>();
	for (const p of ['same.md', 'edited.md', 'gone.md']) files.set(p, await based(vault, p));
	await vault.write('edited.md', bytes('v2, longer'));
	await vault.trash('gone.md');
	await vault.write('fresh.md', bytes('new'));

	const got = await classify(vault, files);
	const status = Object.fromEntries([...got].map(([p, c]) => [p, c.status]));
	expect(status).toEqual({ 'same.md': 'unchanged', 'edited.md': 'changed', 'gone.md': 'deleted', 'fresh.md': 'new' });
	expect(got.get('edited.md')?.hash).toBe(await sha256Hex(bytes('v2, longer')));
	expect(got.get('same.md')?.hash).toBe(files.get('same.md')?.hash);
});

test('re-hashes only when mtime or size differ from the base', async () => {
	const vault = new MemoryVault();
	await vault.write('n.md', bytes('hello'));
	const base = await based(vault, 'n.md');
	const files = new Map([['n.md', base]]);
	const f = vault.files.get('n.md');
	if (!f) throw new Error('n.md');

	// Same mtime and size: trusted without reading, even though the bytes changed. This is the
	// shortcut in classify, pinned so a change to it is deliberate.
	f.data = bytes('jello');
	expect((await classify(vault, files)).get('n.md')?.status).toBe('unchanged');
	expect(vault.reads).toBe(0);

	// mtime differs, same bytes as the base: read and hashed, still unchanged.
	f.data = bytes('hello');
	f.mtime++;
	expect((await classify(vault, files)).get('n.md')?.status).toBe('unchanged');
	expect(vault.reads).toBe(1);

	// Size differs: read and hashed, changed.
	f.mtime = base.mtime;
	f.data = bytes('hello!');
	f.size = 6;
	expect((await classify(vault, files)).get('n.md')?.status).toBe('changed');
	expect(vault.reads).toBe(2);
});

test('state round-trips through data.json beside the settings', async () => {
	const a = stores(settings);
	await a.state.load();
	a.state.state.epoch = epoch;
	a.state.state.cursor = 7;
	a.state.state.files.set('__proto__', { hash: 'a'.repeat(64), mtime: 1.5, size: 3 });
	a.state.state.skipped.set('big.bin', 'too_large');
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
		{ ...good, files: [] },
		{ ...good, files: { 'n.md': { hash: 'A'.repeat(64), mtime: 1, size: 1 } } },
		{ ...good, files: { 'n.md': { hash: 'a'.repeat(64), mtime: '1', size: 1 } } },
		{ ...good, skipped: { 'n.md': 'whatever' } },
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

		s.state.changed();
		await vi.advanceTimersByTimeAsync(2000);
		await s.state.flush();
		expect(s.raw.saves).toBe(2);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(s.raw.saves).toBe(2); // flush cancelled the pending save
	});
});
