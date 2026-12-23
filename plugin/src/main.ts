import { Notice, Plugin, PluginSettingTab, requestUrl, TextFileView, TFolder, type TAbstractFile, type TFile, type SettingDefinitionItem, type Vault, type Workspace } from 'obsidian';
import { ApiClient, describeConnection, givingUp, testConnection, type Transport } from './api';
import { CombineModal } from './combine-modal';
import { DataFile } from './data';
import { DeletedElsewhereModal } from './deleted-elsewhere-modal';
import { MassDeleteModal } from './mass-delete-modal';
import { SettingsStore, deviceNameError, isSettingKey, serverUrlError } from './settings';
import { SyncStatusModal } from './sync-status-modal';
import { Combine } from './sync/combine';
import { DeletedElsewhere } from './sync/deleted-elsewhere';
import { MassDelete } from './sync/mass-delete';
import { NfcVault } from './sync/nfc';
import { Passes, PathTimers, type Run } from './sync/passes';
import { syncPass } from './sync/push';
import { StateStore } from './sync/state';
import { isSyncablePath, type FileStat, type Vault as SyncVault } from './sync/vault';

const INCOMPLETE = 'Set a valid server URL, device name and token first.';
const FULL_PASS_MS = 60_000;

// throw: false so a 4xx/5xx resolves and api.ts can read the error body.
const obsidianTransport: Transport = givingUp(async (req) => {
	const res = await requestUrl({ ...req, throw: false });
	return { status: res.status, body: res.arrayBuffer };
});

// The engine's Vault over Obsidian's, which keeps Obsidian's file cache and events in step.
export class ObsidianVault implements SyncVault {
	constructor(
		private readonly vault: Vault,
		private readonly workspace: Workspace,
	) {}

	// getFiles() is Obsidian's index, which already leaves out dot-folders; filtered anyway so the
	// engine only sees paths the server accepts.
	list(): Promise<string[]> {
		return Promise.resolve(this.vault.getFiles().map((f) => f.path).filter(isSyncablePath));
	}

	stat(path: string): Promise<FileStat | null> {
		const f = this.vault.getFileByPath(path);
		return Promise.resolve(f ? { mtime: f.stat.mtime, size: f.stat.size } : null);
	}

	read(path: string): Promise<ArrayBuffer> {
		return this.vault.readBinary(this.file(path));
	}

	// Every pane, in turn: save() writes nothing for one with no unsaved typing.
	// shortcut: an editor inside another note or a canvas isn't a pane, so its typing isn't saved, upgrade
	// if Obsidian's public API ever lists those.
	async saveEditors(path: string): Promise<void> {
		const views: TextFileView[] = [];
		this.workspace.iterateAllLeaves(({ view }) => {
			if (view instanceof TextFileView && view.file?.path === path) views.push(view);
		});
		for (const view of views) await view.save();
	}

	async write(path: string, data: ArrayBuffer): Promise<void> {
		const f = this.vault.getFileByPath(path);
		if (f) return this.vault.modifyBinary(f, data);
		const parts = path.split('/');
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join('/');
			if (!this.vault.getAbstractFileByPath(dir)) await this.vault.createFolder(dir);
		}
		await this.vault.createBinary(path, data);
	}

	// Always Obsidian's .trash in the vault, as Vault.trash(file, false) does, so a trashed file
	// can be recovered. FileManager.trashFile follows the user's setting, which may delete for good.
	moveToTrash(path: string): Promise<void> {
		return this.vault.adapter.trashLocal(this.file(path).path);
	}

	async occupant(path: string): Promise<{ path: string; folder: boolean } | null> {
		const known = this.vault.getAbstractFileByPath(path);
		if (known) return { path, folder: known instanceof TFolder };
		const stat = await this.vault.adapter.stat(path);
		if (!stat) return null;
		// There, but not in the index under this name: the filesystem ignores case.
		const lower = path.toLowerCase();
		const real = this.vault.getAllLoadedFiles().find((f) => f.path.toLowerCase() === lower);
		return { path: real?.path ?? path, folder: stat.type === 'folder' };
	}

	// To .trash, not adapter.rmdir(path, false): Obsidian 1.15.1 ignores that false on mobile, so a
	// file added after the check would be deleted for good, and on desktop it refuses every folder.
	async trashEmptyFolder(path: string): Promise<string | null> {
		const file = await this.firstFile(path);
		if (file === null) await this.vault.adapter.trashLocal(path);
		return file;
	}

	// Asks the disk, because the index leaves out hidden files.
	private async firstFile(folder: string): Promise<string | null> {
		const { files, folders } = await this.vault.adapter.list(folder);
		if (files[0] !== undefined) return files[0];
		for (const f of folders) {
			const file = await this.firstFile(f);
			if (file !== null) return file;
		}
		return null;
	}

	private file(path: string): TFile {
		const f = this.vault.getFileByPath(path);
		if (!f) throw new Error(`No file at ${path}`);
		return f;
	}
}

export default class SyncdPlugin extends Plugin {
	data = new DataFile(this);
	store = new SettingsStore(this.data, this.app.secretStorage);
	state = new StateStore(this.data, (message) => new Notice(message));
	syncVault = new NfcVault(new ObsidianVault(this.app.vault, this.app.workspace));
	passes = new Passes(
		(run) => this.pass(run),
		(message) => new Notice(message),
	);
	pathTimers = new PathTimers(() => void this.sync(false));

