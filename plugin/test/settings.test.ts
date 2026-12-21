import { expect, test } from 'vitest';
import { SettingsStore, deviceNameError, serverUrlError } from '../src/settings';

test('server URL must be https', () => {
	expect(serverUrlError('https://host.tailnet.ts.net')).toBeNull();
	expect(serverUrlError('http://host.tailnet.ts.net')).not.toBeNull();
	expect(serverUrlError('host.tailnet.ts.net')).not.toBeNull();
	expect(serverUrlError('')).not.toBeNull();
});

// Device names follow api.md's X-Device-Id rule: 1–64 bytes of 0x21–0x7E.
test('device name follows the X-Device-Id rule', () => {
	expect(deviceNameError('laptop')).toBeNull();
	expect(deviceNameError('!~')).toBeNull();
	expect(deviceNameError('a'.repeat(64))).toBeNull();
	expect(deviceNameError('a'.repeat(65))).not.toBeNull();
	expect(deviceNameError('')).not.toBeNull();
	expect(deviceNameError('my laptop')).not.toBeNull();
	expect(deviceNameError('café')).not.toBeNull();
});

function storeWith(data: unknown, secrets: Record<string, string> = {}) {
	return new SettingsStore(
		{ loadData: () => Promise.resolve(data), saveData: () => Promise.resolve() },
		{ getSecret: (id) => secrets[id] ?? null },
	);
}

const empty = { serverUrl: '', deviceName: '', tokenSecret: '' };

test('data.json is narrowed from unknown', async () => {
	for (const raw of [null, undefined, 'x', [], { serverUrl: 1, deviceName: true, tokenSecret: {} }]) {
		const store = storeWith(raw);
		await store.load();
		expect(store.settings).toEqual(empty);
	}
	const store = storeWith({ serverUrl: 'https://h', deviceName: 'd', tokenSecret: 's', token: 'stray' });
	await store.load();
	expect(store.settings).toEqual({ serverUrl: 'https://h', deviceName: 'd', tokenSecret: 's' });
});

// validate only guards new input; data.json may hold anything, so connection() checks again.
test('no connection until all three settings are set and valid', async () => {
	const valid = { serverUrl: 'https://h', deviceName: 'd', tokenSecret: 's' };
	const cases: [unknown, Record<string, string>][] = [
		[valid, {}],
		[valid, { s: '' }],
		[{ ...valid, tokenSecret: '' }, { s: 't' }],
		[{ ...valid, serverUrl: 'http://h' }, { s: 't' }],
		[{ ...valid, deviceName: 'a b' }, { s: 't' }],
	];
	for (const [data, secrets] of cases) {
		const store = storeWith(data, secrets);
		await store.load();
		expect(store.connection()).toBeNull();
	}
	const store = storeWith(valid, { s: 't' });
	await store.load();
	expect(store.connection()).toEqual({ serverUrl: 'https://h', deviceName: 'd', token: 't' });
});
