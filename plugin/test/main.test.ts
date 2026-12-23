import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { App } from 'obsidian';
import { sha256Hex } from '../src/sync/hash';
import { bytes } from './memory-vault';

// main.ts's wiring, on stand-ins for the parts of Obsidian it uses: which events and timers start a
// pass, and what the user sees.

const shown = vi.hoisted(() => ({ notices: [] as string[], dialog: [] as string[], buttons: new Map<string, () => void>(), dropdowns: new Map<string, { getValue(): string; setValue(v: string): unknown }>() }));

vi.mock('obsidian', () => {
	class Component {
		private cleanups: (() => void)[] = [];
		constructor(readonly app: unknown) {}
		addSettingTab() {}
		commands = new Map<string, () => void>();
		addCommand(c: { id: string; callback: () => void }) { this.commands.set(c.id, c.callback); }
		registerEvent(off: () => void) { this.cleanups.push(off); }
		registerInterval(id: number) { this.cleanups.push(() => window.clearInterval(id)); }
		registerDomEvent(el: EventTarget, type: string, fn: () => void) {
			el.addEventListener(type, fn);
			this.cleanups.push(() => el.removeEventListener(type, fn));
		}
		saved: unknown = { serverUrl: 'https://syncd.test', deviceName: 'phone', tokenSecret: 's' };
		saves = 0;
		loadData() { return Promise.resolve(this.saved); }
		saveData(d: unknown) { this.saves++; this.saved = structuredClone(d); return Promise.resolve(); }
		onunload() {}
		unload() { this.onunload(); for (const f of this.cleanups) f(); }
	}
	class Modal {
		onClose() {}
		close() { this.onClose(); }
		contentEl = { createEl: (_: string, o?: { text: string }) => { if (o) shown.dialog.push(o.text); return this.contentEl; }, empty: () => undefined };
		modalEl = { addClass: () => undefined, createDiv: () => undefined };
		setTitle(t: string) { shown.dialog.push(t); }
		onOpen() {}
		open() { this.onOpen(); }
	}
	class ButtonComponent {
		private label = '';
		setButtonText(t: string) { this.label = t; return this; }
		setCta() { return this; }
		setDestructive() { return this; }
		onClick(f: () => void) { shown.buttons.set(this.label, f); return this; }
	}
	class Setting {
		nameEl = { addClass: () => undefined };
		setName() { return this; }
		addButton(build: (b: unknown) => unknown) { build(new ButtonComponent()); return this; }
		addDropdown(build: (d: unknown) => unknown) {
			let value = '';
			const d = { addOptions: () => d, getValue: () => value, setValue: (v: string) => ((value = v), d), selectEl: { setAttribute: (_: string, label: string) => shown.dropdowns.set(label, d) } };
			build(d);
			return this;
		}
	}
	const stub = () => class {};
	return { ButtonComponent, Modal, Plugin: Component, Notice: class { constructor(m: string) { shown.notices.push(m); } }, PluginSettingTab: stub(), Setting: Setting, TextFileView: stub(), TFolder: stub(), requestUrl: (r: { url: string }) => request(r) };
});

const { default: SyncdPlugin } = await import('../src/main');
const { MassDeleteModal } = await import('../src/mass-delete-modal');

let request: (r: { url: string }) => Promise<{ status: number; arrayBuffer: ArrayBuffer }>;
let listings: number; // one per pass: an empty or short listing has one page
let changes: unknown[]; // what the server lists, each once
let doc: EventTarget & { visibilityState: string };

const json = (body: unknown, status = 200) => ({ status, arrayBuffer: bytes(JSON.stringify(body)) });

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
	vi.stubGlobal('window', globalThis);
	doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
	vi.stubGlobal('document', doc);
	shown.notices.length = 0;
	shown.dialog.length = 0;
	shown.dropdowns.clear();
	listings = 0;
	changes = [];
	request = (r) => {
		if (r.url.includes('/v1/blobs/')) return Promise.resolve({ status: 200, arrayBuffer: bytes('theirs') });
		listings++;
		const since = Number(new URL(r.url).searchParams.get('since'));
		const page = since === 0 ? changes : [];
		return Promise.resolve(json({ changes: page, next: since === 0 ? page.length : since, more: false, epoch: 'a'.repeat(32) }));
	};
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

type Listener = (file: { path: string }) => void;

