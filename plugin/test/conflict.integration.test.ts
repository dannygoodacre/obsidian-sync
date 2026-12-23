import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Change, HttpRequest, Transport } from '../src/api';
import { copyName } from '../src/sync/conflict';
import { deviceOn, origin } from './device';
import { MemoryVault, bytes } from './memory-vault';
import { fetchTransport, startSyncd, type Syncd } from './syncd';

let syncd: Syncd;
let real: Transport;

beforeEach(async () => {
	vi.stubGlobal('window', globalThis); // state.ts uses window's timers
	vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 22, 9, 5) }); // local time, as in copy names
	syncd = await startSyncd();
	real = fetchTransport(origin, syncd.url);
}, 120_000);

afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	await syncd?.stop();
});

type Device = ReturnType<typeof deviceOn>;
const latin1 = (b: ArrayBuffer) => Buffer.from(b).toString('latin1'); // one character per byte, so binary compares exactly
const localFiles = (d: Device) => Object.fromEntries([...d.local.files].map(([p, f]) => [p, latin1(f.data)]));
const isPut = (r: HttpRequest) => r.method === 'PUT';
const isBlob = (r: HttpRequest) => r.url.includes('/v1/blobs/');
const isChanges = (r: HttpRequest) => r.url.includes('/v1/changes');
const copyOf = (name: string, ext = '.md', n = '') => `${name} (conflict phone 2026-12-22 0905)${n}${ext}`;
const savedAs = (path: string, copy: string) => `Syncd: ${path} also changed on another device. Your version is saved as ${copy}`;

// Runs `before` once, just before the first request it matches is sent.
function hook(matches: (req: HttpRequest) => boolean, before: () => Promise<unknown>, next: Transport = real): Transport {
	let done = false;
	return async (req) => {
		if (!done && matches(req)) {
			done = true;
			await before();
		}
		return next(req);
	};
}

async function serverPaths(): Promise<string[]> {
	const res = await fetch(`${syncd.url}/v1/changes?since=0&limit=1000`, { headers: { Authorization: `Bearer ${syncd.token}` } });
	return ((await res.json()) as { changes: Change[] }).changes.filter((c) => c.hash !== null).map((c) => c.path).sort();
}

// `phone` makes the copies; `desktop` always gets its version to the server first.
async function pair(files: Record<string, string>): Promise<{ phone: Device; desktop: Device }> {
	const desktop = deviceOn(syncd, undefined, 'desktop');
	for (const [p, s] of Object.entries(files)) await desktop.local.write(p, bytes(s));
	await desktop.pass();
	const phone = deviceOn(syncd);
	await phone.pass();
	return { phone, desktop };
}

const write = (d: Device, path: string, s: string) => d.local.write(path, bytes(s));

// Both devices and the server hold exactly `files`, and further passes write nothing.
async function expectConverged(a: Device, b: Device, files: Record<string, string>) {
	for (const d of [a, b, a, b]) await d.pass();
	const methods: string[] = [];
	for (const d of [a, b]) await d.pass((req) => (methods.push(req.method), real(req)));
	expect(methods).toEqual(['GET', 'GET']);
	expect(localFiles(a)).toEqual(files);
	expect(localFiles(b)).toEqual(files);
	expect(await serverPaths()).toEqual(Object.keys(files).sort());
}

// The two ways a conflict is found: the pull lists the other device's change, or it lands between
// this device's pull and its PUT, which then gets a 412.
const routes = ['pull', 'push'] as const;
async function meet(route: (typeof routes)[number], phone: Device, desktop: Device, next: Transport = real) {
	if (route === 'pull') await desktop.pass();
	await phone.pass(route === 'pull' ? next : hook(isPut, () => desktop.pass(), next));
}

