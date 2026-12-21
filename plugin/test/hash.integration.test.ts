import { afterAll, beforeAll, expect, test } from 'vitest';
import { sha256Hex } from '../src/sync/hash';
import { startSyncd, type Syncd } from './syncd';

let syncd: Syncd;

beforeAll(async () => {
	syncd = await startSyncd();
}, 120_000);

afterAll(async () => {
	await syncd?.stop();
});

// The engine compares its hashes with the server's as strings (bases, If-Match, current_hash),
// so they must be byte-for-byte the same format. The binary file has bytes that aren't UTF-8,
// which a text read would have mangled.
test.each([
	['note.md', new TextEncoder().encode('# Hi\ncafé ✓\n')],
	['image.bin', new Uint8Array([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0x0a, 0x0d])],
	['empty.md', new Uint8Array(0)],
])('the plugin hash of %s equals the server ETag', async (path, data) => {
	const res = await fetch(`${syncd.url}/v1/files/${path}`, {
		method: 'PUT',
		headers: { Authorization: `Bearer ${syncd.token}`, 'X-Device-Id': 'laptop', 'If-None-Match': '*' },
		body: data,
	});
	expect(res.status).toBe(201);
	const body = (await res.json()) as { hash?: unknown };
	const ours = await sha256Hex(data.slice().buffer);
	expect(res.headers.get('ETag')).toBe(`"${ours}"`);
	expect(body.hash).toBe(ours);
});