// Obsidian's vault, which raises an event for every write, the plugin's own included.
function fakeApp() {
	const files = new Map<string, { path: string; stat: { mtime: number; size: number }; data: ArrayBuffer }>();
	const listeners = new Map<string, Set<Listener>>();
	const raise = (event: string, path: string) => { for (const f of listeners.get(event) ?? []) f({ path }); };
	let ready: () => void = () => undefined;
	const app = {
		secretStorage: { getSecret: () => 'token' as string | null },
		workspace: { onLayoutReady: (f: () => void) => { ready = f; }, iterateAllLeaves: () => undefined },
		vault: {
			getFiles: () => [...files.values()],
			getFileByPath: (p: string) => files.get(p) ?? null,
			getAbstractFileByPath: (p: string) => files.get(p) ?? null,
			getAllLoadedFiles: () => [...files.values()],
			readBinary: (f: { data: ArrayBuffer }) => Promise.resolve(f.data),
			createBinary: (path: string, data: ArrayBuffer) => {
				files.set(path, { path, stat: { mtime: 1, size: data.byteLength }, data });
				raise('create', path);
				return Promise.resolve();
			},
			on: (event: string, f: Listener) => {
				const all = listeners.get(event) ?? new Set();
				listeners.set(event, all.add(f));
				return () => all.delete(f);
			},
			adapter: {
				stat: () => Promise.resolve(null),
				trashLocal: (path: string) => {
					files.delete(path);
					raise('delete', path);
					return Promise.resolve();
				},
			},
		},
	};
	return { app, raise, ready: () => ready(), listening: () => [...listeners.values()].some((s) => s.size > 0) };
}

async function start(sync?: unknown) {
	const fake = fakeApp();
	const plugin = new (SyncdPlugin as unknown as new (app: unknown) => InstanceType<typeof SyncdPlugin> & { commands: Map<string, () => void>; saves: number; saved: unknown; unload(): void })(fake.app);
	if (sync !== undefined) plugin.saved = { ...(plugin.saved as object), sync };
	await plugin.onload();
	return { ...fake, plugin };
}

// Lets a running pass finish: real time, since hashing and requests don't run on the fake timers.
async function settled(plugin: InstanceType<typeof SyncdPlugin>) {
	while ((plugin.passes as unknown as { running: unknown }).running) await new Promise((r) => setImmediate(r));
}

test('passes run on load, every 60 s, on returning to the foreground and 2 s after a local event', async () => {
	const { plugin, raise, ready, listening } = await start();
	expect(listening()).toBe(false); // Obsidian raises create for every file until the layout is ready
	expect(listings).toBe(0);
	ready();
	await settled(plugin);
	expect(listings).toBe(1);
	const { saves } = plugin;

	const advance = async (ms: number) => {
		vi.advanceTimersByTime(ms);
		await settled(plugin);
		return listings;
	};
	expect(await advance(59_999)).toBe(1);
	expect(await advance(1)).toBe(2);
	expect(await advance(60_000)).toBe(3);

	doc.visibilityState = 'hidden';
	doc.dispatchEvent(new Event('visibilitychange'));
	expect(await advance(0)).toBe(3);
	doc.visibilityState = 'visible';
	doc.dispatchEvent(new Event('visibilitychange'));
	expect(await advance(0)).toBe(4);

	for (const event of ['create', 'modify', 'delete', 'rename']) {
		const before = listings;
		raise(event, 'n.md');
		expect(await advance(1999), event).toBe(before);
		expect(await advance(1), event).toBe(before + 1);
	}
	expect(plugin.saves).toBe(saves); // idle passes don't rewrite data.json
});

test('a download by the plugin causes one more pass, not an endless run of them', async () => {
	const { plugin, ready } = await start();
	changes = [{ path: 'n.md', hash: await sha256Hex(bytes('theirs')), seq: 1 }];
	ready();
	await settled(plugin);
	for (let i = 0; i < 10; i++) {
		vi.advanceTimersByTime(5000);
		await settled(plugin);
	}
	expect(plugin.state.state.files.has('n.md')).toBe(true);
	expect(listings).toBe(2);
});

test('unloading stops every trigger', async () => {
	const { plugin, raise, ready, listening } = await start();
	ready();
	await settled(plugin);
	raise('modify', 'n.md');
	plugin.unload();
	doc.dispatchEvent(new Event('visibilitychange'));
	vi.advanceTimersByTime(120_000);
	await settled(plugin);
	expect(listings).toBe(1);
	expect(listening()).toBe(false);
	expect(vi.getTimerCount()).toBe(0);
});

