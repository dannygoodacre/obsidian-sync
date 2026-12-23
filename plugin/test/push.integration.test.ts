import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Change, HttpRequest, HttpResponse, Transport } from '../src/api';
import { sha256Hex } from '../src/sync/hash';
import { deviceOn, origin } from './device';
import { bytes } from './memory-vault';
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
const text = (b: ArrayBuffer) => new TextDecoder().decode(b);
const localFiles = (d: Device) => Object.fromEntries([...d.local.files].map(([p, f]) => [p, text(f.data)]));
const reply = (status: number, body: unknown): HttpResponse => ({ status, body: bytes(JSON.stringify(body)) });

// The live files on the server, read without the plugin's code.
async function serverFiles(): Promise<Record<string, string>> {
	const headers = { Authorization: `Bearer ${syncd.token}` };
	const page = (await (await fetch(`${syncd.url}/v1/changes?since=0&limit=1000`, { headers })).json()) as { changes: Change[] };
	const out: Record<string, string> = {};
	for (const c of page.changes) {
		if (c.hash !== null) out[c.path] = await (await fetch(`${syncd.url}/v1/blobs/${c.hash}`, { headers })).text();
	}
	return out;
}

async function deviceWith(files: Record<string, string>): Promise<Device> {
	const dev = deviceOn(syncd);
	for (const [p, s] of Object.entries(files)) await dev.local.write(p, bytes(s));
	await dev.pass();
	expect(await serverFiles()).toEqual(files);
	return dev;
}

const numbered = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`n${i}.md`, `note ${i}`]));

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

async function expectBasesMatch(dev: Device) {
	const live = await serverFiles();
	const saved = dev.saved();
	expect([...(saved?.files.keys() ?? [])].sort()).toEqual(Object.keys(live).sort());
	for (const [p, s] of Object.entries(live)) expect(saved?.files.get(p)?.hash, p).toBe(await sha256Hex(bytes(s)));
}

// PAT4: every kind of local change reaches the server in one pass and the bases follow, so the
// next pass has nothing to send.
test('PAT4: a create, an edit and a delete all reach the server in one pass', async () => {
	const dev = await deviceWith({ 'edit.md': 'v1', 'gone.md': 'x', 'same.md': 's' });
	await dev.local.write('a/new.md', bytes('new'));
	await dev.local.write('empty.md', bytes(''));
	await dev.local.write('edit.md', bytes('v2'));
	await dev.local.moveToTrash('gone.md');
	await dev.pass();
	expect(await serverFiles()).toEqual({ 'edit.md': 'v2', 'same.md': 's', 'a/new.md': 'new', 'empty.md': '' });
	await expectBasesMatch(dev);
	expect(dev.notices).toEqual([]);

	const methods: string[] = [];
	await dev.pass((req) => (methods.push(req.method), real(req)));
	expect(methods).toEqual(['GET']);

	const other = deviceOn(syncd);
	await other.pass();
	expect(localFiles(other)).toEqual(localFiles(dev));
});

// PI2: the cursor passes this device's own writes, so its own delete never comes back as a remote
// change and blocks a file created again under the same name.
test('PI2: a file deleted, synced and created again syncs as a new file', async () => {
	const dev = await deviceWith({ 'keep.md': 'k', 'Untitled.md': 'old' });
	await dev.local.moveToTrash('Untitled.md');
	await dev.pass();
	await dev.local.write('Untitled.md', bytes('new'));
	await dev.pass();
	expect(dev.notices).toEqual([]);
	expect(await serverFiles()).toEqual({ 'keep.md': 'k', 'Untitled.md': 'new' });
});

// PI2: a write of another device's between the pull and the push must still be pulled later.
test('PI2: the cursor stays before a remote change made during the push', async () => {
	const other = await deviceWith({ 'keep.md': 'k' });
	const dev = deviceOn(syncd);
	await dev.pass();
	await dev.local.write('mine.md', bytes('m'));
	await other.local.write('theirs.md', bytes('t'));
	await dev.pass(hook((req) => req.method === 'PUT', () => other.pass()));
	await dev.pass();
	expect(localFiles(dev)).toEqual({ 'keep.md': 'k', 'mine.md': 'm', 'theirs.md': 't' });
});

