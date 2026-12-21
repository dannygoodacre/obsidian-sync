import { expect, test } from 'vitest';
import { Passes } from '../src/sync/pull';

// PI3: two passes at once could both write the same file and save cursors out of order. A
// trigger during a pass runs exactly one more pass after it, never alongside it, and a failing
// pass doesn't stop the one queued behind it.
test('PI3: passes never overlap, and triggers during a pass run one more after it', async () => {
	let running = 0;
	let most = 0;
	let runs = 0;
	const errors: unknown[] = [];
	const passes = new Passes(async () => {
		runs++;
		most = Math.max(most, ++running);
		await new Promise((r) => setTimeout(r, 10));
		running--;
		if (runs === 1) throw new Error('first fails');
	}, (e) => errors.push(e));

	const first = passes.run();
	const during = [passes.run(), passes.run(), passes.run()];
	await Promise.all([first, ...during]);
	expect(runs).toBe(2);
	expect(most).toBe(1);
	expect(errors).toHaveLength(1);

	await passes.run(); // idle again: a new trigger starts a new pass
	expect(runs).toBe(3);
});
