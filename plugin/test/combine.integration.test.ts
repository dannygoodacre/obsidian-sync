import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Change, HttpRequest, Transport } from '../src/api';
import { COMBINE_WAITING } from '../src/sync/combine';
import { isCopyOf } from '../src/sync/conflict';
import { sha256Hex } from '../src/sync/hash';
import { deviceOn, origin } from './device';
import { bytes } from './memory-vault';
import { NEW_EPOCH, fetchTransport, startSyncd, type Syncd } from './syncd';

// Combining a device's files with a server's: on a first link, after a restore, or with another server.

let syncd: Syncd;
const real: Transport = (req) => fetchTransport(origin, syncd.url)(req); // the port changes with a restore

beforeEach(async () => {
	vi.stubGlobal('window', globalThis); // state.ts uses window's timers
	vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 9, 5) }); // local time, as in copy names
	syncd = await startSyncd();
}, 120_000);

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	await syncd?.stop();
});

type Device = ReturnType<typeof deviceOn>;
type Files = Record<string, string>;
const text = (b: ArrayBuffer) => new TextDecoder().decode(b);
const localFiles = (d: Device): Files => Object.fromEntries([...d.local.files].map(([p, f]) => [p, text(f.data)]));
const write = (d: Device, path: string, s: string) => d.local.write(path, bytes(s));
const copyOf = (name: string, device = 'phone') => `${name} (conflict ${device} 2026-12-23 0905).md`;
const isBlob = (r: HttpRequest) => r.url.includes('/v1/blobs/');
const isPut = (r: HttpRequest) => r.method === 'PUT';

async function device(name: string, files: Files = {}): Promise<Device> {
	const d = deviceOn(syncd, undefined, name);
	for (const [p, s] of Object.entries(files)) await write(d, p, s);
	return d;
}

async function listing() {
	const res = await fetch(`${syncd.url}/v1/changes?since=0&limit=1000`, { headers: { Authorization: `Bearer ${syncd.token}` } });
	return (await res.json()) as { changes: Change[]; next: number; epoch: string };
}

// syncd answers a cursor past its end with next = since, so no real one ever sends next < since. The
// client rule in api.md still asks for it, so this gives such an answer.
const rewinding: Transport = async (req) => {
	const res = await real(req);
	const { next } = await listing();
	if (!req.url.includes('/v1/changes') || Number(new URL(req.url).searchParams.get('since')) <= next) return res;
	return { ...res, body: bytes(JSON.stringify({ ...(JSON.parse(text(res.body)) as object), next })) };
};

