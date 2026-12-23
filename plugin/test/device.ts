// A simulated device for integration tests: an in-memory vault, its data.json behind the real
// StateStore, and whole sync passes against a real syncd.

import { ApiClient, type Transport } from '../src/api';
import { DataFile } from '../src/data';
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
	const start = () => {
		const asked: { paths: string[]; sent: number; answer: (a: Answer) => Promise<void> }[] = [];
		const passesAsked = { count: 0 };
		return {
			store: new StateStore(new DataFile({ loadData: () => Promise.resolve(raw.saved), saveData: (d) => Promise.resolve(void (raw.saved = structuredClone(d))) }), () => undefined),
			asked, // each dialog shown, with a way to answer it
			passesAsked, // how often an answer triggered a pass; tests run that pass themselves
			massDelete: new MassDelete(
				(paths, sent) =>
					new Promise((resolve) => {
						asked.push({ paths, sent, answer: (a) => (resolve(a), new Promise((r) => setTimeout(r, 0))) });
					}),
				() => passesAsked.count++,
			),
		};
	};
	const dev = {
		local,
		notices,
		...start(),
		// What a restart would load: only what was saved counts (PI2).
		saved: () => parseState((raw.saved as { sync?: unknown } | undefined)?.sync),
		restart: async () => {
			Object.assign(dev, start());
			await dev.store.load();
		},
		transport: fetchTransport(origin, syncd.url), // what `passes` uses
		// As the plugin runs them, with each problem noticed once; `pass` notices every one.
		passes: new Passes((run): Promise<boolean> => dev.pass(dev.transport, undefined, run), (m) => notices.push(m)),
		pass: (transport: Transport = fetchTransport(origin, syncd.url), limit?: number, run: Partial<Run> = {}): Promise<boolean> =>
			syncPass({
				manual: false,
				problem: (m) => notices.push(m),
				...run,
				api: new ApiClient(transport, { serverUrl: origin, deviceName: name, token: syncd.token }),
				vault: new NfcVault(local),
				store: dev.store,
				notify: (m) => notices.push(m),
				device: name,
				limit,
				massDelete: dev.massDelete,
			}),
	};
	return dev;
}
