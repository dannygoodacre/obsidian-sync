// Builds syncd from server/ and runs it on a free port with a temp DB and a random token, for
// integration tests. The requests are real: only the transport differs from Obsidian.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Transport } from '../src/api';

export interface Syncd {
	url: string;
	token: string;
	stop(): Promise<void>;
}

const serverDir = fileURLToPath(new URL('../../server', import.meta.url));

export async function startSyncd(env: Record<string, string> = {}): Promise<Syncd> {
	const dir = mkdtempSync(join(tmpdir(), 'syncd-test-'));
	const bin = join(dir, 'syncd');
	execFileSync('go', ['build', '-o', bin, './cmd/syncd'], { cwd: serverDir, stdio: 'inherit' });

	const token = randomBytes(32).toString('hex');
	const proc = spawn(bin, [], {
		env: { ...process.env, SYNC_ADDR: '127.0.0.1:0', SYNC_DB: join(dir, 'vault.db'), SYNC_TOKEN: token, ...env },
		stdio: ['ignore', 'ignore', 'pipe'],
	});
	const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));

	// Port 0 picks a free port; the "syncd started" log line says which.
	const addr = await new Promise<string>((resolve, reject) => {
		let log = '';
		proc.stderr.setEncoding('utf8');
		proc.stderr.on('data', (chunk: string) => {
			log += chunk;
			const m = /msg="syncd started" addr=(\S+)/.exec(log);
			if (m?.[1]) resolve(m[1]);
		});
		proc.once('exit', (code) => reject(new Error(`syncd exited (${code}) before starting:\n${log}`)));
	});
	const url = `http://${addr}`;

	for (let i = 0; ; i++) {
		const ok = await fetch(`${url}/healthz`).then((r) => r.ok, () => false);
		if (ok) break;
		if (i >= 50) throw new Error('syncd never became healthy');
		await new Promise((r) => setTimeout(r, 100));
	}

	return {
		url,
		token,
		async stop() {
			proc.kill('SIGTERM');
			await exited;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

// Node's fetch, sending https://<origin> to syncd's local http address, as `tailscale serve`
// does in production.
export function fetchTransport(origin: string, target: string): Transport {
	return async (req) => {
		const res = await fetch(req.url.replace(origin, target), { method: req.method, headers: req.headers, body: req.body });
		return { status: res.status, body: await res.arrayBuffer() };
	};
}