// An unescaped # or ? would cut the path short and write some other file.
test('names with URL characters arrive under exactly that name', async () => {
	const names = ['a b/c d.md', 'c#.md', 'why?.md', '100%.md', '%2E%2E.md', 'a&b=c+d;e.md', 'café/✓ 日本.md'];
	const dev = await deviceWith(Object.fromEntries(names.map((n) => [n, n])));
	await dev.local.write('keep.md', bytes('k'));
	for (const n of names) await dev.local.moveToTrash(n);
	await dev.pass();
	expect(dev.notices).toEqual([]);
	expect(await serverFiles()).toEqual({ 'keep.md': 'k', ...Object.fromEntries(names.map((n) => [n, n])) }); // every synced file: held (PI6)
	await dev.asked[0]?.answer('delete');
	await dev.pass();
	expect(await serverFiles()).toEqual({ 'keep.md': 'k' });
});

// PAT7: the create landed but its 201 didn't. The next pass pulls before it retries, so it's the
// pull that finds the same content on both sides; without that, the file would block sync forever.
// PI5: until then there is no base, since nothing confirmed the write.
test.each([['create', undefined], ['edit', 'v0']] as const)('PAT7, PI5: a lost response to a %s is settled by the next pull', async (_, first) => {
	const dev = await deviceWith(first === undefined ? {} : { 'n.md': first });
	const base = dev.saved()?.files.get('n.md')?.hash;
	await dev.local.write('n.md', bytes('mine'));
	await dev.pass(async (req) => {
		const res = await real(req);
		if (req.method === 'PUT') throw new Error('connection reset');
		return res;
	});
	expect(await serverFiles()).toEqual({ 'n.md': 'mine' });
	expect(dev.saved()?.files.get('n.md')?.hash).toBe(base);
	expect(dev.notices).toHaveLength(1);

	await dev.pass();
	await expectBasesMatch(dev);
	expect(localFiles(dev)).toEqual({ 'n.md': 'mine' });
	expect(dev.notices).toHaveLength(1);
});

// The pass gave up on the PUT, which reached the server after all, and the note was edited in between.
test.each([['create', undefined], ['edit', 'v0']] as const)('PAT7, PI1: a %s that lands late, after another edit, loses no text', async (_, first) => {
	const dev = await deviceWith({ 'keep.md': 'k', ...(first === undefined ? {} : { 'n.md': first }) });
	await dev.local.write('n.md', bytes('one'));
	let late: HttpRequest | undefined;
	await dev.pass((req) => (req.method === 'PUT' ? ((late = req), Promise.reject(new Error('no answer'))) : real(req)));
	await dev.local.write('n.md', bytes('one two'));
	if (!late) throw new Error('no PUT');
	await real(late);
	await dev.pass();
	const files = localFiles(dev);
	expect(Object.keys(files)).toHaveLength(3);
	expect(files['n.md']).toBe('one'); // the version that landed keeps the path; the newer one is the copy
	expect(Object.entries(files).find(([p]) => p.includes('(conflict'))?.[1]).toBe('one two');
	expect(await serverFiles()).toEqual(files);
});

// PAT7: the other route, where the retry comes after the pull, as when the HTTP layer resends.
test('PAT7: a 412 whose current_hash is the hash sent counts as success', async () => {
	const dev = deviceOn(syncd);
	await dev.local.write('n.md', bytes('mine'));
	const statuses: number[] = [];
	await dev.pass(async (req) => {
		if (req.method === 'PUT') await real(req);
		const res = await real(req);
		if (req.method === 'PUT') statuses.push(res.status);
		return res;
	});
	expect(statuses).toEqual([412]);
	expect(dev.notices).toEqual([]);
	expect(localFiles(dev)).toEqual({ 'n.md': 'mine' });
	await expectBasesMatch(dev);
});

