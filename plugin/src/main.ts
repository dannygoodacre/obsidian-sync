import { Notice, Plugin, PluginSettingTab, requestUrl, type SettingDefinitionItem } from 'obsidian';
import { describeConnection, testConnection, type Transport } from './api';
import { SettingsStore, deviceNameError, isSettingKey, serverUrlError } from './settings';

// throw: false so a 4xx/5xx resolves and api.ts can read the error body.
const obsidianTransport: Transport = async (req) => {
	const res = await requestUrl({ ...req, throw: false });
	return { status: res.status, text: res.text };
};

export default class SyncdPlugin extends Plugin {
	store = new SettingsStore(this, this.app.secretStorage);

	async onload(): Promise<void> {
		await this.store.load();
		this.addSettingTab(new SyncdSettingTab(this));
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
