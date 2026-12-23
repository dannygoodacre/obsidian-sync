// A simulated device for integration tests: an in-memory vault, its data.json behind the real
// StateStore, and whole sync passes against a real syncd.

import { ApiClient, type Transport } from '../src/api';
import { DataFile } from '../src/data';
import { COMBINE_WAITING, Combine, type CombineQuestion } from '../src/sync/combine';
import { DeletedElsewhere, type Choice } from '../src/sync/deleted-elsewhere';
import { MassDelete, type Answer } from '../src/sync/mass-delete';
import { NfcVault } from '../src/sync/nfc';
import { Passes, type Run } from '../src/sync/passes';
import { syncPass } from '../src/sync/push';
import { StateStore, parseState } from '../src/sync/state';
import { MemoryVault } from './memory-vault';
import { fetchTransport, type Syncd } from './syncd';

export const origin = 'https://syncd.test';

export function deviceOn(syncd: Syncd, local = new MemoryVault(), name = 'phone') {
	const raw = { saved: undefined as unknown };
	const notices: string[] = [];
	const summaries: string[] = []; // the notice at the end of combining, which every first link has
	const notify = (m: string) => (m.startsWith('Syncd: combining finished') ? summaries : notices).push(m);
	const later = () => new Promise((r) => setTimeout(r, 0));
	const start = () => {
		const asked: { paths: string[]; sent: number; answer: (a: Answer) => Promise<void> }[] = [];
		const combineAsked: { question: CombineQuestion; answer: (yes: boolean) => Promise<unknown> }[] = [];
		const elsewhereAsked: { paths: string[]; answer: (choices: Record<string, Choice>) => Promise<unknown> }[] = [];
		const passesAsked = { count: 0 };
		return {
			store: new StateStore(new DataFile({ loadData: () => Promise.resolve(raw.saved), saveData: (d) => Promise.resolve(void (raw.saved = structuredClone(d))) }), () => undefined),
			asked, // each dialog shown, with a way to answer it
			passesAsked, // how often an answer triggered a pass; tests run that pass themselves
			combineAsked,
			elsewhereAsked,
			deletedElsewhere: new DeletedElsewhere(
				(paths) =>
					new Promise((resolve) => {
						elsewhereAsked.push({ paths, answer: (choices) => (resolve(new Map(Object.entries(choices))), later()) });
					}),
				() => passesAsked.count++,
			),
			combine: new Combine(
				(question) =>
					new Promise((resolve) => {
						combineAsked.push({ question, answer: (yes) => (resolve(yes), later()) });
					}),
				() => passesAsked.count++,
			),
			massDelete: new MassDelete(
				(paths, sent) =>
					new Promise((resolve) => {
						asked.push({ paths, sent, answer: async (a) => (resolve(a), void (await later())) });
					}),
				() => passesAsked.count++,
			),
		};
	};
	const dev = {
		agree: true, // answers the combine question with yes and runs the pass again; tests about it turn this off
		local,
		notices,
		summaries,
		...start(),
		// What a restart would load: only what was saved counts (PI2).
		saved: () => parseState((raw.saved as { sync?: unknown } | undefined)?.sync),
		load: (data: unknown) => void (raw.saved = structuredClone(data)), // what the next restart finds in data.json
		restart: async () => {
			Object.assign(dev, start());
			await dev.store.load();
		},
		transport: ((req) => fetchTransport(origin, syncd.url)(req)) as Transport, // what `passes` uses
		// As the plugin runs them, with each problem noticed once; `pass` notices every one.
		passes: new Passes((run): Promise<boolean> => dev.pass(dev.transport, undefined, run), (m) => notices.push(m)),
		pass: async (transport: Transport = fetchTransport(origin, syncd.url), limit?: number, run: Partial<Run> = {}): Promise<boolean> => {
			const asked = dev.combineAsked.length;
			const done = await dev.once(transport, limit, run);
			if (!dev.agree || dev.combineAsked.length === asked) return done;
			dev.passesAsked.count--; // this helper runs that pass
			const waiting = notices.indexOf(COMBINE_WAITING);
			if (waiting >= 0) notices.splice(waiting, 1);
			await dev.combineAsked[asked]?.answer(true);
			return dev.once(transport, limit, run);
		},
		once: (transport: Transport, limit?: number, run: Partial<Run> = {}): Promise<boolean> =>
			syncPass({
				manual: false,
				problem: (m) => notices.push(m),
				...run,
				api: new ApiClient(transport, { serverUrl: origin, deviceName: name, token: syncd.token }),
				vault: new NfcVault(local),
				store: dev.store,
				notify,
				device: name,
				limit,
				massDelete: dev.massDelete,
				combine: dev.combine,
				deletedElsewhere: dev.deletedElsewhere,
			}),
	};
	return dev;
}