// PI5: a base set too early would hide the local change, so it would never be sent again.
test.each([
	['a network error', () => Promise.reject(new Error('offline'))],
	['a 500', () => Promise.resolve(reply(500, { error: 'internal', message: 'x' }))],
	['a 401', () => Promise.resolve(reply(401, { error: 'unauthorized', message: 'x' }))],
	["another server's 200", () => Promise.resolve(reply(200, 'log in to the wifi'))],
] as const)('PI5: %s ends the push with one notice and leaves every path queued', async (_, fail) => {
	const dev = await deviceWith({ 'edit.md': 'v1', 'gone.md': 'x', 'same.md': 's' });
	const before = structuredClone(dev.saved()?.files);
	await dev.local.write('edit.md', bytes('v2'));
	await dev.local.write('new.md', bytes('new'));
	await dev.local.moveToTrash('gone.md');
	let writes = 0;
	await dev.pass((req) => (req.method === 'GET' ? real(req) : (writes++, fail())));
	expect(writes).toBe(1);
	expect(dev.notices).toHaveLength(1);
	expect(dev.saved()?.files).toEqual(before);

	// The same for a delete, which the failed upload above never reached.
	await dev.local.write('edit.md', bytes('v1'));
	await dev.local.moveToTrash('new.md');
	await dev.pass((req) => (req.method === 'GET' ? real(req) : fail()));
	expect(dev.saved()?.files.get('gone.md')).toEqual(before?.get('gone.md'));

	await dev.local.write('edit.md', bytes('v2'));
	await dev.pass();
	expect(await serverFiles()).toEqual({ 'edit.md': 'v2', 'same.md': 's' });
	await expectBasesMatch(dev);
});

// The upload sent the old bytes; a stat taken after it would mark the edit as already synced.
test('an edit during its own upload is sent by the next pass', async () => {
	const dev = deviceOn(syncd);
	await dev.local.write('n.md', bytes('first'));
	await dev.pass(hook((r) => r.method === 'PUT', () => dev.local.write('n.md', bytes('again'))));
	expect(await serverFiles()).toEqual({ 'n.md': 'first' });
	await dev.pass();
	expect(await serverFiles()).toEqual({ 'n.md': 'again' });
});

test('a refused file changes no state, and the others still sync', async () => {
	const dev = await deviceWith({ 'Note.md': 'n' });
	await dev.local.write('note.md', bytes('case')); // 409: clashes with Note.md
	await dev.local.write('big.bin', bytes('big'));
	await dev.local.write('z.md', bytes('z'));
	await dev.pass((req) => (req.url.endsWith('/big.bin') ? Promise.resolve(reply(413, { error: 'too_large', message: 'x' })) : real(req)));
	expect(await serverFiles()).toEqual({ 'Note.md': 'n', 'z.md': 'z' });
	expect([...(dev.saved()?.files.keys() ?? [])].sort()).toEqual(['Note.md', 'z.md']);
	for (const name of ['note.md', 'big.bin']) expect(dev.notices.filter((n) => n.includes(`${name} wasn't`)), name).toHaveLength(1);
	expect(dev.notices).toHaveLength(2);
});

// The pull stopped before a change it can't apply, so what this device knows of the server is old.
test('nothing is pushed after a pull that stopped early', async () => {
	const dev = await deviceWith({ 'gone.md': 'x', 'same.md': 's' });
	const other = deviceOn(syncd);
	await other.pass();
	await other.local.write('caf\u00e9.md', bytes('theirs'));
	await other.pass();
	for (const name of ['caf\u00e9.md', 'cafe\u0301.md']) await dev.local.write(name, bytes(name)); // a Unicode collision
	await dev.local.write('new.md', bytes('new'));
	await dev.local.moveToTrash('gone.md');
	const before = await serverFiles();
	await dev.pass();
	expect(dev.notices.join()).toContain('waiting');
	expect(await serverFiles()).toEqual(before);
});