describe.each(routes)('a conflict found by the %s', (route) => {
	// PAT5: the first push keeps the path and the other version becomes one copy, on both devices.
	test.each([['edited', 'base'], ['created', null]] as const)('PAT5: both devices %s n.md', async (_, base) => {
		const { phone, desktop } = await pair({ 'k.md': 'k', ...(base === null ? {} : { 'n.md': base }) });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		await meet(route, phone, desktop);
		const files = { 'k.md': 'k', 'n.md': 'theirs', [copyOf('n')]: 'mine' };
		expect(localFiles(phone)).toEqual(files);
		expect(await serverPaths()).toEqual(Object.keys(files).sort()); // uploaded in the same pass
		await expectConverged(phone, desktop, files);
		expect(phone.notices).toEqual([savedAs('n.md', copyOf('n'))]);
		expect(desktop.notices).toEqual([]);
	});

	test('PAT5: binary versions both survive byte for byte', async () => {
		const { phone, desktop } = await pair({ 'k.md': 'k' });
		const theirs = new Uint8Array([0, 0xff, 0xfe, 0x80, 0x0d, 0x0a]);
		const mine = new Uint8Array([0xc3, 0x28, 0, 0x0a, 0xff]);
		await desktop.local.write('img/p.png', theirs.buffer);
		await phone.local.write('img/p.png', mine.buffer);
		await meet(route, phone, desktop);
		await expectConverged(phone, desktop, { 'k.md': 'k', 'img/p.png': latin1(theirs.buffer), [`img/${copyOf('p', '.png')}`]: latin1(mine.buffer) });
	});

	// PI1: the stat check after the download sees the edit, so nothing is written over it.
	test('PI1: an edit made during the download is not overwritten', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		await meet(route, phone, desktop, hook(isBlob, () => write(phone, 'n.md', 'mine, later')));
		expect(localFiles(phone)).toEqual({ 'n.md': 'mine, later' });
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine, later' });
	});

	// PI1: the copy holds the version before the edit, so overwriting now would lose the edit.
	test('PI1: an edit made after the copy was saved is not overwritten', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		const plain = phone.local.write.bind(phone.local);
		phone.local.write = async (p, d) => {
			await plain(p, d);
			if (p === copyOf('n')) await plain('n.md', bytes('mine, later'));
		};
		await meet(route, phone, desktop);
		phone.local.write = plain;
		expect(localFiles(phone)).toEqual({ 'n.md': 'mine, later', [copyOf('n')]: 'mine' });
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine', [copyOf('n', '.md', ' 2')]: 'mine, later' });
	});

	// Every retry would otherwise add another copy.
	test.each(['a dropped download', 'a 404'])('%s leaves no copy', async (how) => {
		const { phone, desktop } = await pair({ 'n.md': 'base' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		await meet(route, phone, desktop, (req) => {
			if (!isBlob(req)) return real(req);
			if (how === 'a 404') return Promise.resolve({ status: 404, body: bytes('{"error":"not_found","message":"x"}') });
			return Promise.reject(new Error('connection reset'));
		});
		expect(localFiles(phone)).toEqual({ 'n.md': 'mine' });
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine' });
	});

	test('PI1: a copy that cannot be saved leaves the original alone', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		const plain = phone.local.write.bind(phone.local);
		phone.local.write = (p, d) => (p === copyOf('n') ? Promise.reject(new Error('disk full')) : plain(p, d));
		await expect(meet(route, phone, desktop)).rejects.toThrow('disk full');
		phone.local.write = plain;
		expect(localFiles(phone)).toEqual({ 'n.md': 'mine' });
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine' });
	});
});

// PI1: a copy never replaces a file, whether it differs in case or is only known by its base.
test('PI1: a taken copy name gets the next free number', async () => {
	const deleted = copyOf('n', '.md', ' 2');
	const { phone, desktop } = await pair({ 'n.md': 'base', [deleted]: 'known by its base' });
	await write(desktop, 'n.md', 'theirs');
	await desktop.pass();
	await write(phone, 'n.md', 'mine');
	await write(phone, copyOf('N'), 'precious');
	await phone.local.moveToTrash(deleted);
	await phone.pass();
	const files = { 'n.md': 'theirs', [copyOf('N')]: 'precious', [copyOf('n', '.md', ' 3')]: 'mine' };
	expect(localFiles(phone)).toEqual(files);
	await expectConverged(phone, desktop, files);
});