test('"Show sync status" shows the last success, the problem and the skipped files in plain words', async () => {
	const { app, plugin, ready } = await start();
	const show = () => {
		shown.dialog.length = 0;
		plugin.commands.get('show-sync-status')?.();
		return shown.dialog.slice(1);
	};
	expect(show()).toEqual(['Last successful sync: none since Obsidian was opened', 'No problems.', 'No skipped files.']);

	ready();
	await settled(plugin);
	const success = `Last successful sync: ${plugin.passes.lastSuccess?.toLocaleString()}`;
	expect(show()).toEqual([success, 'No problems.', 'No skipped files.']);

	request = () => Promise.reject(new Error('offline'));
	vi.advanceTimersByTime(60_000);
	await settled(plugin);
	plugin.state.state.skipped.set('big.bin', { reason: 'too_large' });
	expect(show()).toEqual([
		success, 'Current problem:', 'sync failed: server unreachable (offline).',
		'Skipped files, which are not synced:', "big.bin: it's larger than the server accepts.",
	]);

	app.secretStorage.getSecret = () => null; // passes don't start, so none of them can say why
	expect(show()).toContain('Set a valid server URL, device name and token first.');
});

test('"Sync now" shows a problem again that automatic passes keep quiet about', async () => {
	const { plugin, ready } = await start();
	request = () => Promise.reject(new Error('offline'));
	ready();
	await settled(plugin);
	vi.advanceTimersByTime(60_000);
	await settled(plugin);
	expect(shown.notices).toHaveLength(1);
	plugin.commands.get('sync-now')?.();
	await settled(plugin);
	expect(shown.notices).toHaveLength(2);
});

// PI3: requestUrl has no timeout, so without one a lost connection stops sync until a restart.
test('PI3: a request that never settles is given up after 5 minutes, and the next pass tries again', async () => {
	const { plugin, ready } = await start();
	const answer = request;
	const late: ((e: Error) => void)[] = [];
	request = () => new Promise((_, reject) => { late.push(reject); });
	ready();
	await vi.advanceTimersByTimeAsync(299_999);
	expect(late).toHaveLength(1); // the minute's passes wait for it
	expect(shown.notices).toEqual([]);
	request = answer;
	await vi.advanceTimersByTimeAsync(1);
	expect(shown.notices[0]).toBe('Syncd: sync failed: server unreachable (no answer within 5 minutes).');
	await settled(plugin); // the pass queued behind it
	expect(plugin.passes.lastSuccess).not.toBeNull();
	for (const reject of late) reject(new Error('too late')); // unhandled, this would fail the run
	await new Promise((r) => setImmediate(r));
	plugin.unload();
	expect(vi.getTimerCount()).toBe(0); // each request's timer went when it settled
});

test('the mass-delete dialog says how many files are already gone', () => {
	const text = (paths: string[], sent: number) => {
		shown.dialog.length = 0;
		new MassDeleteModal({} as App, paths, sent, () => undefined).open();
		return shown.dialog;
	};
	expect(text(['n.md'], 20)).toContain('20 other files were already deleted on the server in the last 10 minutes.');
	expect(text(['n.md'], 1)).toContain('1 other file was already deleted on the server in the last 10 minutes.');
	expect(text(['n.md'], 0).join()).not.toContain('already deleted');
});

// The question must not come back every minute, nor stay open twice, nor outlive the plugin.
test('PAT16: the combine dialog opens once, again on "Sync now", and "Combine" starts a pass', async () => {
	const { app, plugin, ready } = await start();
	await app.vault.createBinary('mine.md', bytes('mine'));
	changes = [{ path: 'n.md', hash: await sha256Hex(bytes('theirs')), seq: 1 }, { path: 'mine.md', hash: null, seq: 2 }];
	const titles = () => shown.dialog.filter((t) => t.startsWith('Combine this device')).length;
	const minute = async () => {
		vi.advanceTimersByTime(60_000);
		await settled(plugin);
	};
	const { saves } = plugin;
	ready();
	await settled(plugin);
	await minute();
	expect(titles()).toBe(1);
	expect(shown.dialog).toContain('This device has 1 file and the server has 1 file.');
	expect(shown.dialog.join()).not.toContain('restored');

	plugin.combineModal?.close();
	await minute();
	await minute();
	expect(titles()).toBe(1);
	expect(plugin.saves).toBeLessThanOrEqual(saves + 1);
	expect(plugin.state.state.epoch).toBeNull();
	plugin.commands.get('show-sync-status')?.();
	expect(shown.dialog.join()).toContain('sync is waiting: this device and the server both have files');

	plugin.commands.get('sync-now')?.();
	await settled(plugin);
	expect(titles()).toBe(2);
	shown.buttons.get('Combine')?.();
	await new Promise((r) => setImmediate(r));
	await settled(plugin);
	expect(plugin.state.state.linked).toBe(true);
	expect(plugin.state.state.files.has('n.md')).toBe(true);
	plugin.commands.get('show-sync-status')?.();
	expect(shown.dialog.slice(-2)).toEqual(['Deleted on another device but still here. Not synced until you choose what to do with them, and "Sync now" asks again:', 'mine.md']);
});