async function serverFiles(): Promise<Files> {
	const auth = { headers: { Authorization: `Bearer ${syncd.token}` } };
	const { changes } = await listing();
	const out: Files = {};
	for (const { path, hash } of changes) if (hash !== null) out[path] = await (await fetch(`${syncd.url}/v1/blobs/${hash}`, auth)).text();
	return out;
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

const summary = (downloaded: number, uploaded: number, copies: number, waiting = 0) =>
	`Syncd: combining finished. Downloaded: ${downloaded}. Uploaded: ${uploaded}. Saved as conflict copies: ${copies}.` +
	(waiting ? ` Not synced, because they were deleted on another device: ${waiting}. "Show sync status" lists them.` : '');

// More passes on every device change nothing, and send nothing.
async function expectSettled(...devices: Device[]) {
	for (const d of [...devices, ...devices]) await d.pass();
	const methods: string[] = [];
	for (const d of devices) await d.pass((req) => (methods.push(req.method), real(req)));
	expect(methods).toEqual(devices.map(() => 'GET'));
}

// A server that has had `files`, of which `deleted` are gone again.
async function seed(files: Files, deleted: string[] = []): Promise<Device> {
	const desktop = await device('desktop', files);
	await desktop.pass();
	for (const p of deleted) await desktop.local.moveToTrash(p);
	await desktop.pass();
	return desktop;
}

// Every row of the table at once, beside each other: what the device has, and what must come of it.
const theirs = { 'same.md': 'same', 'theirs.md': 'theirs', 'both.md': 'server', 'gone.md': 'old', 'gone too.md': 'old' };
const mine = { 'same.md': 'same', 'mine.md': 'mine', 'both.md': 'device', 'gone.md': 'kept here' };
const onServer = { 'same.md': 'same', 'theirs.md': 'theirs', 'both.md': 'server', 'mine.md': 'mine', [copyOf('both')]: 'device' };
const onDevice = { ...onServer, 'gone.md': 'kept here' };

describe('PAT10, PAT11: every row of the table', () => {
	// [the server's files, those deleted there, the device's files, then what both sides end up with and the counts]
	const rows: [string, Files, string[], Files, Files, Files, string][] = [
		['live, same hash', { 'n.md': 'same' }, [], { 'n.md': 'same' }, { 'n.md': 'same' }, { 'n.md': 'same' }, summary(0, 0, 0)],
		['live, no file', { 'n.md': 'theirs' }, [], {}, { 'n.md': 'theirs' }, { 'n.md': 'theirs' }, summary(1, 0, 0)],
		['no row, file', {}, [], { 'n.md': 'mine' }, { 'n.md': 'mine' }, { 'n.md': 'mine' }, summary(0, 1, 0)],
		['live, different hash', { 'n.md': 'theirs' }, [], { 'n.md': 'mine' }, { 'n.md': 'theirs', [copyOf('n')]: 'mine' }, { 'n.md': 'theirs', [copyOf('n')]: 'mine' }, summary(1, 1, 1)],
		['tombstone, file', { 'n.md': 'theirs' }, ['n.md'], { 'n.md': 'mine' }, { 'n.md': 'mine' }, {}, summary(0, 0, 0, 1)],
		['tombstone, no file', { 'n.md': 'theirs' }, ['n.md'], {}, {}, {}, summary(0, 0, 0)],
	];
	const everywhere = rows.flatMap((row) => (['a first link', 'a changed epoch'] as const).map((how) => [how, ...row] as const));
	test.each(everywhere)('%s: %s', async (how, _, server, deleted, local, here, there, said) => {
		await seed({ 'k.md': 'k', ...server }, deleted);
		const phone = await device('phone', { 'k.md': 'k', ...local });
		if (how === 'a changed epoch') {
			// In sync with another history, so every file has a base and a tombstone would mean "trash it".
			Object.assign(phone.store.state, { epoch: 'f'.repeat(32), cursor: 50, linked: true });
			for (const [p, f] of phone.local.files) phone.store.state.files.set(p, { hash: await sha256Hex(f.data), mtime: f.mtime, size: f.size });
		}
		await phone.pass();
		expect(localFiles(phone)).toEqual({ 'k.md': 'k', ...here });
		expect(await serverFiles()).toEqual({ 'k.md': 'k', ...there });
		expect(phone.summaries).toEqual([said]);
		expect(phone.notices).toEqual([]); // no notice per copy
		expect(phone.local.trashed).toEqual([]);
		await expectSettled(phone);
		expect(phone.summaries).toHaveLength(1);
	});

	// PI1 and PI2: the request is a listing, a download, an upload; the plugin then restarts with only what
	// was saved, which when it's killed is less than when the pass could end. Nothing the device had may be gone at that point or later, and it isn't asked again.
	test.each(['fails', 'is cut off by the app being killed'])('PI1: loses nothing when any one request %s, and the plugin restarts', async (how) => {
		await seed(theirs, ['gone.md', 'gone too.md']);
		syncd.backup();
		let interrupted = 0;
		for (let failing = 1; ; failing++) {
			await syncd.restore(null); // the same server again
			const phone = await device('phone', mine);
			phone.agree = false;
			await phone.pass();
			await phone.combineAsked[0]?.answer(true);
			let requests = 0;
			let applying = false;
			await new Promise<void>((killed, broken) => {
				void phone.pass((req) => {
					applying ||= !req.url.includes('/v1/changes');
					if (++requests !== failing) return real(req);
					if (how === 'fails') return Promise.reject(new Error('reset'));
					killed();
					return new Promise(() => undefined);
				}, 2).then(() => killed(), broken);
			});
			for (const s of Object.values(mine)) expect(Object.values(localFiles(phone))).toContain(s);
			if (requests < failing) break; // it ran to its end
			interrupted++;
			// Agreeing must be saved before anything is changed, which the listing comes before.
			const began = phone.saved()?.combining !== undefined;
			if (applying) expect(began).toBe(true);
			await phone.restart();
			await phone.pass();
			expect(phone.combineAsked.length).toBe(began ? 0 : 1);
			if (!began) {
				await phone.combineAsked[0]?.answer(true);
				await phone.pass();
			}
			expect(localFiles(phone), `request ${failing}`).toEqual(onDevice);
			expect(await serverFiles(), `request ${failing}`).toEqual(onServer);
			expect(phone.summaries).toHaveLength(1);
			await expectSettled(phone);
		}
		expect(interrupted).toBeGreaterThanOrEqual(7); // listings, both downloads and both uploads
	});

	test('the counts go on after a restart', async () => {
		await seed(theirs, ['gone.md', 'gone too.md']);
		const phone = await device('phone', mine);
		await phone.pass((req) => (isPut(req) ? Promise.reject(new Error('reset')) : real(req)));
		expect(phone.summaries).toEqual([]);
		await phone.restart();
		await phone.pass();
		expect(phone.summaries).toEqual([summary(2, 2, 1, 1)]);
	});

	test('PI1: an edit, and typing, during the download end up in the copy', async () => {
		for (const how of ['edited', 'typed']) {
			const n = `${how}.md`;
			await seed({ [n]: 'theirs' });
			const phone = await device('phone', { [n]: 'mine' });
			await phone.pass(hook(isBlob, () => (how === 'edited' ? write(phone, n, 'mine, later') : Promise.resolve(phone.local.typing.set(n, 'mine, later')))));
			await phone.pass();
			expect(localFiles(phone)).toMatchObject({ [n]: 'theirs', [copyOf(how)]: 'mine, later' });
			expect(phone.local.typing.size).toBe(0);
		}
	});

	test('PI1: typing makes a file that matches the server a conflict, not a match', async () => {
		await seed({ 'n.md': 'same' });
		const phone = await device('phone', { 'n.md': 'same' });
		phone.local.typing.set('n.md', 'same, typed on');
		await phone.pass();
		expect(localFiles(phone)).toEqual({ 'n.md': 'same', [copyOf('n')]: 'same, typed on' });
	});

	test('a file created or changed on the server after the count is still combined', async () => {
		const desktop = await seed({ 'a.md': 'a', 'n.md': 'theirs' });
		const phone = await device('phone', { 'n.md': 'mine' });
		phone.agree = false;
		await phone.pass();
		await write(desktop, 'n.md', 'theirs, later');
		await write(desktop, 'b.md', 'b');
		await desktop.pass();
		await phone.combineAsked[0]?.answer(true);
		await phone.pass(hook(isBlob, async () => { // and after the listing it applies
			await write(desktop, 'c.md', 'c');
			await desktop.pass();
		}));
		await phone.pass();
		expect(localFiles(phone)).toEqual({ 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', 'n.md': 'theirs, later', [copyOf('n')]: 'mine' });
	});
});

describe('PAT11: a restored server', () => {
	// Backed up with v1, then: an edit, a new file and a delete that the restored server has forgotten.
	async function restored(sql: string | null) {
		const desktop = await seed({ 'k.md': 'k', 'n.md': 'v1', 'x.md': 'x', 'late.md': 'late' });
		const phone = await device('phone');
		await phone.pass();
		syncd.backup();
		await write(desktop, 'n.md', 'v2');
		await write(desktop, 'new.md', 'new');
		await desktop.local.moveToTrash('x.md');
		await desktop.pass();
		await phone.pass();
		await syncd.restore(sql);
		return { desktop, phone };
	}

	test.each([['the README\'s new epoch', NEW_EPOCH, real], ['next < since', null, rewinding]] as const)('PAT11: after %s, every version is kept', async (_, sql, transport) => {
		expect(NEW_EPOCH).toContain('randomblob');
		const { desktop, phone } = await restored(sql);
		await write(phone, 'k.md', 'unsent edit');
		await phone.local.moveToTrash('late.md'); // a delete that was never sent
		await phone.pass(transport);
		expect(phone.combineAsked.map((a) => a.question)).toEqual([{ here: 3, there: 4, relink: true }]);
		// By now this device's uploads have moved the server past the other's cursor, so only a new epoch tells that one.
		const both = sql === null ? [phone] : [phone, desktop];
		await expectSettled(...both);
		const files = {
			'n.md': 'v1', [copyOf('n')]: 'v2', // PAT17: one copy of what both devices had
			'k.md': 'k', [copyOf('k')]: 'unsent edit',
			'new.md': 'new',
			'x.md': 'x', 'late.md': 'late', // their deletes are forgotten with the bases
		};
		expect(await serverFiles()).toEqual(files);
		for (const d of both) {
			expect(localFiles(d)).toEqual(files);
			expect(d.notices).toEqual([]);
			expect(d.asked).toEqual([]);
		}
	});

	test('PI6: a held mass delete goes with the bases, and its files come back', async () => {
		const files = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`${i}.md`, `${i}`]));
		await seed({ 'k.md': 'k', ...files });
		const phone = await device('phone');
		await phone.pass();
		syncd.backup();
		for (const p of Object.keys(files)) await phone.local.moveToTrash(p);
		await phone.pass();
		expect(phone.asked).toHaveLength(1);
		await syncd.restore();
		await phone.pass();
		await phone.asked[0]?.answer('delete'); // given for files of the old history
		await phone.pass();
		expect(localFiles(phone)).toEqual({ 'k.md': 'k', ...files });
		expect(await serverFiles()).toEqual({ 'k.md': 'k', ...files });

		for (const p of Object.keys(files)) await phone.local.moveToTrash(p); // and it guards the new bases
		await phone.pass();
		expect(phone.asked).toHaveLength(2);
		expect(Object.keys(await serverFiles())).toHaveLength(26);
	});

	test('a file the old server refused is sent to the new one', async () => {
		const phone = await device('phone', { 'n.md': 'n' });
		await phone.pass();
		syncd.backup();
		const desktop = await device('desktop', { 'N2.md': 'theirs' });
		await desktop.pass();
		await write(phone, 'n2.md', 'mine');
		await phone.pass(hook(isPut, () => Promise.resolve())); // downloads N2.md, so n2.md is refused
		expect(phone.store.state.skipped.has('n2.md')).toBe(true);
		await phone.local.moveToTrash('N2.md');
		await syncd.restore();
		await phone.pass();
		expect(await serverFiles()).toEqual({ 'n.md': 'n', 'n2.md': 'mine' });
		expect(phone.store.state.skipped.size).toBe(0);
	});
});

