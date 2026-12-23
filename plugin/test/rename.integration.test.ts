import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Change, HttpRequest, Transport } from '../src/api';
import { sha256Hex } from '../src/sync/hash';
import { deviceOn, origin } from './device';
import { MemoryVault, bytes } from './memory-vault';
import { fetchTransport, startSyncd, type Syncd } from './syncd';

let syncd: Syncd;
let real: Transport;

beforeEach(async () => {
	vi.stubGlobal('window', globalThis); // state.ts uses window's timers
	syncd = await startSyncd();
	real = fetchTransport(origin, syncd.url);
}, 120_000);

afterEach(async () => {
	vi.unstubAllGlobals();
	await syncd?.stop();
});

type Device = ReturnType<typeof deviceOn>;
type Files = Record<string, string>;
const text = (b: ArrayBuffer) => new TextDecoder().decode(b);
const localFiles = (d: Device): Files => Object.fromEntries([...d.local.files].map(([p, f]) => [p, text(f.data)]));
const write = (d: Device, path: string, s: string) => d.local.write(path, bytes(s));
const numbered = (n: number, folder: string): Files => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${folder}/n${i}.md`, `note ${i}`]));
const refused = (status: number, error: string) => Promise.resolve({ status, body: bytes(JSON.stringify({ error, message: 'x' })) });
const offline = () => Promise.reject(new Error('offline'));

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

// A device that made `files` and synced them, and a second one that pulled them.
async function pair(files: Files, ignoresCase = false): Promise<{ a: Device; b: Device }> {
	const a = deviceOn(syncd, new MemoryVault(ignoresCase), 'desktop');
	for (const [p, s] of Object.entries(files)) await write(a, p, s);
	await a.pass();
	const b = deviceOn(syncd, new MemoryVault(ignoresCase));
	await b.pass();
	expect(localFiles(b)).toEqual(files);
	return { a, b };
}

const sent = (r: HttpRequest) => `${r.method} ${decodeURIComponent(new URL(r.url).pathname.replace('/v1/files/', ''))}`;

// Records each write in order.
function recorder(next: Transport = real): { writes: string[]; transport: Transport } {
	const writes: string[] = [];
	return { writes, transport: (req) => (req.method === 'GET' || writes.push(sent(req)), next(req)) };
}

// Runs `before` once, just before the first request it matches is sent.
function hook(matches: (req: HttpRequest) => boolean, before: () => Promise<unknown>): Transport {
	let done = false;
	return async (req) => {
		if (!done && matches(req)) {
			done = true;
			await before();
		}
		return real(req);
	};
}

// The devices and the server hold exactly `files`, every base matches, and nothing is left to send.
async function expectSynced(files: Files, ...devices: Device[]) {
	for (const d of [...devices, ...devices]) await d.pass();
	expect(await serverFiles()).toEqual(files);
	const { writes, transport } = recorder();
	for (const d of devices) {
		await d.pass(transport);
		expect(localFiles(d)).toEqual(files);
		const bases = d.saved()?.files;
		expect([...(bases?.keys() ?? [])].sort()).toEqual(Object.keys(files).sort());
		for (const [p, s] of Object.entries(files)) {
			expect(bases?.get(p)?.hash, p).toBe(await sha256Hex(bytes(s)));
			expect(bases?.get(p)?.movedTo, p).toBeUndefined();
		}
	}
	expect(writes).toEqual([]);
}

// Turns the folder f.md, holding one file, into a file of that name.
function folderToFile(v: MemoryVault) {
	v.rename('f.md/sub/g.md', 'tmp');
	v.folders.clear();
	v.rename('tmp', 'f.md');
}

// PAT8: the order is what makes each one possible: the server refuses a new path that clashes with
// a live one, and any other rename must have its content stored before the old path goes.
describe.each([['minds case', false], ['ignores case', true]] as const)('on a filesystem that %s', (_, ignoresCase) => {
	test.each<[string, Files, (v: MemoryVault) => void, Files, string[]]>([
		['a rename', { 'n.md': 'x' }, (v) => v.rename('n.md', 'm.md'), { 'm.md': 'x' }, ['PUT m.md', 'DELETE n.md']],
		['a case-only rename', { 'Note.md': 'x' }, (v) => v.rename('Note.md', 'note.md'), { 'note.md': 'x' }, ['DELETE Note.md', 'PUT note.md']],
		['a file-to-folder change', { 'f.md': 'x' }, (v) => v.rename('f.md', 'f.md/g.md'), { 'f.md/g.md': 'x' }, ['DELETE f.md', 'PUT f.md/g.md']],
		['a folder-to-file change', { 'f.md/sub/g.md': 'x' }, folderToFile, { 'f.md': 'x' }, ['DELETE f.md/sub/g.md', 'PUT f.md']],
		['a file-to-folder change with another case', { 'F.md': 'x' }, (v) => v.rename('F.md', 'f.md/g.md'), { 'f.md/g.md': 'x' }, ['DELETE F.md', 'PUT f.md/g.md']],
		['a folder rename', { 'a/1.md': '1', 'a/s/2.md': '2' }, (v) => v.rename('a', 'b'), { 'b/1.md': '1', 'b/s/2.md': '2' }, ['PUT b/1.md', 'PUT b/s/2.md', 'DELETE a/1.md', 'DELETE a/s/2.md']],
		['a case-only folder rename', { 'A/1.md': '1', 'A/s/2.md': '2' }, (v) => v.rename('A', 'a'), { 'a/1.md': '1', 'a/s/2.md': '2' }, ['DELETE A/1.md', 'DELETE A/s/2.md', 'PUT a/1.md', 'PUT a/s/2.md']],
	])('PAT8: %s arrives on another device', async (_name, before, rename, after, order) => {
		const { a, b } = await pair({ ...before, 'keep.md': 'k' }, ignoresCase);
		rename(a.local);
		const { writes, transport } = recorder();
		await a.pass(transport);
		expect(writes).toEqual(order);
		await b.pass();
		expect(localFiles(b)).toEqual({ ...after, 'keep.md': 'k' });
		await expectSynced({ ...after, 'keep.md': 'k' }, a, b);
		expect([...a.notices, ...b.notices, ...a.asked, ...b.asked]).toEqual([]);
	});

	test.each([['a rename', 'n.md', 'm.md', 'DELETE'], ['a case-only rename', 'n.md', 'N.md', 'PUT']] as const)('PAT8: %s whose second step failed is finished by the next pass', async (_name, from, to, second) => {
		const { a, b } = await pair({ [from]: 'x', 'keep.md': 'k' }, ignoresCase);
		a.local.rename(from, to);
		await a.pass((req) => (req.method === second ? offline() : real(req)));
		await b.pass(); // sees only the first step
		expect(localFiles(a)).toEqual({ [to]: 'x', 'keep.md': 'k' });
		await a.restart();
		await expectSynced({ [to]: 'x', 'keep.md': 'k' }, a, b);
	});

	// The old path comes back beside the new one if the filesystem can hold both.
	test('PI1: a case-only rename while another device edits the note loses neither version', async () => {
		const { a, b } = await pair({ 'Note.md': 'v1', 'keep.md': 'k' }, ignoresCase);
		a.local.rename('Note.md', 'note.md');
		await write(b, 'Note.md', 'v2');
		await a.pass(hook((r) => r.method === 'DELETE', () => b.pass())); // the DELETE gets a 412
		expect(await serverFiles()).toEqual({ 'Note.md': 'v2', 'keep.md': 'k' });
		expect(localFiles(a)).toEqual({ 'note.md': 'v1', 'keep.md': 'k', ...(ignoresCase ? {} : { 'Note.md': 'v2' }) });
		if (ignoresCase) {
			expect(a.notices[0]).toMatch(/Note\.md is waiting.* note\.md/);
			a.notices.length = 0;
			await a.pass(); // now the pull meets it
			expect(a.notices).toHaveLength(1);
			expect(a.notices[0]).toMatch(/Note\.md is waiting.* note\.md/);
			expect(localFiles(a)).toEqual({ 'note.md': 'v1', 'keep.md': 'k' });
		}
		a.local.rename('note.md', 'mine.md'); // what the notice asks for
		await expectSynced({ 'Note.md': 'v2', 'mine.md': 'v1', 'keep.md': 'k' }, a, b);
	});
});

// PAT8: each new path needs the other's old one gone first, so waiting for either upload would never end.
test('PAT8: two notes that swap names in another case', async () => {
	const { a, b } = await pair({ 'a.md': '1', 'b.md': '2', 'keep.md': 'k' }, true);
	a.local.rename('a.md', 'tmp');
	a.local.rename('b.md', 'A.md');
	a.local.rename('tmp', 'B.md');
	await a.pass();
	await expectSynced({ 'A.md': '2', 'B.md': '1', 'keep.md': 'k' }, a, b);
	expect([...a.notices, ...b.notices]).toEqual([]);
});

describe('a rename while another device edits the note', () => {
	test.each(['before the rename syncs', 'between its pull and its DELETE', 'after the rename synced'])('PI1: the edit is kept when it syncs %s', async (when) => {
		const { a, b } = await pair({ 'n.md': 'v1', 'keep.md': 'k' });
		a.local.rename('n.md', 'm.md');
		await write(b, 'n.md', 'v2');
		if (when === 'before the rename syncs') await b.pass();
		await a.pass(when === 'between its pull and its DELETE' ? hook((r) => r.method === 'DELETE', () => b.pass()) : real);
		await expectSynced({ 'n.md': 'v2', 'm.md': 'v1', 'keep.md': 'k' }, b, a); // the duplicate is allowed
		expect([...a.notices, ...b.notices]).toEqual([]);
	});
});

// The old path is the server's only copy until the new one lands.
test('PAT8: a refused upload keeps the old path on the server until it is accepted', async () => {
	const { a, b } = await pair({ 'n.md': 'x', 'keep.md': 'k' });
	a.local.rename('n.md', 'm.md');
	for (const expected of [['PUT m.md'], []]) { // skipped from then on (PAT9)
		const { writes, transport } = recorder((req) => (req.method === 'PUT' ? refused(413, 'too_large') : real(req)));
		await a.pass(transport);
		expect(writes).toEqual(expected);
	}
	expect(await serverFiles()).toEqual({ 'n.md': 'x', 'keep.md': 'k' });
	await a.pass(real, undefined, { manual: true });
	await expectSynced({ 'm.md': 'x', 'keep.md': 'k' }, a, b);
});

// The clash is with another file's new path, so nothing stops this move from landing first.
test('PAT8: a clash with an unrelated new file does not delete the only copy of a refused move', async () => {
	const { a, b } = await pair({ 'f.md': 'x', 'keep.md': 'k' });
	a.local.rename('f.md', 'g.md');
	await write(a, 'f.md/new.md', 'new');
	const { writes, transport } = recorder((req) => (sent(req) === 'PUT g.md' ? refused(413, 'too_large') : real(req)));
	await a.pass(transport);
	expect(writes).toEqual(['PUT g.md', 'PUT f.md/new.md']);
	expect(await serverFiles()).toEqual({ 'f.md': 'x', 'keep.md': 'k' });
	await a.pass(real, undefined, { manual: true });
	await expectSynced({ 'g.md': 'x', 'f.md/new.md': 'new', 'keep.md': 'k' }, a, b);
});

describe('moves and the mass-delete question', () => {
	test.each([['some', { 'keep.md': 'k' }], ['all', {}]] as const)('PAT15: moving 25 files, %s of the vault, asks nothing', async (_, rest) => {
		const { a, b } = await pair({ ...numbered(25, 'old'), ...rest });
		a.local.rename('old', 'new');
		await a.pass();
		expect(await serverFiles()).toEqual({ ...numbered(25, 'new'), ...rest });
		await expectSynced({ ...numbered(25, 'new'), ...rest }, a, b);
		expect([...a.asked, ...a.notices, ...b.notices]).toEqual([]);
	});

	// Once uploaded, the new paths no longer look new: only the saved state says these are moves.
	test.each([
		['no upload', 'PUT', 1, false], ['some uploads', 'PUT', 11, false], ['the uploads', 'DELETE', 1, false], ['some deletes', 'DELETE', 3, false],
		['some uploads', 'PUT', 11, true], ['the uploads', 'DELETE', 1, true], ['some deletes', 'DELETE', 3, true],
	] as const)('PAT15: a move of 25 files interrupted after %s (%s %i, restart: %s) goes on without asking', async (_, method, nth, restart) => {
		const { a, b } = await pair({ ...numbered(25, 'old'), 'keep.md': 'k' });
		a.local.rename('old', 'new');
		let n = 0;
		await a.pass((req) => (req.method === method && ++n >= nth ? offline() : real(req)));
		expect(a.notices).toHaveLength(1);
		if (restart) await a.restart();
		await a.pass();
		expect(a.asked).toEqual([]);
		await expectSynced({ ...numbered(25, 'new'), 'keep.md': 'k' }, a, b);
	});

	// PI6: with the new files gone too, nothing explains the missing old ones any more.
	test('PAT15, PI6: losing the new files of an interrupted move asks about both paths', async () => {
		const { a } = await pair({ ...numbered(15, 'old'), ...numbered(20, 'keep') });
		a.local.rename('old', 'new');
		await a.pass((req) => (req.method === 'DELETE' ? offline() : real(req)));
		for (const p of Object.keys(numbered(15, 'new'))) await a.local.moveToTrash(p);
		const before = await serverFiles();
		await a.pass();
		expect(a.asked.map((q) => q.paths.length)).toEqual([30]);
		expect(await serverFiles()).toEqual(before);
	});

	test('PI6: an old path is not deleted if its new file vanishes during the push', async () => {
		const { a } = await pair({ 'n.md': 'x', 'keep.md': 'k' });
		a.local.rename('n.md', 'm.md');
		const { writes, transport } = recorder(async (req) => {
			const res = await real(req);
			if (req.method === 'PUT') a.local.files.delete('m.md');
			return res;
		});
		await a.pass(transport);
		expect(writes).toEqual(['PUT m.md']);
	});

	test('PAT13, PAT15: 25 real deletes are still asked about beside 25 moves, which go through', async () => {
		const { a, b } = await pair({ ...numbered(25, 'old'), ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`gone/${i}.md`, `gone ${i}`])), 'keep.md': 'k' });
		const gone = [...a.local.files.keys()].filter((p) => p.startsWith('gone/'));
		a.local.rename('old', 'new');
		for (const p of gone) await a.local.moveToTrash(p);
		await a.pass();
		expect(a.asked.map((q) => q.paths)).toEqual([gone]);
		expect(Object.keys(await serverFiles()).sort()).toEqual([...gone, ...Object.keys(numbered(25, 'new')), 'keep.md'].sort());
		await a.asked[0]?.answer('delete');
		await expectSynced({ ...numbered(25, 'new'), 'keep.md': 'k' }, a, b);
	});

	// PI6: all of them have the same content, so without one-for-one one new note explains them all.
	test('PI6: one new empty note accounts for one of many deleted ones', async () => {
		const empty = Array.from({ length: 22 }, (_, i) => `e${i}.md`);
		const { a } = await pair({ ...Object.fromEntries(empty.map((p) => [p, ''])), 'keep.md': 'k' });
		for (const p of empty) await a.local.moveToTrash(p);
		await write(a, 'Untitled.md', '');
		await a.pass();
		expect(a.asked.map((q) => q.paths.length)).toEqual([21]);
		expect(Object.keys(await serverFiles())).toHaveLength(23); // 22 left of the old, less the one moved, and the new one
	});

	test('PI6: deleting every file that was not moved asks', async () => {
		const { a } = await pair({ 'n.md': 'x', 'gone.md': 'g' });
		a.local.rename('n.md', 'm.md');
		await a.local.moveToTrash('gone.md');
		await a.pass();
		expect(a.asked.map((q) => q.paths)).toEqual([['gone.md']]);
		expect(await serverFiles()).toEqual({ 'm.md': 'x', 'gone.md': 'g' });
	});

	// PI6: a held delete is only sent once confirmed, even where a new path needs its name.
	test('PI6: a held delete is not sent early for a clashing new path', async () => {
		const { a, b } = await pair({ 'Note.md': 'v1' });
		a.local.rename('Note.md', 'note.md');
		await write(a, 'note.md', 'edited'); // so it's a delete, of every synced file
		const { writes, transport } = recorder();
		await a.pass(transport);
		expect(writes).toEqual(['PUT note.md']); // refused with a 409
		expect(await serverFiles()).toEqual({ 'Note.md': 'v1' });
		await a.asked[0]?.answer('delete');
		await expectSynced({ 'note.md': 'edited' }, a, b);
	});
});

// PI1 and PI2: b edited the old name offline, so its file stays and has the incoming one's place.
test.each<[string, boolean, string, string]>([
	['another case', true, 'Note.md', 'note.md'],
	['a file with the name of its folder', false, 'f.md', 'f.md/g.md'],
	['a folder with its name', false, 'f.md/g.md', 'f.md'],
	['a folder in another case', true, 'A/n.md', 'a/n.md'],
])('PI1: an incoming file blocked by %s waits, with a notice naming both', async (_, ignoresCase, from, to) => {
	const { a, b } = await pair({ [from]: 'v1', 'keep.md': 'k' }, ignoresCase);
	await a.local.moveToTrash(from);
	a.local.folders.clear();
	await write(a, to, 'v1');
	await write(a, 'zlast.md', 'z');
	await a.pass();
	await write(b, from, 'edited');
	const cursors = new Set<number | undefined>();
	for (let i = 0; i < 2; i++) {
		b.notices.length = 0;
		await b.pass();
		expect(b.notices).toHaveLength(1);
		expect(b.notices[0]).toContain(`${to} is waiting`);
		expect(b.notices[0]).toContain(`next to ${from}.`);
		expect(localFiles(b)).toMatchObject({ [from]: 'edited', 'keep.md': 'k' });
		expect(localFiles(b)).not.toHaveProperty([to]);
		cursors.add(b.saved()?.cursor);
	}
	expect(cursors.size).toBe(1);
	expect(b.local.trashed).toEqual([]);
	b.local.rename(from, 'mine.md'); // what the notice asks for; the emptied folder may stay
	await expectSynced({ [to]: 'v1', 'mine.md': 'edited', 'keep.md': 'k', 'zlast.md': 'z' }, b, a);
});

test('PI1, PAT13: restoring a held file never replaces one whose name differs in case', async () => {
	const { a } = await pair({ 'Note.md': 'v1', 'b.md': 'b' }, true);
	await a.local.moveToTrash('Note.md');
	await a.local.moveToTrash('b.md');
	await a.pass();
	await write(a, 'note.md', 'mine');
	await a.asked[0]?.answer('restore');
	await a.pass();
	expect(localFiles(a)).toEqual({ 'note.md': 'mine', 'b.md': 'b' });
	expect(a.notices.join('\n')).toMatch(/Note\.md is waiting.* note\.md/);
	a.local.rename('note.md', 'mine.md');
	await expectSynced({ 'Note.md': 'v1', 'b.md': 'b', 'mine.md': 'mine' }, a);
});
