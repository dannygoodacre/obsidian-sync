import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ApiClient, type Change, type HttpResponse, type Transport } from '../src/api';
import { DataFile } from '../src/data';
import { sha256Hex } from '../src/sync/hash';
import { NfcVault } from '../src/sync/nfc';
import { pull } from '../src/sync/pull';
import { StateStore, parseState } from '../src/sync/state';
import { MemoryVault, bytes } from './memory-vault';
import { fetchTransport, startSyncd, type Syncd } from './syncd';

const origin = 'https://syncd.test';
let syncd: Syncd;

beforeEach(async () => {
	vi.stubGlobal('window', globalThis); // state.ts uses window's timers
	serverHashes.clear();
	syncd = await startSyncd();
}, 120_000);

afterEach(async () => {
	vi.unstubAllGlobals();
	await syncd?.stop();
});

const auth = () => ({ Authorization: `Bearer ${syncd.token}`, 'X-Device-Id': 'other' });

// Another device's writes. Remembers each live hash, to update it with If-Match.
const serverHashes = new Map<string, string>();

async function put(path: string, data: Uint8Array<ArrayBuffer> | string): Promise<{ hash: string; seq: number }> {
	const base = serverHashes.get(path);
	const precondition: Record<string, string> = base ? { 'If-Match': `"${base}"` } : { 'If-None-Match': '*' };
	const res = await fetch(`${syncd.url}/v1/files/${encodeURI(path)}`, { method: 'PUT', headers: { ...auth(), ...precondition }, body: data });
	expect(res.status, path).toBeLessThan(300);
	const body = (await res.json()) as { hash: string; seq: number };
	serverHashes.set(path, body.hash);
	return body;
}

async function del(path: string, hash: string): Promise<void> {
	const res = await fetch(`${syncd.url}/v1/files/${encodeURI(path)}`, { method: 'DELETE', headers: { ...auth(), 'If-Match': `"${hash}"` } });
	expect(res.status, path).toBe(200);
	serverHashes.delete(path);
}

async function listing(): Promise<Change[]> {
	const res = await fetch(`${syncd.url}/v1/changes?since=0&limit=1000`, { headers: auth() });
	return ((await res.json()) as { changes: Change[] }).changes;
}

// A device: an in-memory vault, and its data.json behind the real StateStore.
function device(local = new MemoryVault()) {
	const raw = { saved: undefined as unknown };
	const store = new StateStore(new DataFile({ loadData: () => Promise.resolve(raw.saved), saveData: (d) => Promise.resolve(void (raw.saved = structuredClone(d))) }), () => undefined);
	const notices: string[] = [];
	const dev = {
		local,
		store,
		notices,
		// What a restart would load: only what was saved counts (PI2).
		saved: () => parseState((raw.saved as { sync?: unknown } | undefined)?.sync),
		pass: (transport: Transport = fetchTransport(origin, syncd.url), limit?: number) =>
			pull({
				api: new ApiClient(transport, { serverUrl: origin, deviceName: 'phone', token: syncd.token }),
				vault: new NfcVault(local),
				store,
				notify: (m) => notices.push(m),
				limit,
			}),
	};
	return dev;
}

const text = (b: ArrayBuffer | undefined) => (b ? new TextDecoder().decode(b) : undefined);
const contents = (v: MemoryVault) => Object.fromEntries([...v.files].map(([p, f]) => [p, new Uint8Array(f.data)]));
const binary: Uint8Array<ArrayBuffer> = new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a, 0x0d]);

// A server with live files (binary, nested), an updated file and tombstones. Returns the live
// files as the device should end up with them.
async function seed(): Promise<Record<string, Uint8Array>> {
	const enc = (s: string) => new TextEncoder().encode(s);
	await put('note.md', '# Note\n');
	await put('img/photo.bin', binary);
	await put('a/b/c/deep.md', 'deep');
	await put('updated.md', 'v1');
	await put('updated.md', 'v2, the live one');
	const gone = await put('gone.md', 'deleted elsewhere');
	await del('gone.md', gone.hash);
	const gone2 = await put('old/folder.md', 'x');
	await del('old/folder.md', gone2.hash);
	await put('empty.md', '');
	return {
		'note.md': enc('# Note\n'),
		'img/photo.bin': binary,
		'a/b/c/deep.md': enc('deep'),
		'updated.md': enc('v2, the live one'),
		'empty.md': new Uint8Array(0),
	};
}