// An edit beats a delete: the file changed on the server between this pass's pull and its DELETE.
test.each([
	['edited there comes back', 'theirs', false],
	['edited there leaves a file created here meanwhile alone (PI1)', 'theirs', true],
	['deleted there too stays deleted', null, false],
] as const)('a 412 on a delete: a file %s', async (_, remote, recreated) => {
	const dev = await deviceWith({ 'n.md': 'v1', 'same.md': 's' });
	const other = deviceOn(syncd);
	await other.pass();
	await dev.local.moveToTrash('n.md');
	const race = hook((r) => r.method === 'DELETE', async () => {
		await other.local.write('n.md', bytes('theirs'));
		await other.pass();
		if (remote === null) {
			await other.local.moveToTrash('n.md');
			await other.pass();
		}
		if (recreated) await dev.local.write('n.md', bytes('mine'));
	});
	await dev.pass(race);
	expect(localFiles(dev)).toEqual({ 'same.md': 's', ...(recreated ? { 'n.md': 'mine' } : remote === null ? {} : { 'n.md': remote }) });
	if (!recreated) await expectBasesMatch(dev);
	expect(dev.notices).toEqual([]);
});

// PAT13 and PI6: files can go missing without the user deleting them (a vault that didn't load,
// iOS moving them to iCloud), so a mass delete waits for an answer while everything else syncs.
// The small case adds files on both sides, after which "every synced file" is no longer true:
// the hold must outlast that, and a restart.
test.each([
	['more than 20 files', 25, 21],
	['every synced file', 3, 3],
] as const)('PAT13, PI6: deleting %s is held until the user answers', async (_, total, missing) => {
	const files = numbered(total);
	const dev = await deviceWith(files);
	const gone = Object.keys(files).slice(0, missing);
	for (const p of gone) await dev.local.moveToTrash(p);
	await dev.local.write('up.md', bytes('up'));
	const other = deviceOn(syncd);
	await other.local.write('down.md', bytes('down'));
	await other.pass();

	const all = { ...files, 'up.md': 'up', 'down.md': 'down' };
	await dev.pass(); // finishes with the dialog still open (PI3)
	expect(dev.asked.map((a) => a.paths)).toEqual([gone]);
	expect(await serverFiles()).toEqual(all);
	expect(localFiles(dev)['down.md']).toBe('down');

	dev.massDelete.askAgain();
	await dev.pass();
	expect(dev.asked).toHaveLength(1); // never two dialogs

	await dev.asked[0]?.answer(null);
	await dev.pass();
	expect(dev.asked).toHaveLength(1); // closed: an automatic pass doesn't nag
	expect(dev.passesAsked.count).toBe(0);
	dev.massDelete.askAgain(); // "Sync now"
	await dev.pass();
	expect(dev.asked).toHaveLength(2);

	await dev.restart();
	await dev.pass();
	expect(dev.asked.map((a) => a.paths)).toEqual([gone]);
	expect(await serverFiles()).toEqual(all);

	await dev.asked[0]?.answer('delete');
	expect(dev.passesAsked.count).toBe(1);
	await dev.pass();
	expect(await serverFiles()).toEqual(localFiles(dev));
	await expectBasesMatch(dev);
	expect(dev.asked).toHaveLength(1);
});

test('PI6: 20 deletes out of more go through without asking', async () => {
	const dev = await deviceWith(numbered(21));
	for (let i = 0; i < 20; i++) await dev.local.moveToTrash(`n${i}.md`);
	await dev.pass();
	expect(dev.asked).toEqual([]);
	expect(await serverFiles()).toEqual({ 'n20.md': 'note 20' });
});

