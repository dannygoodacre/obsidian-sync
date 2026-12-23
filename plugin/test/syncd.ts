// Builds syncd from server/ and runs it on a free port with a temp DB and a random token, for
// integration tests. The requests are real: only the transport differs from Obsidian.

import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { Transport } from '../src/api';

export interface Syncd {
	url: string;
	token: string;
	stop(): Promise<void>;
	backup(): void;
	// The README's restore: stop, put the backup back, give it a new epoch, start. `sql` can leave that out.
	restore(sql?: string | null): Promise<void>;
}

const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
export const NEW_EPOCH = /"(UPDATE meta SET epoch = [^"]+)"/.exec(readme)?.[1] ?? '';

const serverDir = fileURLToPath(new URL('../../server', import.meta.url));

export async function startSyncd(env: Record<string, string> = {}): Promise<Syncd> {
	const dir = mkdtempSync(join(tmpdir(), 'syncd-test-'));
	const bin = join(dir, 'syncd');
	execFileSync('go', ['build', '-o', bin, './cmd/syncd'], { cwd: serverDir, stdio: 'inherit' });

	const token = randomBytes(32).toString('hex');
	const db = join(dir, 'vault.db');
	const saved = join(dir, 'backup.db');
	const sql = (file: string, statement: string) => {
		const conn = new DatabaseSync(file);
		conn.exec(statement);
		conn.close();
	};
	let running = await launch(bin, { ...process.env, SYNC_ADDR: '127.0.0.1:0', SYNC_DB: db, SYNC_TOKEN: token, ...env });
	const syncd: Syncd = {
		url: running.url,
		token,
		async stop() {
			await running.stop();
			rmSync(dir, { recursive: true, force: true });
		},
		backup: () => sql(db, `VACUUM INTO '${saved}'`),
		async restore(statement = NEW_EPOCH) {
			await running.stop();
			copyFileSync(saved, db);
			for (const extra of ['-wal', '-shm']) rmSync(db + extra, { force: true });
			if (statement !== null) sql(db, statement);
			running = await launch(bin, { ...process.env, SYNC_ADDR: '127.0.0.1:0', SYNC_DB: db, SYNC_TOKEN: token, ...env });
			syncd.url = running.url;
		},
	};
	return syncd;
}

async function launch(bin: string, env: NodeJS.ProcessEnv): Promise<{ url: string; stop(): Promise<void> }> {
	const proc = spawn(bin, [], {
		env,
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
		async stop() {
			proc.kill('SIGTERM');
			await exited;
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