describe('PAT16: the question', () => {
	const waysIn = {
		'a first link': async () => {
			await seed({ 'a.md': 'a', 'b.md': 'b', 'n.md': 'theirs', 'gone.md': 'x' }, ['gone.md']);
			return device('phone', { 'n.md': 'mine' });
		},
		'a restored server': async () => {
			await seed({ 'a.md': 'a', 'b.md': 'b', 'n.md': 'theirs', 'gone.md': 'x' }, ['gone.md']);
			syncd.backup();
			const phone = await device('phone');
			await phone.pass();
			for (const p of ['a.md', 'b.md']) await phone.local.moveToTrash(p);
			await write(phone, 'n.md', 'mine');
			await syncd.restore();
			return phone;
		},
		'next < since': async () => {
			const phone = await waysIn['a restored server']();
			phone.store.state.epoch = (await listing()).epoch;
			phone.store.state.cursor = 999;
			await phone.store.flush();
			return phone;
		},
	};

	test.each(Object.keys(waysIn) as (keyof typeof waysIn)[])('%s changes nothing until the user agrees, and asks once', async (how) => {
		const phone = await waysIn[how]();
		phone.agree = false;
		await phone.restart();
		phone.combineAsked.length = 0;
		const before = { files: localFiles(phone), server: await serverFiles(), state: phone.saved() };
		const methods = new Set<string>();
		const pass = () => phone.passes.run();
		phone.transport = (req) => (methods.add(req.method), rewinding(req));
		const unchanged = async () => {
			expect(localFiles(phone)).toEqual(before.files);
			expect(await serverFiles()).toEqual(before.server);
			const { epoch, cursor, linked } = phone.saved() ?? {};
			expect({ epoch, cursor, linked }).toEqual({ epoch: before.state?.epoch ?? null, cursor: before.state?.cursor ?? 0, linked: before.state?.linked });
			expect([...(phone.saved()?.files ?? [])].map(([p, b]) => [p, b.hash])).toEqual([...(before.state?.files ?? [])].map(([p, b]) => [p, b.hash]));
			expect(methods).toEqual(new Set(['GET']));
			expect([...phone.passes.problems.values()]).toEqual([COMBINE_WAITING]);
			expect(phone.passes.lastSuccess).toBeNull();
		};

		for (let i = 0; i < 3; i++) await pass(); // the dialog is open
		await unchanged();
		expect(phone.combineAsked.map((a) => a.question)).toEqual([{ here: 1, there: 3, relink: how !== 'a first link' }]);

		await phone.combineAsked[0]?.answer(false);
		expect(phone.passesAsked.count).toBe(0); // so a dialog nobody answers can't loop
		for (let i = 0; i < 3; i++) await pass();
		await unchanged();
		expect(phone.combineAsked).toHaveLength(1);

		phone.combine.askAgain(); // "Sync now"
		await pass();
		await pass();
		expect(phone.combineAsked).toHaveLength(2);
		await phone.restart(); // so does loading the plugin
		await pass();
		await unchanged();
		expect(phone.combineAsked).toHaveLength(1);

		await phone.combineAsked[0]?.answer(true);
		expect(phone.passesAsked.count).toBe(1);
		await pass();
		expect(localFiles(phone)).toEqual({ 'a.md': 'a', 'b.md': 'b', 'n.md': 'theirs', [copyOf('n')]: 'mine' });
		expect(phone.passes.problems.size).toBe(0);
		await pass();
		expect(phone.combineAsked).toHaveLength(1);
	});

	test('counts every page before anything is applied', async () => {
		await seed({ 'a.md': 'a', 'b.md': 'b', 'c.md': 'c', 'd.md': 'd', 'e.md': 'e', 'x.md': 'x' }, ['x.md']);
		const phone = await device('phone', { 'n.md': 'mine', 'caf\u00e9.md': '1', 'cafe\u0301.md': '2' }); // two that share a name in NFC
		phone.agree = false;
		await phone.pass(real, 2);
		expect(phone.combineAsked[0]?.question).toEqual({ here: 3, there: 5, relink: false });
		expect(phone.local.files.size).toBe(3);
	});

	test.each([
		['an empty device', { 'n.md': 'n' }, [], {}],
		['a server that never had files', {}, [], { 'n.md': 'n' }],
		['a server whose files are all deleted', { 'x.md': 'x', 'y.md': 'y' }, ['x.md', 'y.md'], { 'n.md': 'n' }],
	] as [string, Files, string[], Files][])('%s asks nothing', async (_, server, deleted, local) => {
		const desktop = await seed(server);
		for (const p of deleted) await desktop.local.moveToTrash(p);
		await desktop.pass();
		await desktop.asked[0]?.answer('delete');
		await desktop.pass();
		const phone = await device('phone', local);
		phone.agree = false;
		expect(await phone.pass()).toBe(true);
		expect(phone.combineAsked).toEqual([]);
		expect(localFiles(phone)).toEqual({ 'n.md': 'n' });
		expect(await serverFiles()).toEqual({ 'n.md': 'n' });
	});

	test('an epoch that changes again, before or while combining, asks again', async () => {
		await seed({ 'a.md': 'a', 'n.md': 'theirs' });
		syncd.backup();
		const phone = await device('phone', { 'n.md': 'mine' });
		phone.agree = false;
		await phone.pass();
		await syncd.restore();
		await phone.combineAsked[0]?.answer(true); // agreed to the epoch before
		await phone.pass();
		expect(phone.combineAsked).toHaveLength(2);
		expect(localFiles(phone)).toEqual({ 'n.md': 'mine' });

		await phone.combineAsked[1]?.answer(true);
		await phone.pass((req) => (isPut(req) ? Promise.reject(new Error('reset')) : real(req)));
		expect(phone.saved()?.combining).toBeDefined();
		await syncd.restore();
		await phone.pass();
		expect(phone.combineAsked).toHaveLength(3);
	});

	// As 0.6.0 saved it: without the fields added since.
	test('a linked device that is in sync is asked nothing after the plugin updates', async () => {
		await seed({ 'a.md': 'a', 'x.md': 'x' }, ['x.md']);
		const phone = await device('phone');
		await phone.pass();
		const state = phone.store.state as Partial<typeof phone.store.state>;
		delete state.deletedElsewhere;
		const { deletedElsewhere: _, ...old } = { ...state, files: Object.fromEntries(state.files ?? []), skipped: {}, recentDeletes: {} };
		phone.load({ sync: old });
		await phone.restart();
		phone.agree = false;
		phone.summaries.length = 0;
		const said = phone.notices.length;
		await write(phone, 'x.md', 'new'); // PAT14: linked, so this is a new note
		expect(await phone.pass()).toBe(true);
		expect(phone.combineAsked).toEqual([]);
		expect(phone.summaries).toEqual([]);
		expect(phone.notices).toHaveLength(said);
		expect(await serverFiles()).toEqual({ 'a.md': 'a', 'x.md': 'new' });
	});
});