test('PAT13: restoring brings the files back; a missing blob waits for the next pass', async () => {
	const files = numbered(3);
	const dev = await deviceWith(files);
	for (const p of Object.keys(files)) await dev.local.moveToTrash(p);
	await dev.pass();
	await dev.local.write('n1.md', bytes('written since')); // PI1: not overwritten
	await dev.asked[0]?.answer('restore');
	let blobs = 0;
	await dev.pass((req) => (req.url.includes('/v1/blobs/') && ++blobs === 1 ? Promise.resolve(reply(404, { error: 'not_found', message: 'x' })) : real(req)));
	expect(localFiles(dev)).toEqual({ 'n1.md': 'written since', 'n2.md': 'note 2' });
	await dev.pass();
	expect(localFiles(dev)).toEqual({ ...files, 'n1.md': 'written since' });
	expect(await serverFiles()).toEqual(localFiles(dev));
	await expectBasesMatch(dev);
	expect(dev.asked).toHaveLength(1);
});

// PI6: the answer covers the listed paths while they're missing, and nothing else.
test('PAT13, PI6: a confirmed delete skips a file that came back, and any file not listed', async () => {
	const files = numbered(23);
	const dev = await deviceWith(files);
	for (let i = 0; i < 21; i++) await dev.local.moveToTrash(`n${i}.md`);
	await dev.pass();
	await dev.local.moveToTrash('n21.md'); // after the dialog listed the others
	await dev.asked[0]?.answer('delete');
	const back = hook((r) => r.method === 'DELETE', () => dev.local.write('n20.md', bytes('back')));
	await dev.pass(back);
	expect(await serverFiles()).toEqual({ 'n20.md': 'note 20', 'n21.md': 'note 21', 'n22.md': 'note 22' });
	expect(dev.asked.map((a) => a.paths).slice(1)).toEqual([['n21.md']]);

	// Its confirmation lapsed when it came back, so deleting it again is held with the other.
	await dev.pass();
	expect((await serverFiles())['n20.md']).toBe('back');
	await dev.local.moveToTrash('n20.md');
	await dev.pass();
	expect(Object.keys(await serverFiles()).sort()).toEqual(['n20.md', 'n21.md', 'n22.md']);
});

// PI6: an answer is for one mass delete. Kept any longer, it would settle the next one unasked,
// since no pass need run between the files coming back and being deleted again.
test('PAT13, PI6: deleting the same files again after restoring them asks again', async () => {
	const files = { 'a.md': 'a', 'b.md': 'b' };
	const dev = await deviceWith(files);
	const deleteAll = async () => {
		for (const p of Object.keys(files)) await dev.local.moveToTrash(p);
		await dev.pass();
	};
	await deleteAll();
	await dev.asked[0]?.answer('restore');
	await dev.pass();
	expect(localFiles(dev)).toEqual(files);

	await deleteAll();
	expect(dev.asked).toHaveLength(2);
	expect(localFiles(dev)).toEqual({});
	expect(await serverFiles()).toEqual(files);
});

// The same for a confirmed delete that brought the file back, because it had changed on the server.
test('PAT13, PI6: a used confirmation never deletes a later version unasked', async () => {
	const dev = await deviceWith({ 'a.md': 'v1' });
	const other = deviceOn(syncd);
	await other.pass();
	await dev.local.moveToTrash('a.md');
	await dev.pass();
	await dev.asked[0]?.answer('delete');
	await other.local.write('a.md', bytes('v2'));
	await dev.pass(hook((req) => req.method === 'DELETE', () => other.pass()));
	expect(localFiles(dev)).toEqual({ 'a.md': 'v2' });

	await dev.local.moveToTrash('a.md');
	await dev.pass();
	expect(dev.asked).toHaveLength(2);
	expect(await serverFiles()).toEqual({ 'a.md': 'v2' });
});