test('PI1: a copy never replaces a file with exactly its name', async () => {
	const { phone, desktop } = await pair({ 'n.md': 'base' });
	await write(desktop, 'n.md', 'theirs');
	await write(phone, 'n.md', 'mine');
	await write(phone, copyOf('n'), 'precious');
	await desktop.pass();
	await phone.pass();
	await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'precious', [copyOf('n', '.md', ' 2')]: 'mine' });
});

// The pull classified the vault before it wrote the copy, so to that listing the copy's path is
// empty: a later change to it must neither overwrite the copy nor count it as deleted (PI1).
test.each(['a file', 'a tombstone'])('PI1: %s at the copy\'s name, later in the same pull, leaves the copy alone', async (what) => {
	const { phone, desktop } = await pair({ 'n.md': 'base' });
	await write(desktop, 'n.md', 'theirs');
	await desktop.pass();
	await write(desktop, copyOf('n'), 'another');
	await desktop.pass();
	if (what === 'a tombstone') {
		await desktop.local.moveToTrash(copyOf('n'));
		await desktop.pass();
	}
	await write(phone, 'n.md', 'mine');
	await phone.pass();
	const second = `${copyOf('n', '')} (conflict phone 2026-12-22 0905).md`;
	await expectConverged(phone, desktop, {
		'n.md': 'theirs',
		...(what === 'a file' ? { [copyOf('n')]: 'another', [second]: 'mine' } : { [copyOf('n')]: 'mine' }),
	});
});

// PAT6: whichever device syncs first, and also when the delete lands between a pull and its PUT.
test.each(['the delete syncs first', 'the edit syncs first', 'the delete lands before the PUT'])('PAT6: an edit beats a delete when %s', async (order) => {
	const { phone, desktop } = await pair({ 'k.md': 'k', 'n.md': 'base' });
	await desktop.local.moveToTrash('n.md');
	await write(phone, 'n.md', 'edited');
	if (order === 'the delete syncs first') await desktop.pass();
	await phone.pass(order === 'the delete lands before the PUT' ? hook(isPut, () => desktop.pass()) : real);
	expect(await serverPaths()).toEqual(['k.md', 'n.md']); // in that same pass
	await expectConverged(phone, desktop, { 'k.md': 'k', 'n.md': 'edited' });
	expect(phone.local.trashed).toEqual([]);
	expect([...phone.notices, ...desktop.notices]).toEqual([]);
});

// PI1: the edit lands after the pull looked at the vault, which still has the file as unchanged.
test.each(['deleted', 'edited'])('PI1: an edit made during the pull survives the file being %s elsewhere', async (how) => {
	const { phone, desktop } = await pair({ 'k.md': 'k', 'n.md': 'base' });
	if (how === 'deleted') await desktop.local.moveToTrash('n.md');
	else await write(desktop, 'n.md', 'theirs');
	await desktop.pass();
	await phone.pass(hook(isChanges, () => write(phone, 'n.md', 'mine')));
	expect(phone.local.trashed).toEqual([]);
	await expectConverged(phone, desktop, { 'k.md': 'k', ...(how === 'deleted' ? { 'n.md': 'mine' } : { 'n.md': 'theirs', [copyOf('n')]: 'mine' }) });
});

// Not an edit: a copy here would only repeat the version the server had already.
test('a file only touched during the pull is updated without a copy', async () => {
	const { phone, desktop } = await pair({ 'n.md': 'base' });
	await write(desktop, 'n.md', 'theirs');
	await desktop.pass();
	await phone.pass(hook(isChanges, () => write(phone, 'n.md', 'base')));
	await expectConverged(phone, desktop, { 'n.md': 'theirs' });
});

test('PAT14: a new file where another device deleted one is kept and pushed', async () => {
	const { phone, desktop } = await pair({ 'k.md': 'k' });
	await write(desktop, 't.md', 'old');
	await desktop.pass();
	await desktop.local.moveToTrash('t.md');
	await desktop.pass();
	await write(phone, 't.md', 'new');
	await phone.pass();
	await expectConverged(phone, desktop, { 'k.md': 'k', 't.md': 'new' });
	expect(phone.notices).toEqual([]);
});

