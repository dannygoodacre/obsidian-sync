import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Passes, PathTimers, type Run } from '../src/sync/passes';

const sleep = () => new Promise((r) => setTimeout(r, 10));

// PI3: two passes at once could both write the same file and save cursors out of order. A
// trigger during a pass runs exactly one more pass after it, never alongside it, and a failing
// pass doesn't stop the one queued behind it.
test('PI3: passes never overlap, and triggers during a pass run one more after it', async () => {
	let running = 0;
	let most = 0;
	let runs = 0;
	const notices: string[] = [];
	const passes = new Passes(async () => {
		runs++;
		most = Math.max(most, ++running);
		await sleep();
		running--;
		if (runs === 1) throw new Error('first fails');
		return true;
	}, (m) => notices.push(m));

	const first = passes.run();
	const during = [passes.run(), passes.run(), passes.run()];
	await Promise.all([first, ...during]);
	expect(runs).toBe(2);
	expect(most).toBe(1);
	expect(notices).toEqual(['Syncd: sync failed: first fails']);

	await passes.run(); // idle again: a new trigger starts a new pass
	expect(runs).toBe(3);
});

// Otherwise pressing "Sync now" while the minute's pass runs would retry and report nothing.
test('PI3: "Sync now" during a pass makes the one after it manual, whatever else triggers it', async () => {
	const manual: boolean[] = [];
	const passes = new Passes(async (run) => {
		manual.push(run.manual);
		await sleep();
		return true;
	}, () => undefined);
	await Promise.all([passes.run(), passes.run(true), passes.run()]);
	await passes.run();
	expect(manual).toEqual([false, true, false]);
});

describe('problems', () => {
	const notices: string[] = [];
	let next: (run: Run) => boolean;
	let passes: Passes;

	beforeEach(() => {
		notices.length = 0;
		// eslint-disable-next-line @typescript-eslint/require-await -- async so that a throw rejects, as syncPass's does
		passes = new Passes(async (run) => next(run), (m) => notices.push(m));
	});

	const hits = (message: string, same?: string) => (run: Run) => (run.problem(message, same), false);
	const heard = async (pass: typeof next, manual = false) => {
		next = pass;
		notices.length = 0;
		await passes.run(manual);
		return [...notices];
	};

	test('are noticed once, until they change or a pass succeeds; "Sync now" always notices', async () => {
		expect(await heard(hits('a'))).toEqual(['a']);
		expect(await heard(hits('a'))).toEqual([]);
		expect(await heard(hits('a'), true)).toEqual(['a']);
		expect(await heard(hits('a'))).toEqual([]);
		expect(await heard(hits('b'))).toEqual(['b']);
		expect(await heard(hits('a'))).toEqual(['a']);
		expect(await heard(() => true)).toEqual([]);
		expect(await heard(hits('a'))).toEqual(['a']);
		expect(await heard(() => { throw new Error('x'); })).toEqual(['Syncd: sync failed: x']);
		expect(await heard(() => { throw new Error('x'); })).toEqual([]);
	});

	test('are the same problem when only the detail differs', async () => {
		expect(await heard(hits('no DNS', 'unreachable'))).toEqual(['no DNS']);
		expect(await heard(hits('timed out', 'unreachable'))).toEqual([]);
		expect([...passes.problems.values()]).toEqual(['timed out']); // the status view has the latest
	});

	test('a pass that stops with nothing to report neither succeeds nor clears the problem', async () => {
		await heard(hits('a'));
		await heard(() => false);
		expect(passes.lastSuccess).toBeNull();
		expect(await heard(hits('a'))).toEqual([]);
	});

	test('a pass that got to the end but left a file is not a success', async () => {
		await heard((run) => (run.problem('n.md is waiting'), true));
		expect(passes.lastSuccess).toBeNull();
		await heard(() => true);
		expect(passes.lastSuccess).toBeInstanceOf(Date);
		expect(passes.problems.size).toBe(0);
	});
});

describe('PathTimers', () => {
	beforeEach(() => {
		vi.stubGlobal('window', globalThis);
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	test('fires 2 s after the last event for a path, each path on its own', () => {
		const sync = vi.fn();
		const timers = new PathTimers(sync);
		timers.changed('a.md');
		vi.advanceTimersByTime(1500);
		timers.changed('a.md');
		timers.changed('b.md');
		vi.advanceTimersByTime(1000);
		timers.changed('b.md');
		vi.advanceTimersByTime(999);
		expect(sync).toHaveBeenCalledTimes(0);
		vi.advanceTimersByTime(1);
		expect(sync).toHaveBeenCalledTimes(1); // a.md
		vi.advanceTimersByTime(999);
		expect(sync).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(1);
		expect(sync).toHaveBeenCalledTimes(2); // b.md
		vi.advanceTimersByTime(60_000);
		expect(sync).toHaveBeenCalledTimes(2);
	});

	test('stop cancels every timer', () => {
		const sync = vi.fn();
		const timers = new PathTimers(sync);
		timers.changed('a.md');
		timers.changed('b.md');
		timers.stop();
		vi.advanceTimersByTime(60_000);
		expect(sync).not.toHaveBeenCalled();
	});
});