// PI6: passes start on their own, so files that go slowly are spread over many small passes.
describe('a mass delete spread over several passes', () => {
	const TEN_MINUTES = 10 * 60_000;

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const lose = async (dev: Device, from: number, to: number) => {
		for (let i = from; i < to; i++) await dev.local.moveToTrash(`n${i}.md`);
	};
	const left = async () => Object.keys(await serverFiles()).length;

	test('PAT13, PI6: 60 of 100 files going one by one are held after 20', async () => {
		const dev = await deviceWith(numbered(100));
		await lose(dev, 0, 17);
		await dev.pass();
		for (let i = 17; i < 60; i++) {
			await lose(dev, i, i + 1);
			await dev.pass();
		}
		expect(await left()).toBe(80);
		expect(dev.asked).toMatchObject([{ paths: ['n20.md'], sent: 20 }]); // one dialog, from the 21st on

		// The other 39 went while it was open: not covered by the answer, but asked about at once.
		await dev.asked[0]?.answer('delete');
		expect(dev.passesAsked.count).toBe(1);
		await dev.pass();
		expect(await left()).toBe(79);
		expect(dev.asked).toHaveLength(2);
		expect(dev.asked[1]?.paths).toHaveLength(39);

		await dev.asked[1]?.answer(null);
		await dev.pass();
		await dev.pass();
		expect(dev.asked).toHaveLength(2); // closed: no nagging
		expect(await left()).toBe(79);
	});

	test('PAT13, PI6: the count survives a restart, and one killed before its deletes were confirmed', async () => {
		const dev = await deviceWith(numbered(50));
		await lose(dev, 0, 10);
		await dev.pass();
		await dev.restart();
		await lose(dev, 10, 20);
		let saved: unknown;
		await dev.pass(hook((r) => r.method === 'DELETE', () => Promise.resolve((saved = dev.saved()?.recentDeletes.size))));
		expect(saved).toBe(20);
		await dev.restart();
		await lose(dev, 20, 21);
		await dev.pass();
		expect(dev.asked).toMatchObject([{ paths: ['n20.md'], sent: 20 }]);
		expect(await left()).toBe(30);
	});

	test('PAT13, PI6: deletes more than 10 minutes old no longer count, and expiring writes nothing', async () => {
		const dev = await deviceWith(numbered(50));
		await lose(dev, 0, 20);
		await dev.pass();
		const before = dev.saved();
		vi.setSystemTime(Date.now() + TEN_MINUTES);
		await dev.pass();
		expect(dev.saved()).toEqual(before);
		await lose(dev, 20, 40);
		await dev.pass();
		expect(dev.asked).toEqual([]);
		expect(await left()).toBe(10);
		expect(dev.saved()?.recentDeletes.size).toBe(20);
	});

	test.each([['delete', 0], ['restore', 1]] as const)('PAT13, PI6: after answering "%s", the next ordinary delete asks %i times', async (answer, times) => {
		const dev = await deviceWith(numbered(50));
		await lose(dev, 0, 20);
		await dev.pass();
		await lose(dev, 20, 21);
		await dev.pass();
		await dev.asked[0]?.answer(answer);
		await dev.pass();
		expect(await left()).toBe(answer === 'delete' ? 29 : 30);
		await lose(dev, 30, 31);
		await dev.pass();
		expect(dev.asked).toHaveLength(1 + times);
	});

	test('PAT13, PI6: confirmed deletes do not count towards the next question', async () => {
		const dev = await deviceWith(numbered(50));
		await lose(dev, 0, 25);
		await dev.pass();
		await dev.asked[0]?.answer('delete');
		await dev.pass();
		await lose(dev, 25, 26);
		await dev.pass();
		expect(dev.asked).toHaveLength(1);
		expect(await left()).toBe(24);
	});

	test('PAT15, PI6: moves do not count, nor do deletes that never reached the server', async () => {
		const dev = await deviceWith(numbered(50));
		for (let i = 0; i < 25; i++) dev.local.rename(`n${i}.md`, `moved/${i}.md`);
		await dev.pass();
		await lose(dev, 25, 40);
		for (let i = 0; i < 3; i++) await dev.pass((req) => (req.method === 'DELETE' ? Promise.reject(new Error('offline')) : real(req)));
		await dev.pass();
		expect(dev.asked).toEqual([]);
		expect(await left()).toBe(35);
	});
});