// PAT12: the first link has saved its epoch by the time it stops, on the tombstone itself or on a
// failed request before it. Neither may make the file look like a new note in a later pass.
test.each(['the tombstone', 'a dropped download'])('PAT12: a first link stopped by %s keeps the file waiting, also after a restart', async (stop) => {
	const { desktop } = await pair({ 'a.md': 'a', 'k.md': 'k', 't.md': 'old' });
	await desktop.local.moveToTrash('t.md');
	await desktop.pass();
	const phone = deviceOn(syncd);
	await write(phone, 't.md', 'an old copy');
	await write(phone, 'mine.md', 'mine');
	if (stop === 'a dropped download') {
		await phone.pass((req) => (isBlob(req) ? Promise.reject(new Error('connection reset')) : real(req)), 1);
		expect(phone.notices.join()).toContain('unreachable');
	} else {
		await phone.pass();
	}
	expect(phone.saved()?.epoch).not.toBeNull();
	for (let i = 0; i < 4; i++) {
		if (i === 2) await phone.restart();
		phone.notices.length = 0;
		await phone.pass();
		expect(localFiles(phone)).toEqual({ 'a.md': 'a', 'k.md': 'k', 't.md': 'an old copy', 'mine.md': 'mine' });
		expect(await serverPaths()).toEqual(['a.md', 'k.md']);
		expect(phone.notices).toHaveLength(1);
		expect(phone.notices[0]).toContain('t.md was deleted on another device');
	}
	expect(phone.local.trashed).toEqual([]);
});

// PI6: neither the copy's new base nor the base an edit gives up may turn a held mass delete into
// an ordinary one.
test('PI6: deletes stay held in a pass that also resolves conflicts', async () => {
	const { phone, desktop } = await pair({ 'a.md': 'a', 'b.md': 'b', 'n.md': 'base', 't.md': 't' });
	await write(desktop, 'n.md', 'theirs');
	await desktop.local.moveToTrash('t.md');
	await desktop.pass();
	for (const p of ['a.md', 'b.md', 'n.md', 't.md']) await phone.local.moveToTrash(p);
	// The pass starts with every file missing; two come back, edited, while it runs.
	await phone.pass(hook(isChanges, async () => {
		await write(phone, 'n.md', 'mine');
		await write(phone, 't.md', 'mine too');
	}));
	expect(phone.asked.map((a) => a.paths)).toEqual([['a.md', 'b.md']]);
	expect(await serverPaths()).toEqual(['a.md', 'b.md', 'n.md', copyOf('n'), 't.md'].sort());
});

test('the engine is given the device name for its copies', async () => {
	const { phone: first, desktop } = await pair({ 'n.md': 'base' });
	const tablet = deviceOn(syncd, new MemoryVault(), 'my/tab:1');
	await tablet.pass();
	await write(first, 'n.md', 'theirs');
	await first.pass();
	await write(tablet, 'n.md', 'mine');
	await tablet.pass();
	await expectConverged(tablet, desktop, { 'n.md': 'theirs', 'n (conflict my-tab-1 2026-12-22 0905).md': 'mine' });
});

test('copyName follows the spec for every shape of name', () => {
	const at = new Date(2026, 0, 2, 3, 4);
	const label = '(conflict d 2026-01-02 0304)';
	const names: [string, number, string][] = [
		['n.md', 1, `n ${label}.md`],
		['n.md', 2, `n ${label} 2.md`],
		['a.b/c d/n.tar.gz', 3, `a.b/c d/n.tar ${label} 3.gz`],
		['README', 1, `README ${label}`],
		['a.b/README', 2, `a.b/README ${label} 2`],
	];
	for (const [path, n, want] of names) expect(copyName(path, 'd', at, n)).toBe(want);
	expect(copyName('n', '/\\:*?"<>|#^[]', at, 1)).toBe('n (conflict ------------- 2026-01-02 0304)');
	expect(copyName('n', "a.b-c_(d)!'&%", at, 1)).toBe("n (conflict a.b-c_(d)!'&% 2026-01-02 0304)");
});

