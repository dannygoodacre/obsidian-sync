import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { describeConnection, testConnection } from '../src/api';
import { SettingsStore } from '../src/settings';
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

// PI4: data.json holds only the name of the secret, never the token, so it can't leak through
// synced or backed-up plugin data; and neither Test connection nor its message logs the token,
// with the right token or a wrong one.
test('PI4: data.json holds the secret name, never the token, nor does the console', async () => {
	let saved: unknown;
	const secrets = new Map<string, string>();
	const store = new SettingsStore(
		{ loadData: () => Promise.resolve(saved), saveData: (d) => Promise.resolve(void (saved = structuredClone(d))) },
		{ getSecret: (id) => secrets.get(id) ?? null },
	);
	const logged: unknown[][] = [];
	for (const level of ['log', 'debug', 'info', 'warn', 'error'] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args));
	}
	try {
		await store.load();
		const wrong = 'e'.repeat(64);
		for (const [token, ok] of [[syncd.token, true], [wrong, false]] as const) {
			// What Obsidian's secret UI does: create the secret, then the control saves its name.
			secrets.set('syncd-token', token);
			await store.update({ serverUrl: origin, deviceName: 'laptop', tokenSecret: 'syncd-token' });
			expect(saved).toEqual({ serverUrl: origin, deviceName: 'laptop', tokenSecret: 'syncd-token' });
			await store.load();
			const conn = store.connection();
			expect(conn?.token).toBe(token);
			if (!conn) return;
			const result = await testConnection(fetchTransport(origin, syncd.url), conn);
			expect(result.ok).toBe(ok);
			const message = describeConnection(result);
			console.log(message); // as a Notice would show it
			for (const leaked of [JSON.stringify(saved), JSON.stringify(logged), message]) {
				expect(leaked).not.toContain(syncd.token);
				expect(leaked).not.toContain(wrong);
			}
		}
	} finally {
		vi.restoreAllMocks();
	}
});