describe('PAT17: one copy of the same text', () => {
	async function twoAhead(phoneText = 'v2') {
		const desktop = await seed({ 'sub/n.md': 'v1', 'k.md': 'k' });
		const phone = await device('phone');
		await phone.pass();
		syncd.backup();
		await write(desktop, 'sub/n.md', 'v2');
		await desktop.pass();
		await phone.pass();
		if (phoneText !== 'v2') await write(phone, 'sub/n.md', phoneText);
		await syncd.restore();
		await desktop.pass();
		return { desktop, phone };
	}
	const theirCopy = copyOf('sub/n', 'desktop');

	test('PAT17: a second device with the text of an existing copy makes none', async () => {
		const { desktop, phone } = await twoAhead();
		await phone.pass();
		await expectSettled(phone, desktop);
		const files = { 'sub/n.md': 'v1', 'k.md': 'k', [theirCopy]: 'v2' };
		expect(localFiles(phone)).toEqual(files);
		expect(localFiles(desktop)).toEqual(files);
		expect(phone.summaries[1]).toBe(summary(1, 0, 0));
	});

	test('PAT17: nor after being interrupted and restarted', async () => {
		const { desktop, phone } = await twoAhead();
		await phone.pass((req) => (isBlob(req) ? Promise.reject(new Error('reset')) : real(req)));
		await phone.restart();
		await phone.pass();
		await expectSettled(phone, desktop);
		expect(localFiles(phone)).toEqual({ 'sub/n.md': 'v1', 'k.md': 'k', [theirCopy]: 'v2' });
	});

	test('PAT17: another text gets its own copy', async () => {
		const { desktop, phone } = await twoAhead('v3');
		await phone.pass();
		await expectSettled(phone, desktop);
		expect(localFiles(desktop)).toEqual({ 'sub/n.md': 'v1', 'k.md': 'k', [theirCopy]: 'v2', [copyOf('sub/n')]: 'v3' });
	});

	// PI1: the listing says the copy exists, but by now it doesn't, and this is the last file with that text.
	test('PI1: the text survives if that copy is deleted while combining', async () => {
		const { desktop, phone } = await twoAhead();
		await phone.pass(hook(isBlob, async () => {
			await desktop.local.moveToTrash(theirCopy);
			await desktop.pass();
			expect(Object.keys(await serverFiles())).not.toContain(theirCopy);
		}));
		expect(Object.values(localFiles(phone))).toContain('v2');
	});

	test('PI1: a different file under that copy\'s name is not taken for it', async () => {
		const { desktop, phone } = await twoAhead();
		await write(phone, theirCopy, 'precious');
		await phone.pass(hook(isBlob, async () => { // so only this device still has v2
			await desktop.local.moveToTrash(theirCopy);
			await desktop.pass();
		}));
		await expectSettled(phone, desktop);
		const contents = Object.values(localFiles(desktop));
		expect(contents).toEqual(expect.arrayContaining(['v1', 'v2', 'precious']));
	});

	test('the same text under a name that is no copy of the note does not count', async () => {
		await seed({ 'n.md': 'theirs', 'other.md': 'mine', [copyOf('m')]: 'mine', [`sub/${copyOf('n')}`]: 'mine' });
		const phone = await device('phone', { 'n.md': 'mine' });
		await phone.pass();
		expect(localFiles(phone)[copyOf('n')]).toBe('mine');
	});

	test('isCopyOf', () => {
		const label = '(conflict my-tab(1) 2026-12-23 0905)';
		for (const [copy, path] of [[`n ${label}.md`, 'n.md'], [`a/n ${label} 12.md`, 'a/n.md'], [`README ${label}`, 'README'], [`n.tar ${label}.gz`, 'n.tar.gz']] as const) {
			expect(isCopyOf(copy, path), copy).toBe(true);
		}
		for (const copy of ['n.md', `n ${label}.txt`, `a/n ${label}.md`, `n2 ${label}.md`, `n ${label} (conflict b 2026-12-23 0905).md`, `n ${label} x.md`]) {
			expect(isCopyOf(copy, 'n.md'), copy).toBe(false);
		}
	});
});