test('copy names use local time, not UTC', () => {
	vi.stubEnv('TZ', 'Asia/Tokyo');
	try {
		expect(copyName('n.md', 'd', new Date('2026-12-22T20:30:00Z'), 1)).toBe('n (conflict d 2026-12-23 0530).md');
	} finally {
		vi.unstubAllEnvs();
	}
});

// PI1: typing Obsidian hasn't saved yet isn't in the file, so without saving it first the note looks
// unchanged and the typing depends on Obsidian's merge, which drops what doesn't fit.
describe('typing that is only in the editor', () => {
	test.each(['before the pass', 'during the download'])('PI1: is kept as a copy when the note changed elsewhere (typed %s)', async (when) => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await write(desktop, 'n.md', 'theirs');
		await desktop.pass();
		const type = () => Promise.resolve(phone.local.typing.set('n.md', 'typed'));
		if (when === 'before the pass') await type();
		await phone.pass(when === 'before the pass' ? real : hook(isBlob, type));
		// Typed before, it's seen before the comparison, so one pass is enough and nothing is "waiting".
		if (when === 'before the pass') expect(phone.notices).toEqual([savedAs('n.md', copyOf('n'))]);
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'typed', 'k.md': 'k' });
		expect(phone.local.typing.size).toBe(0);
	});

	test('PI1: survives a conflict that only the push finds', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		phone.local.typing.set('n.md', 'mine, typed on');
		await meet('push', phone, desktop);
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine, typed on', 'k.md': 'k' });
	});

	// Typed after the copy was made, so the copy lacks it and the overwrite must not go ahead.
	test('PI1: survives when typed while the copy is being saved', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await write(desktop, 'n.md', 'theirs');
		await write(phone, 'n.md', 'mine');
		await desktop.pass();
		const { local } = phone;
		const save = local.write.bind(local);
		local.write = async (path, data) => {
			if (path === copyOf('n')) local.typing.set('n.md', 'mine, typed on');
			await save(path, data);
		};
		await phone.pass();
		local.write = save;
		await expectConverged(phone, desktop, { 'n.md': 'theirs', [copyOf('n')]: 'mine', [copyOf('n', '.md', ' 2')]: 'mine, typed on', 'k.md': 'k' });
	});

	test('PI1: beats a delete from another device', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await desktop.local.moveToTrash('n.md');
		await desktop.pass();
		phone.local.typing.set('n.md', 'typed');
		await phone.pass();
		expect(phone.local.trashed).toEqual([]);
		await expectConverged(phone, desktop, { 'n.md': 'typed', 'k.md': 'k' });
	});

	test('PI1: beats a delete also when typed while the file is being compared', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await desktop.local.moveToTrash('n.md');
		await desktop.pass();
		const { local } = phone;
		const read = local.read.bind(local);
		await phone.pass(hook(isChanges, async () => {
			await write(phone, 'n.md', 'base'); // touched, so it's read again
			local.read = (path) => (local.typing.set('n.md', 'typed'), read(path));
		}));
		local.read = read;
		expect(local.trashed).toEqual([]);
		await expectConverged(phone, desktop, { 'n.md': 'typed', 'k.md': 'k' });
	});

	test('PI1: stops the overwrite if it cannot be saved', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await write(desktop, 'n.md', 'theirs');
		await desktop.pass();
		phone.local.saveEditors = () => Promise.reject(new Error('disk full'));
		await expect(phone.pass()).rejects.toThrow('disk full');
		expect(localFiles(phone)).toEqual({ 'n.md': 'base', 'k.md': 'k' });
	});

	// Saving on every pass would send half-typed notes long before the 2 s of quiet.
	test('is left alone when the note has no incoming change', async () => {
		const { phone, desktop } = await pair({ 'n.md': 'base', 'k.md': 'k' });
		await write(desktop, 'k.md', 'k2');
		await desktop.pass();
		await write(phone, 'n.md', 'saved');
		phone.local.typing.set('n.md', 'saved, typed on');
		phone.local.editorSaves = [];
		await phone.pass();
		await phone.pass();
		expect(new Set(phone.local.editorSaves)).toEqual(new Set(['k.md']));
		expect(phone.local.typing.get('n.md')).toBe('saved, typed on');
	});
});
