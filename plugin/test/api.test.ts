import { expect, test } from 'vitest';
import { ApiClient, describeConnection, testConnection, type HttpResponse, type Transport } from '../src/api';

const conn = { serverUrl: 'https://h/', deviceName: 'laptop', token: 't'.repeat(64) };
const epoch = '3f1c9a47be0d4e2a8c5b6d7e90a1f2b3';
const hash = 'a'.repeat(64);
const page = { changes: [{ path: 'n.md', hash, seq: 1 }, { path: 'd.md', hash: null, seq: 2 }], next: 2, more: false, epoch };

// Canned responses per path, standing in for the network only: the shape checks are the code under test.
function canned(routes: Record<string, HttpResponse>): Transport {
	return (req) => {
		const r = routes[new URL(req.url).pathname];
		return r ? Promise.resolve(r) : Promise.reject(new Error('no route'));
	};
}
const res = (status: number, text: string): HttpResponse => ({ status, body: new TextEncoder().encode(text).buffer });
const json = (status: number, body: unknown): HttpResponse => res(status, JSON.stringify(body));
const okHealth = res(200, 'ok');

test('a valid /v1/changes page is returned typed', async () => {
	const client = new ApiClient(canned({ '/v1/changes': json(200, page) }), conn);
	expect(await client.changes(0)).toEqual({ ok: true, value: page });
});

test('/v1/changes sends auth and device headers; /healthz sends neither', async () => {
	const seen: Record<string, Record<string, string>> = {};
	const transport: Transport = (req) => {
		seen[new URL(req.url).pathname] = req.headers;
		return Promise.resolve(req.url.endsWith('/healthz') ? okHealth : json(200, page));
	};
	expect(await testConnection(transport, conn)).toEqual({ ok: true });
	expect(seen['/healthz']).toEqual({});
	expect(seen['/v1/changes']).toEqual({ Authorization: `Bearer ${conn.token}`, 'X-Device-Id': 'laptop' });
});

test('a /v1/changes body without epoch means the server is too old', async () => {
	const { epoch: _, ...old } = page;
	const result = await testConnection(canned({ '/healthz': okHealth, '/v1/changes': json(200, old) }), conn);
	expect(result).toEqual({ ok: false, step: 'changes', error: { kind: 'too_old' } });
	expect(describeConnection(result)).toContain('server too old: needs 0.2.0 or later');
});

test('malformed /v1/changes bodies are rejected', async () => {
	const bad: unknown[] = [
		null,
		[],
		'nope',
		{ ...page, epoch: 5 },
		{ ...page, epoch: 'ABC' },
		{ ...page, next: '2' },
		{ ...page, next: -1 },
		{ ...page, more: 'false' },
		{ ...page, changes: {} },
		{ ...page, changes: [{ path: 'n.md', hash, seq: '1' }] },
		{ ...page, changes: [{ path: 1, hash, seq: 1 }] },
		{ ...page, changes: [{ path: 'n.md', hash: 'xyz', seq: 1 }] },
		{ ...page, changes: [{ path: 'n.md', seq: 1 }] },
		{ changes: [], more: false, epoch },
	];
	for (const body of bad) {
		const client = new ApiClient(canned({ '/v1/changes': json(200, body) }), conn);
		expect(await client.changes(0), JSON.stringify(body)).toMatchObject({ ok: false, error: { kind: 'malformed' } });
	}
	const notJson = new ApiClient(canned({ '/v1/changes': res(200, '{') }), conn);
	expect(await notJson.changes(0)).toMatchObject({ ok: false, error: { kind: 'malformed' } });
});

test('malformed /healthz responses are rejected', async () => {
	for (const r of [res(200, 'nope'), res(503, 'down'), json(503, { error: 1, message: 'x' })]) {
		const client = new ApiClient(canned({ '/healthz': r }), conn);
		expect(await client.healthz()).toMatchObject({ ok: false, error: { kind: 'malformed', status: r.status } });
	}
});

test('error bodies are parsed into a typed status error', async () => {
	const down = json(503, { error: 'unavailable', message: 'db down' });
	const result = await testConnection(canned({ '/healthz': down }), conn);
	expect(result).toEqual({
		ok: false,
		step: 'healthz',
		error: { kind: 'status', status: 503, code: 'unavailable', message: 'db down' },
	});
	expect(describeConnection(result)).toBe('Health check failed: HTTP 503 unavailable: db down');
});

test('a missing error field in a 401 body is malformed', async () => {
	const client = new ApiClient(canned({ '/v1/changes': json(401, { message: 'no' }) }), conn);
	expect(await client.changes(0)).toMatchObject({ ok: false, error: { kind: 'malformed', status: 401 } });
});
