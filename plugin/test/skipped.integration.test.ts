import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Change, HttpRequest, HttpResponse, Transport } from '../src/api';
import { deviceOn, origin } from './device';
import { MemoryVault, bytes } from './memory-vault';
import { fetchTransport, startSyncd, type Syncd } from './syncd';

const MAX = 100;
const big = 'x'.repeat(MAX + 1);

let syncd: Syncd;
let real: Transport;

beforeEach(async () => {
	vi.stubGlobal('window', globalThis); // state.ts uses window's timers
	syncd = await startSyncd({ SYNC_MAX_BYTES: String(MAX) });
	real = fetchTransport(origin, syncd.url);
}, 120_000);

afterEach(async () => {
	vi.unstubAllGlobals();
	await syncd?.stop();
});

type Device = ReturnType<typeof deviceOn>;
type Files = Record<string, string>;
const localFiles = (d: Device): Files => Object.fromEntries([...d.local.files].map(([p, f]) => [p, new TextDecoder().decode(f.data)]));
const write = (d: Device, path: string, s: string) => d.local.write(path, bytes(s));
const reply = (status: number, body: unknown): HttpResponse => ({ status, body: bytes(JSON.stringify(body)) });
const skipped = (d: Device) => Object.fromEntries([...(d.saved()?.skipped ?? [])].map(([p, s]) => [p, s.reason]));

// The live files on the server, read without the plugin's code.
async function serverFiles(): Promise<Files> {
	const headers = { Authorization: `Bearer ${syncd.token}` };
	const page = (await (await fetch(`${syncd.url}/v1/changes?since=0&limit=1000`, { headers })).json()) as { changes: Change[] };
	const out: Files = {};
	for (const c of page.changes) {
		if (c.hash !== null) out[c.path] = await (await fetch(`${syncd.url}/v1/blobs/${c.hash}`, { headers })).text();
	}
	return out;
}

// Runs one pass as the plugin does, and returns its uploads and notices.
async function sync(d: Device, manual = false): Promise<{ sent: string[]; notices: string[] }> {
	const sent: string[] = [];
	d.transport = (req) => (req.method === 'PUT' && sent.push(decodeURIComponent(new URL(req.url).pathname.replace('/v1/files/', ''))), real(req));
	d.notices.length = 0;
	await d.passes.run(manual);
	return { sent, notices: [...d.notices] };
}

const quiet = { sent: [], notices: [] };

async function deviceWith(files: Files, local = new MemoryVault(), name = 'phone'): Promise<Device> {
	const d = deviceOn(syncd, local, name);
	for (const [p, s] of Object.entries(files)) await write(d, p, s);
	await sync(d);
	return d;
}

test('PAT9: a file over SYNC_MAX_BYTES is skipped with a notice, and every other file still syncs', async () => {
	const d = deviceOn(syncd);
	await write(d, 'a.md', 'a');
	await write(d, 'big.bin', big);
	await write(d, 'z.md', 'z');
	const { notices } = await sync(d);
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain('big.bin');
	expect(await serverFiles()).toEqual({ 'a.md': 'a', 'z.md': 'z' });
	expect(skipped(d)).toEqual({ 'big.bin': 'too_large' });
	expect(d.passes.lastSuccess).not.toBeNull();
});

// The server answers before it has read such a body, and closes the connection.
test('PAT9: a file far over the limit does not stop the others either', async () => {
	const d = await deviceWith({ 'a.bin': 'x'.repeat(20_000_000), 'z.md': 'z' });
	expect(skipped(d)).toEqual({ 'a.bin': 'too_large' });
	expect(await serverFiles()).toEqual({ 'z.md': 'z' });
});