describe('a file deleted on another device', () => {
	async function waiting() {
		const desktop = await seed({ 'k.md': 'k', 't.md': 'old' }, ['t.md']);
		const phone = await device('phone', { 'k.md': 'k', 't.md': 'mine' });
		await phone.pass();
		expect(phone.saved()?.deletedElsewhere).toEqual(new Set(['t.md']));
		return { desktop, phone };
	}

	test('is left alone and not uploaded, also once edited, while the rest syncs both ways', async () => {
		const { desktop, phone } = await waiting();
		await write(phone, 't.md', 'edited');
		await write(phone, 'new.md', 'new');
		await write(desktop, 'more.md', 'more');
		await desktop.pass();
		await phone.restart();
		await expectSettled(phone, desktop);
		expect(localFiles(phone)).toEqual({ 'k.md': 'k', 't.md': 'edited', 'new.md': 'new', 'more.md': 'more' });
		expect(await serverFiles()).toEqual({ 'k.md': 'k', 'new.md': 'new', 'more.md': 'more' });
		expect(phone.saved()?.deletedElsewhere).toEqual(new Set(['t.md']));
	});

	test('leaves the list when it is gone here, and a new file there is then an ordinary one', async () => {
		const { phone } = await waiting();
		await phone.local.moveToTrash('t.md');
		await phone.pass();
		expect(phone.saved()?.deletedElsewhere.size).toBe(0);
		await write(phone, 't.md', 'a new note');
		await phone.pass();
		expect(await serverFiles()).toEqual({ 'k.md': 'k', 't.md': 'a new note' });
	});

	test('leaves the list when the server has a file there again, and the usual conflict keeps both', async () => {
		const { desktop, phone } = await waiting();
		await write(desktop, 't.md', 'theirs');
		await desktop.pass();
		await phone.pass();
		await expectSettled(phone, desktop);
		expect(phone.saved()?.deletedElsewhere.size).toBe(0);
		expect(localFiles(desktop)).toEqual({ 'k.md': 'k', 't.md': 'theirs', [copyOf('t')]: 'mine' });
		expect(phone.notices).toHaveLength(1); // no longer combining, so the copy gets its own notice
	});

	// Taken for a move, the delete of n.md would wait forever for t.md to be uploaded.
	test('is not taken for a moved file with the same content', async () => {
		const { phone } = await waiting();
		await write(phone, 'n.md', 'mine');
		await phone.pass();
		await phone.local.moveToTrash('n.md');
		await phone.pass();
		expect(await serverFiles()).toEqual({ 'k.md': 'k' });
	});
});
