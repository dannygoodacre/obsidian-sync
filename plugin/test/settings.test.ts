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

function storeWith(data: unknown, token: string | null) {
	return new SettingsStore(
		{ loadData: () => Promise.resolve(data), saveData: () => Promise.resolve() },
		{ getSecret: () => token, setSecret: () => undefined },
	);
}

test('data.json is narrowed from unknown', async () => {
	for (const raw of [null, undefined, 'x', [], { serverUrl: 1, deviceName: true }]) {
		const store = storeWith(raw, null);
		await store.load();
		expect(store.settings).toEqual({ serverUrl: '', deviceName: '' });
	}
	const store = storeWith({ serverUrl: 'https://h', deviceName: 'd', token: 'stray' }, null);
	await store.load();
	expect(store.settings).toEqual({ serverUrl: 'https://h', deviceName: 'd' });
});

test('no connection until all three settings are set and valid', async () => {
	const valid = { serverUrl: 'https://h', deviceName: 'd' };
	const cases: [unknown, string | null][] = [
		[valid, null],
		[valid, ''],
		[{ ...valid, serverUrl: 'http://h' }, 't'],
		[{ ...valid, deviceName: 'a b' }, 't'],
	];
	for (const [data, token] of cases) {
		const store = storeWith(data, token);
		await store.load();
		expect(store.connection()).toBeNull();
	}
	const store = storeWith(valid, 't');
	await store.load();
	expect(store.connection()).toEqual({ ...valid, token: 't' });
});