async function expectSynced(dev: ReturnType<typeof device>, live: Record<string, Uint8Array>) {
	expect(contents(dev.local)).toEqual(live);
	const saved = dev.saved();
	const changes = await listing();
	expect(saved?.cursor).toBe(Math.max(...changes.map((c) => c.seq)));
	for (const [p, data] of Object.entries(live)) expect(saved?.files.get(p)?.hash, p).toBe(await sha256Hex(data.slice().buffer));
	expect(saved?.files.size).toBe(Object.keys(live).length);
}

// PAT2: an empty device pulls exactly the live files, byte for byte (binary included, nested
// folders created), and none of the tombstoned ones, so a new device starts as a true copy.
test('PAT2: one pass onto an empty device gives exactly the live files', async () => {
	const live = await seed();
	const dev = device();
	await dev.pass();
	await expectSynced(dev, live);
	expect(dev.notices).toEqual([]);
	expect(dev.saved()?.epoch).toMatch(/^[0-9a-f]{32}$/);
});

test('pages through /v1/changes while more is true', async () => {
	const live = await seed();
	const dev = device();
	const pages: boolean[] = [];
	const real = fetchTransport(origin, syncd.url);
	await dev.pass(async (req) => {
		const res = await real(req);
		if (req.url.includes('/v1/changes')) pages.push((JSON.parse(text(res.body) ?? '') as { more: boolean }).more);
		return res;
	}, 2);
	expect(pages.length).toBeGreaterThanOrEqual(4);
	expect(pages.slice(0, -1).every(Boolean)).toBe(true);
	expect(pages[pages.length - 1]).toBe(false);
	await expectSynced(dev, live);
});

// Fails the nth blob download, as a dropped connection would.
function dropBlob(n: number): Transport {
	const real = fetchTransport(origin, syncd.url);
	let blobs = 0;
	return (req) => (req.url.includes('/v1/blobs/') && ++blobs === n ? Promise.reject(new Error('connection reset')) : real(req));
}

// The first change in the listing the device doesn't reflect yet.
async function firstUnapplied(dev: ReturnType<typeof device>): Promise<Change> {
	for (const c of await listing()) {
		const f = dev.local.files.get(c.path);
		const applied = c.hash === null ? !f : !!f && (await sha256Hex(f.data)) === c.hash;
		if (!applied) return c;
	}
	throw new Error('everything was applied');
}

// PAT3 and PI2: a pass killed partway through a page (a dropped download, or a failed write)
// saves a cursor at or before the first change it didn't apply, so a restart can't skip it; and
// the next pass completes the sync. The bases saved for files that did land are kept.
test.each([
	['a dropped transport', 'transport'],
	['a failing write', 'write'],
] as const)('PAT3, PI2: a pass that fails partway through a page, via %s', async (_, how) => {
	const live = await seed();
	const local = new MemoryVault();
	let writes = 0;
	const write = local.write.bind(local);
	if (how === 'write') {
		local.write = (p, d) => (++writes === 3 ? Promise.reject(new Error('disk full')) : write(p, d));
	}
	const dev = device(local);
	const first = how === 'transport' ? dev.pass(dropBlob(3)) : dev.pass();
	if (how === 'write') await expect(first).rejects.toThrow('disk full');
	else {
		await first;
		expect(dev.notices.join()).toContain('unreachable');
	}

	const pending = await firstUnapplied(dev);
	expect(dev.saved()?.cursor).toBeLessThan(pending.seq);
	expect(dev.saved()?.files.has(pending.path)).toBe(false); // no base before the write (PI5)
	expect(local.files.size).toBe(2);

	await dev.pass();
	await expectSynced(dev, live);
});

// A blob gone after the listing means the file changed again: end the pass without saving the
// cursor, and the next pass, which lists the newer change, completes.
test('a blob 404 ends the pass without saving the cursor', async () => {
	const live = await seed();
	const real = fetchTransport(origin, syncd.url);
	let blobs = 0;
	const gone: Transport = (req) =>
		req.url.includes('/v1/blobs/') && ++blobs === 2
			? Promise.resolve<HttpResponse>({ status: 404, body: bytes('{"error":"not_found","message":"no blob"}') })
			: real(req);
	const dev = device();
	await dev.pass(gone);
	expect(dev.saved()?.cursor).toBe(0);
	expect(dev.local.files.size).toBe(1);
	expect(dev.notices).toEqual([]);

	await dev.pass();
	await expectSynced(dev, live);
});

