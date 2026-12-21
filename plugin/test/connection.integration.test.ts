import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { describeConnection, testConnection } from '../src/api';
import { SettingsStore, TOKEN_ID } from '../src/settings';
import { fetchTransport, startSyncd, type Syncd } from './syncd';

const origin = 'https://syncd.test';
let syncd: Syncd;

beforeAll(async () => {
	syncd = await startSyncd();
}, 120_000);

afterAll(async () => {
	await syncd?.stop();
});

// PAT1: Test connection succeeds with valid settings, so a correctly configured device can sync.
test('PAT1: valid settings connect', async () => {
	const result = await testConnection(fetchTransport(origin, syncd.url), {
		serverUrl: origin,
		deviceName: 'laptop',
		token: syncd.token,
	});
	expect(result).toEqual({ ok: true });
	expect(describeConnection(result)).toBe('Connected to syncd.');
});

// PAT1: a wrong token is reported as 401 at the changes step without showing the token, so the
// user knows what to fix and a notice never leaks a secret (PI4).
test('PAT1: a wrong token reports 401 without the token', async () => {
	const wrong = 'f'.repeat(64);
	const result = await testConnection(fetchTransport(origin, syncd.url), {
		serverUrl: origin,
		deviceName: 'laptop',
		token: wrong,
	});
	expect(result).toMatchObject({ ok: false, step: 'changes', error: { kind: 'status', status: 401 } });
	const message = describeConnection(result);
	expect(message).toContain('401');
	expect(message).not.toContain(wrong);
	expect(message).not.toContain(syncd.token);
});

test('an unreachable server fails at the health check', async () => {
	const result = await testConnection(fetchTransport(origin, 'http://127.0.0.1:1'), {
		serverUrl: origin,
		deviceName: 'laptop',
		token: syncd.token,
	});
	expect(result).toMatchObject({ ok: false, step: 'healthz', error: { kind: 'unreachable' } });
	expect(describeConnection(result)).toContain('unreachable');
});

// PI4: the token lives only in secret storage, so after saving every setting and running Test
// connection with the right and a wrong token, it's in neither data.json nor the console.
test('PI4: the token never reaches data.json or the console', async () => {
	let saved: unknown;
	const secrets = new Map<string, string>();
	const store = new SettingsStore(
		{ loadData: () => Promise.resolve(saved), saveData: (d) => Promise.resolve(void (saved = structuredClone(d))) },
		{ getSecret: (id) => secrets.get(id) ?? null, setSecret: (id, s) => void secrets.set(id, s) },
	);
	const logged: unknown[][] = [];
	for (const level of ['log', 'debug', 'info', 'warn', 'error'] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
	}
	try {
		await store.load();
		await store.update({ serverUrl: origin, deviceName: 'laptop' });
		const wrong = 'e'.repeat(64);
		for (const token of [syncd.token, wrong]) {
			store.setToken(token);
			const conn = store.connection();
			expect(conn).not.toBeNull();
			if (!conn) return;
			const message = describeConnection(await testConnection(fetchTransport(origin, syncd.url), conn));
			console.log(message); // as a Notice would show it
			await store.load();
			for (const leaked of [JSON.stringify(saved), JSON.stringify(logged), message]) {
				expect(leaked).not.toContain(syncd.token);
				expect(leaked).not.toContain(wrong);
			}
		}
		expect(secrets.get(TOKEN_ID)).toBe(wrong);
		expect(saved).toEqual({ serverUrl: origin, deviceName: 'laptop' });
	} finally {
		vi.restoreAllMocks();
	}
});
