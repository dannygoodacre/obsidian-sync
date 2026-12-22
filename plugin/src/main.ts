import { Notice, Plugin, PluginSettingTab, requestUrl, TFolder, type TFile, type SettingDefinitionItem, type Vault } from 'obsidian';
import { ApiClient, describeConnection, testConnection, type Transport } from './api';
import { DataFile } from './data';
import { MassDeleteModal } from './mass-delete-modal';
import { SettingsStore, deviceNameError, isSettingKey, serverUrlError } from './settings';
import { MassDelete } from './sync/mass-delete';
import { NfcVault } from './sync/nfc';
import { Passes } from './sync/pull';
import { syncPass } from './sync/push';
import { StateStore } from './sync/state';
import { isSyncablePath, type FileStat, type Vault as SyncVault } from './sync/vault';

// throw: false so a 4xx/5xx resolves and api.ts can read the error body.
const obsidianTransport: Transport = async (req) => {
	const res = await requestUrl({ ...req, throw: false });
	return { status: res.status, body: res.arrayBuffer };
};

// The engine's Vault over Obsidian's, which keeps Obsidian's file cache and events in step.
export class ObsidianVault implements SyncVault {
	constructor(private readonly vault: Vault) {}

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
	syncVault = new NfcVault(new ObsidianVault(this.app.vault));
	passes = new Passes(
		() => this.pass(),
		(e) => new Notice(`Syncd: sync failed: ${e instanceof Error ? e.message : String(e)}`),
	);

	modal: MassDeleteModal | null = null;
	massDelete = new MassDelete(
		(paths) =>
			new Promise((resolve) => {
				this.modal = new MassDeleteModal(this.app, paths, resolve);
				this.modal.open();
			}),
		() => void this.sync(false),
	);

	async onload(): Promise<void> {
		await this.store.load();
		await this.state.load();
		this.addSettingTab(new SyncdSettingTab(this));
		this.addCommand({ id: 'sync-now', name: 'Sync now', callback: () => void this.sync(true) });
		// After the layout is ready, so the vault's file index is loaded and the pass sees every file.
		this.app.workspace.onLayoutReady(() => void this.sync(false));
	}

	// Sync doesn't start until the settings are complete; only "Sync now" says so.
	private sync(manual: boolean): Promise<void> {
		if (!this.store.connection()) {
			if (manual) new Notice('Set a valid server URL, device name and token first.');
			return Promise.resolve();
		}
		if (manual) this.massDelete.askAgain();
		return this.passes.run();
	}

	private async pass(): Promise<void> {
		const conn = this.store.connection(); // read per pass, so a settings change applies next time
		if (!conn) return;
		const notify = (message: string) => new Notice(message);
		await syncPass({
			api: new ApiClient(obsidianTransport, conn),
			vault: this.syncVault,
			store: this.state,
			notify,
			device: conn.deviceName,
			massDelete: this.massDelete,
		});
	}

	onunload(): void {
		this.modal?.close(); // a reloaded plugin asks again, and two dialogs must never be open (PI6)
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
			new Notice('Set a valid server URL, device name and token first.');
			return;
		}
		new Notice(describeConnection(await testConnection(obsidianTransport, conn)));
	}
}