test('a blob whose bytes do not match its hash is never written', async () => {
	await put('n.md', 'real');
	const real = fetchTransport(origin, syncd.url);
	const corrupt: Transport = async (req) =>
		req.url.includes('/v1/blobs/') ? { status: 200, body: bytes('tampered') } : real(req);
	const dev = device();
	await dev.pass(corrupt);
	expect(dev.local.files.size).toBe(0);
	expect(dev.saved()?.cursor).toBe(0);
	expect(dev.saved()?.files.size).toBe(0);
	expect(dev.notices.join()).toContain("doesn't match its hash");
});

test('a later pass updates unchanged files and trashes tombstoned ones', async () => {
	const a = await put('a.md', 'a1');
	await put('b.md', 'b1');
	const dev = device();
	await dev.pass();
	await put('b.md', 'b2');
	await del('a.md', a.hash);
	const t = await put('t.md', 't');
	await del('t.md', t.hash); // a tombstone the device never had: nothing to do
	await dev.pass();
	expect(contents(dev.local)).toEqual({ 'b.md': new TextEncoder().encode('b2') });
	expect(dev.local.trashed).toEqual(['a.md']);
	expect(dev.saved()?.files.has('a.md')).toBe(false);
	expect(dev.notices).toEqual([]);
});

// A restored server's cursor can't be trusted, whether the epoch says so or next < since does:
// stop with a notice and change nothing, so reconciliation (P4) starts from intact state.
test.each([
	['a different epoch', 'epoch'],
	['next < since', 'next'],
] as const)('%s stops the pass and changes nothing', async (_, how) => {
	await put('n.md', 'one');
	const dev = device();
	await dev.pass();
	await put('n.md', 'two');
	await put('m.md', 'new');
	const before = structuredClone(dev.saved());
	if (how === 'epoch') dev.store.state.epoch = '0'.repeat(32);

	const real = fetchTransport(origin, syncd.url);
	const rewound: Transport = async (req) => {
		const res = await real(req);
		if (how !== 'next' || !req.url.includes('/v1/changes')) return res;
		const body = JSON.parse(text(res.body) ?? '') as { next: number };
		return { status: res.status, body: bytes(JSON.stringify({ ...body, changes: [], more: false, next: 0 })) };
	};
	const files = contents(dev.local);
	await dev.pass(rewound);
	expect(contents(dev.local)).toEqual(files);
	expect(dev.saved()).toEqual(how === 'epoch' ? { ...before, epoch: '0'.repeat(32) } : before);
	expect(dev.notices).toHaveLength(1);
	expect(dev.notices[0]).toContain('restored');
});

const nfc = 'caf\u00e9.md';
const nfd = 'cafe\u0301.md';

// PI1 and PI2 until P3/P4: a remote change to a path the engine can't apply yet stops the pull
// before it, so the local file isn't overwritten and the cursor never moves past the change
// (which /v1/changes would never list again). Changes before it are applied and saved.
test.each([
	['changed', 'n.md'],
	['new', 'n.md'],
	['unicode_collision', nfc],
] as const)('a remote change to a %s local file stops the pull before it', async (how, path) => {
	const dev = device();
	if (how === 'changed') {
		await put(path, 'base');
		await dev.pass();
		await dev.local.write(path, bytes('local edit'));
	} else if (how === 'new') {
		await dev.local.write(path, bytes('local edit'));
	} else {
		await dev.local.write(nfc, bytes('local edit'));
		await dev.local.write(nfd, bytes('other edit'));
	}
	const x = await put('x.md', 'x');
	const row = await put(path, 'remote');
	await put('y.md', 'y');

	for (let i = 0; i < 2; i++) {
		await dev.pass();
		expect(text(dev.local.files.get(path)?.data)).toBe('local edit');
		expect(dev.saved()?.cursor).toBe(x.seq);
		expect(dev.saved()?.cursor).toBeLessThan(row.seq);
		expect(text(dev.local.files.get('x.md')?.data)).toBe('x');
		expect(dev.local.files.has('y.md')).toBe(false);
	}
	if (how === 'unicode_collision') expect(text(dev.local.files.get(nfd)?.data)).toBe('other edit');
	expect(dev.notices.filter((n) => n.includes('waiting'))).toHaveLength(2); // one per pass
});