describe('a skipped file', () => {
	test('PAT9: is left alone by automatic passes, without being read, also after a restart', async () => {
		const d = await deviceWith({ 'n.md': 'v1', 'big.bin': big });
		await write(d, 'n.md', big); // one with a base too
		await sync(d);
		for (const restart of [false, true]) {
			if (restart) await d.restart();
			d.local.reads = 0;
			expect(await sync(d)).toEqual(quiet);
			expect(d.local.reads).toBe(0);
		}
		expect(skipped(d)).toEqual({ 'big.bin': 'too_large', 'n.md': 'too_large' });
	});

	test.each([false, true])('PAT9: is sent again once it changes (while closed: %s)', async (closed) => {
		const d = await deviceWith({ 'keep.md': 'k', 'big.bin': big });
		await write(d, 'big.bin', `${big}, edited`);
		if (closed) await d.restart();
		expect(await sync(d)).toEqual({ sent: ['big.bin'], notices: [] }); // the same problem: no second notice
		expect(await sync(d)).toEqual(quiet);

		await write(d, 'big.bin', 'small');
		if (closed) await d.restart();
		expect(await sync(d)).toEqual({ sent: ['big.bin'], notices: [] });
		expect(await serverFiles()).toEqual({ 'keep.md': 'k', 'big.bin': 'small' });
		expect(skipped(d)).toEqual({});
	});

	test('PAT9: is sent again by "Sync now", with a notice for each one still refused', async () => {
		await deviceWith({ 'Note.md': 'n', 'f.md/g.md': 'g' }, undefined, 'desktop');
		const d = deviceOn(syncd);
		for (const [p, s] of Object.entries({ 'note.md': 'mine', 'big.bin': big, 'F.md': 'f' })) await write(d, p, s);
		await d.passes.run();
		expect(skipped(d)).toEqual({ 'note.md': 'case_collision', 'big.bin': 'too_large', 'F.md': 'path_conflict' });
		const { sent, notices } = await sync(d, true);
		expect(sent.sort()).toEqual(['F.md', 'big.bin', 'note.md']);
		expect(notices).toHaveLength(3);
		for (const p of sent) expect(notices.filter((n) => n.includes(` ${p} `)), p).toHaveLength(1);
		expect(await sync(d)).toEqual(quiet);
	});

	test('PAT9: saved by 0.5.0 without its stat is sent again', async () => {
		const d = await deviceWith({ 'big.bin': big });
		d.store.state.skipped.set('big.bin', { reason: 'too_large' });
		expect((await sync(d)).sent).toEqual(['big.bin']);
		expect(await sync(d)).toEqual(quiet);
	});

	test('PAT9: leaves the list when it is gone, or back to what the server has', async () => {
		const d = await deviceWith({ 'n.md': 'v1', 'big.bin': big });
		await write(d, 'n.md', big);
		await sync(d);
		expect(Object.keys(skipped(d))).toHaveLength(2);
		await d.local.moveToTrash('big.bin');
		await write(d, 'n.md', 'v1');
		expect(await sync(d)).toEqual(quiet);
		expect(skipped(d)).toEqual({});
	});

	// The copy is too large as well, so it's skipped under its own name; nothing is lost.
	test('PI1, PAT9: that also changed on another device is kept as a copy', async () => {
		const d = await deviceWith({ 'n.md': 'v1' });
		const other = await deviceWith({}, undefined, 'desktop');
		await write(d, 'n.md', big);
		await sync(d);
		await write(other, 'n.md', 'theirs');
		await sync(other);
		const { sent, notices } = await sync(d);
		const [copy = ''] = sent;
		expect(copy).toMatch(/^n \(conflict phone .*\)\.md$/);
		expect(notices).toHaveLength(2); // the copy, and that it wasn't synced
		expect(localFiles(d)).toEqual({ 'n.md': 'theirs', [copy]: big });
		expect(skipped(d)).toEqual({ [copy]: 'too_large' });
		expect(await sync(d)).toEqual(quiet);
	});

	test('PI1, PAT9: that was deleted on another device stays here', async () => {
		const d = await deviceWith({ 'n.md': 'v1', 'keep.md': 'k' });
		const other = await deviceWith({}, undefined, 'desktop');
		await write(d, 'n.md', big);
		await sync(d);
		await other.local.moveToTrash('n.md');
		await sync(other);
		expect(await sync(d)).toEqual(quiet);
		expect(localFiles(d)).toEqual({ 'n.md': big, 'keep.md': 'k' });
		expect(skipped(d)).toEqual({ 'n.md': 'too_large' });
	});

	// The clash goes away without the skipped file changing, so nothing else would send it.
	test.each([false, true])('PAT9, PAT13: goes up once the file it clashes with is deleted here (interrupted: %s)', async (interrupted) => {
		const d = await deviceWith({ 'Note.md': 'v1' });
		await d.local.moveToTrash('Note.md');
		await write(d, 'note.md', 'mine');
		expect((await sync(d)).notices).toHaveLength(1);
		expect(skipped(d)).toEqual({ 'note.md': 'case_collision' });
		expect(await sync(d)).toEqual(quiet); // the delete is held, so the clash stands

		await d.asked[0]?.answer('delete');
		if (interrupted) {
			await d.pass((req) => (req.method === 'PUT' ? Promise.reject(new Error('offline')) : real(req)));
			expect(await serverFiles()).toEqual({});
			await d.restart();
		}
		await sync(d);
		expect(await serverFiles()).toEqual({ 'note.md': 'mine' });
		expect(skipped(d)).toEqual({});
	});
});

