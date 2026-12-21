// Typed client for api.md. It imports nothing from Obsidian: requests go through a Transport,
// which is requestUrl inside Obsidian and Node's fetch in the integration tests.

export interface HttpRequest {
	url: string;
	method: 'GET';
	headers: Record<string, string>;
}

export interface HttpResponse {
	status: number;
	text: string;
}

// Rejects only when no response arrived (DNS, refused connection, TLS); any status resolves.
export type Transport = (request: HttpRequest) => Promise<HttpResponse>;

export interface Connection {
	serverUrl: string;
	deviceName: string;
	token: string;
}

export interface Change {
	path: string;
	hash: string | null;
	seq: number;
}

export interface ChangesPage {
	changes: Change[];
	next: number;
	more: boolean;
	epoch: string;
}

export type ApiError =
	| { kind: 'unreachable'; detail: string }
	| { kind: 'status'; status: number; code: string; message: string }
	| { kind: 'malformed'; status: number; detail: string }
	| { kind: 'too_old' };

export type Result<T> = { ok: true; value: T } | { ok: false; error: ApiError };

export const HASH = /^[0-9a-f]{64}$/;
export const EPOCH = /^[0-9a-f]{32}$/;

export function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isSeq(v: unknown): v is number {
	return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function isChange(v: unknown): v is Change {
	return (
		isRecord(v) &&
		typeof v.path === 'string' &&
		(v.hash === null || (typeof v.hash === 'string' && HASH.test(v.hash))) &&
		isSeq(v.seq)
	);
}

function isChangesPage(v: unknown): v is ChangesPage {
	return (
		isRecord(v) &&
		Array.isArray(v.changes) &&
		v.changes.every(isChange) &&
		isSeq(v.next) &&
		typeof v.more === 'boolean' &&
		typeof v.epoch === 'string' &&
		EPOCH.test(v.epoch)
	);
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

// Every 4xx/5xx carries api.md's error body; anything else is malformed, with the status kept
// so the user still sees what came back (a proxy's 502 page, say).
function errorResult(res: HttpResponse): { ok: false; error: ApiError } {
	const body = parseJson(res.text);
	if (isRecord(body) && typeof body.error === 'string' && typeof body.message === 'string') {
		return { ok: false, error: { kind: 'status', status: res.status, code: body.error, message: body.message } };
	}
	return { ok: false, error: { kind: 'malformed', status: res.status, detail: 'error body is not {error, message}' } };
}

export class ApiClient {
	private readonly base: string;

	constructor(
		private readonly transport: Transport,
		private readonly conn: Connection,
	) {
		this.base = conn.serverUrl.replace(/\/+$/, '');
	}

	private async send(path: string, auth: boolean): Promise<Result<HttpResponse>> {
		const headers: Record<string, string> = auth
			? { Authorization: `Bearer ${this.conn.token}`, 'X-Device-Id': this.conn.deviceName }
			: {};
		try {
			return { ok: true, value: await this.transport({ url: this.base + path, method: 'GET', headers }) };
		} catch (e) {
			return { ok: false, error: { kind: 'unreachable', detail: e instanceof Error ? e.message : String(e) } };
		}
	}

	async healthz(): Promise<Result<null>> {
		const sent = await this.send('/healthz', false);
		if (!sent.ok) return sent;
		const res = sent.value;
		if (res.status !== 200) return errorResult(res);
		if (res.text !== 'ok') return { ok: false, error: { kind: 'malformed', status: 200, detail: 'body is not "ok"' } };
		return { ok: true, value: null };
	}

	async changes(since: number, limit?: number): Promise<Result<ChangesPage>> {
		const query = `since=${since}` + (limit === undefined ? '' : `&limit=${limit}`);
		const sent = await this.send(`/v1/changes?${query}`, true);
		if (!sent.ok) return sent;
		const res = sent.value;
		if (res.status !== 200) return errorResult(res);
		const body = parseJson(res.text);
		// Servers before 0.2.0 answer without an epoch; saying so beats "malformed".
		if (isRecord(body) && !('epoch' in body)) return { ok: false, error: { kind: 'too_old' } };
		if (!isChangesPage(body)) {
			return { ok: false, error: { kind: 'malformed', status: 200, detail: 'unexpected /v1/changes body' } };
		}
		return { ok: true, value: body };
	}
}

export type ConnectionResult = { ok: true } | { ok: false; step: 'healthz' | 'changes'; error: ApiError };

export async function testConnection(transport: Transport, conn: Connection): Promise<ConnectionResult> {
	const client = new ApiClient(transport, conn);
	const health = await client.healthz();
	if (!health.ok) return { ok: false, step: 'healthz', error: health.error };
	const changes = await client.changes(0, 1);
	if (!changes.ok) return { ok: false, step: 'changes', error: changes.error };
	return { ok: true };
}

// Built only from the step, status and the server's own words, never from the Connection, so
// the token can't leak into a notice (PI4).
export function describeConnection(result: ConnectionResult): string {
	if (result.ok) return 'Connected to syncd.';
	const step = result.step === 'healthz' ? 'Health check' : 'Changes check';
	const e = result.error;
	switch (e.kind) {
		case 'unreachable':
			return `${step} failed: server unreachable (${e.detail}).`;
		case 'status':
			if (e.status === 401) return `${step} failed: 401 unauthorized, check the token.`;
			return `${step} failed: HTTP ${e.status} ${e.code}: ${e.message}`;
		case 'malformed':
			return `${step} failed: malformed response (HTTP ${e.status}: ${e.detail}).`;
		case 'too_old':
			return `${step} failed: server too old: needs 0.2.0 or later.`;
	}
}