	modal: MassDeleteModal | null = null;
	massDelete = new MassDelete(
		(paths, sent) =>
			new Promise((resolve) => {
				this.modal = new MassDeleteModal(this.app, paths, sent, resolve);
				this.modal.open();
			}),
		() => void this.sync(false),
	);

	combineModal: CombineModal | null = null;
	combine = new Combine(
		(question) =>
			new Promise((resolve) => {
				this.combineModal = new CombineModal(this.app, question, resolve);
				this.combineModal.open();
			}),
		() => void this.sync(false),
	);

	deletedElsewhereModal: DeletedElsewhereModal | null = null;
	deletedElsewhere = new DeletedElsewhere(
		(paths) =>
			new Promise((resolve) => {
				this.deletedElsewhereModal = new DeletedElsewhereModal(this.app, paths, resolve);
				this.deletedElsewhereModal.open();
			}),
		() => void this.sync(false),
	);

	async onload(): Promise<void> {
		await this.store.load();
		await this.state.load();
		this.addSettingTab(new SyncdSettingTab(this));
		this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => void this.sync(true) });
		this.addCommand({ id: 'show-sync-status', name: 'Show sync status', callback: () => this.showStatus() });
		// After the layout is ready, so the vault's file index is loaded and a pass sees every file.
		this.app.workspace.onLayoutReady(() => this.startTriggers());
	}

	// Vault events only from here on: Obsidian raises `create` for every file while it loads. The
	// plugin's own writes raise them too, which costs one more pass that finds nothing to do.
	private startTriggers(): void {
		const { vault } = this.app;
		const changed = (file: TAbstractFile) => this.pathTimers.changed(file.path);
		this.registerEvent(vault.on('create', changed));
		this.registerEvent(vault.on('modify', changed));
		this.registerEvent(vault.on('delete', changed));
		this.registerEvent(vault.on('rename', changed));
		this.registerInterval(window.setInterval(() => void this.sync(false), FULL_PASS_MS));
		// The app coming back to the foreground: Obsidian's own mobile code listens to this too.
		this.registerDomEvent(window.document, 'visibilitychange', () => {
			if (window.document.visibilityState === 'visible') void this.sync(false);
		});
		void this.sync(false);
	}

	private showStatus(): void {
		new SyncStatusModal(this.app, {
			lastSuccess: this.passes.lastSuccess,
			problems: this.store.connection() ? [...this.passes.problems.values()] : [INCOMPLETE],
			skipped: this.state.state.skipped,
			deletedElsewhere: this.state.state.deletedElsewhere,
		}).open();
	}

	// Sync doesn't start until the settings are complete; only "Sync now" says so.
	private sync(manual: boolean): Promise<void> {
		if (!this.store.connection()) {
			if (manual) new Notice(INCOMPLETE);
			return Promise.resolve();
		}
		if (manual) {
			this.massDelete.askAgain();
			this.combine.askAgain();
			this.deletedElsewhere.askAgain();
		}
		return this.passes.run(manual);
	}

	private async pass(run: Run): Promise<boolean> {
		const conn = this.store.connection(); // read per pass, so a settings change applies next time
		if (!conn) return false;
		const notify = (message: string) => new Notice(message);
		return syncPass({
			...run,
			api: new ApiClient(obsidianTransport, conn),
			vault: this.syncVault,
			store: this.state,
			notify,
			device: conn.deviceName,
			massDelete: this.massDelete,
			combine: this.combine,
			deletedElsewhere: this.deletedElsewhere,
		});
	}

	onunload(): void {
		this.pathTimers.stop();
		this.modal?.close(); // a reloaded plugin asks again, and two dialogs must never be open (PI6)
		this.combineModal?.close();
		this.deletedElsewhereModal?.close();
		void this.state.flush();
	}
}

class SyncdSettingTab extends PluginSettingTab {
	constructor(private readonly plugin: SyncdPlugin) {
		super(plugin.app, plugin);
	}

	// A failing validate rejects the change before setControlValue, so invalid values aren't saved.
	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				name: 'Server URL',
				desc: 'The https:// address of your syncd server.',
				control: { type: 'text', key: 'serverUrl', validate: (v) => serverUrlError(v.trim()) ?? undefined },
			},
			{
				name: 'Device name',
				desc: 'Identifies this device to the server and in conflict copy names.',
				control: { type: 'text', key: 'deviceName', validate: (v) => deviceNameError(v.trim()) ?? undefined },
			},
			{
				name: 'Token',
				desc: 'The server token, kept in Obsidian secret storage. Only its name is saved in plugin data.',
				control: { type: 'secret', key: 'tokenSecret' },
			},
			{ name: 'Test connection', desc: 'Check the server URL, device name and token.', action: () => void this.test() },
		];
	}

	getControlValue(key: string): unknown {
		return isSettingKey(key) ? this.plugin.store.settings[key] : undefined;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		if (isSettingKey(key) && typeof value === 'string') await this.plugin.store.update({ [key]: value.trim() });
	}

	private async test(): Promise<void> {
		const conn = this.plugin.store.connection();
		if (!conn) {
			new Notice(INCOMPLETE);
			return;
		}
		new Notice(describeConnection(await testConnection(obsidianTransport, conn)));
	}
}