// Every reason a pass can't finish goes through the same rule. Passes come every minute, so one
// reported as news instead would be shown every minute.
describe('a problem is noticed once, and again by "Sync now"', () => {
	const offline = () => Promise.reject(new Error(`offline ${Math.random()}`)); // the detail may vary
	const error = (status: number) => () => Promise.resolve(reply(status, { error: 'e', message: 'm' }));
	const only = (method: HttpRequest['method'], fail: Transport): Transport => (req) => (req.method === method ? fail(req) : real(req));

	const cases: [string, (d: Device) => Transport | Promise<Transport>][] = [
		['offline', () => offline],
		['offline during the push', () => only('PUT', offline)],
		['a 401', () => error(401)],
		['a 500', () => error(500)],
		['a 500 during the push', () => only('PUT', error(500))],
		['a file refused for another reason', () => only('PUT', error(400))],
		['a failed download', async () => (await theirs('theirs.md'), (req) => (req.url.includes('/v1/blobs/') ? offline() : real(req)))],
		['another epoch', (d) => (d.agree = false, async (req) => {
			const res = await real(req);
			if (!req.url.includes('/v1/changes')) return res;
			return reply(200, { ...(JSON.parse(new TextDecoder().decode(res.body)) as object), epoch: 'f'.repeat(32) });
		})],
		['a clash', async () => (await theirs('MINE.md/x.md'), real)],
		['a blocked change', async (d) => {
			await theirs('caf\u00e9.md');
			for (const name of ['caf\u00e9.md', 'cafe\u0301.md']) await write(d, name, name);
			d.store.state.skipped.set('caf\u00e9.md', { reason: 'unicode_collision' }); // its own notice is out already
			return real;
		}],
		['a thrown error', (d) => {
			d.local.list = () => Promise.reject(new Error('disk'));
			return real;
		}],
	];

	async function theirs(path: string) {
		const other = deviceOn(syncd, undefined, 'desktop');
		await write(other, path, 'theirs');
		await other.pass();
	}

	test.each(cases)('%s', async (_, setUp) => {
		const d = await deviceWith({ 'keep.md': 'k' }, new MemoryVault(true));
		await d.local.write('mine.md', bytes('mine')); // something to push, and in the way of a clash
		d.transport = await setUp(d);
		const lastSuccess = d.passes.lastSuccess;
		const heard = async (manual = false) => {
			d.notices.length = 0;
			await d.passes.run(manual);
			return d.notices.length;
		};
		expect([await heard(), await heard(), await heard(true), await heard()]).toEqual([1, 0, 1, 0]);
		expect(d.passes.problems.size).toBe(1);
		expect(d.passes.lastSuccess).toBe(lastSuccess);
	});
});