test('unloading closes the combine dialog without agreeing', async () => {
	const { app, plugin, ready } = await start();
	await app.vault.createBinary('mine.md', bytes('mine'));
	changes = [{ path: 'n.md', hash: await sha256Hex(bytes('theirs')), seq: 1 }];
	ready();
	await settled(plugin);
	const close = vi.spyOn(plugin.combineModal ?? expect.fail('no dialog'), 'close');
	plugin.unload();
	expect(close).toHaveBeenCalled();
	await settled(plugin);
	expect(plugin.state.state.epoch).toBeNull();
});

// data.json as 0.7.0 left it on a device that already has such files.
const from070 = (...paths: string[]) => ({
	epoch: 'a'.repeat(32), cursor: 3, linked: true, deletedElsewhere: paths, files: {}, skipped: {}, recentDeletes: {},
});

test('PAT12: files 0.7.0 listed as deleted elsewhere are asked about once, again on "Sync now", and "Apply" starts a pass', async () => {
	const { app, plugin, ready } = await start(from070('a.md', 'b.md'));
	for (const p of ['a.md', 'b.md']) await app.vault.createBinary(p, bytes(p));
	const opened = () => shown.dialog.filter((t) => t === 'Deleted on another device').length;
	const minute = async () => {
		vi.advanceTimersByTime(60_000);
		await settled(plugin);
	};
	const syncNow = async () => {
		plugin.commands.get('sync-now')?.();
		await settled(plugin);
	};
	const local = () => app.vault.getFiles().map((f) => f.path);
	const choice = (path: string) => shown.dropdowns.get(`What to do with ${path}`) ?? expect.fail(`no named dropdown for ${path}`);
	ready();
	await settled(plugin);
	const { saves } = plugin;
	await minute();
	expect(opened()).toBe(1);
	expect(plugin.passes.lastSuccess).not.toBeNull();
	expect(choice('a.md').getValue()).toBe('later');

	shown.buttons.get('Delete all')?.();
	expect(choice('b.md').getValue()).toBe('delete');
	plugin.deletedElsewhereModal?.close(); // not by "Apply", so what was picked doesn't count
	await minute();
	await minute();
	expect(opened()).toBe(1);
	expect(plugin.saves).toBe(saves); // idle passes don't rewrite data.json
	expect(local()).toEqual(['a.md', 'b.md']);

	await syncNow();
	expect(opened()).toBe(2);
	const before = listings;
	shown.buttons.get('Apply')?.(); // all still on "Decide later"
	await new Promise((r) => setImmediate(r));
	await settled(plugin);
	expect(listings).toBe(before);
	await minute();
	expect(opened()).toBe(2);

	await syncNow();
	shown.buttons.get('Keep all')?.();
	expect(choice('a.md').getValue()).toBe('keep');
	shown.buttons.get('Delete all')?.();
	choice('a.md').setValue('later');
	shown.buttons.get('Apply')?.();
	await new Promise((r) => setImmediate(r));
	await settled(plugin);
	expect(local()).toEqual(['a.md']);
	expect(plugin.state.state.deletedElsewhere).toEqual(new Set(['a.md']));
	const passes = listings;
	for (let i = 0; i < 5; i++) {
		vi.advanceTimersByTime(2000);
		await settled(plugin);
	}
	expect(listings).toBe(passes + 1); // the plugin's own trashing raises an event, and that's all
});

test('unloading closes the deleted-elsewhere dialog without an answer', async () => {
	const { app, plugin, ready } = await start(from070('a.md'));
	await app.vault.createBinary('a.md', bytes('a'));
	ready();
	await settled(plugin);
	shown.buttons.get('Delete all')?.();
	const close = vi.spyOn(plugin.deletedElsewhereModal ?? expect.fail('no dialog'), 'close');
	plugin.unload();
	expect(close).toHaveBeenCalled();
	await new Promise((r) => setImmediate(r));
	await settled(plugin);
	expect(app.vault.getFiles()).toHaveLength(1);
});
