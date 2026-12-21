import { App, Notice, Plugin, PluginSettingTab, Setting, requestUrl } from 'obsidian';
import { describeConnection, testConnection, type Transport } from './api';
import { SettingsStore, deviceNameError, serverUrlError, type Settings } from './settings';

// throw: false so a 4xx/5xx resolves and api.ts can read the error body.
const obsidianTransport: Transport = async (req) => {
	const res = await requestUrl({ ...req, throw: false });
	return { status: res.status, text: res.text };
};

export default class SyncdPlugin extends Plugin {
	store = new SettingsStore(this, this.app.secretStorage);

	async onload(): Promise<void> {
		await this.store.load();
		this.addSettingTab(new SyncdSettingTab(this.app, this));
	}
}

class SyncdSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: SyncdPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const store = this.plugin.store;
		containerEl.empty();

		const field = (name: string, desc: string, key: keyof Settings, check: (v: string) => string | null) => {
			const setting = new Setting(containerEl).setName(name).setDesc(desc);
			setting.addText((text) =>
				text.setValue(store.settings[key]).onChange(async (raw) => {
					const value = raw.trim();
					const error = check(value);
					setting.setDesc(error ?? desc);
					// An invalid value isn't saved, so data.json only ever holds usable settings.
					if (!error) await store.update({ [key]: value });
				}),
			);
		};

		field('Server URL', 'The https:// address of your syncd server.', 'serverUrl', serverUrlError);
		field('Device name', 'Identifies this device to the server and in conflict copy names.', 'deviceName', deviceNameError);

		new Setting(containerEl)
			.setName('Token')
			.setDesc('The server token. Kept in Obsidian secret storage, never in plugin data.')
			.addText((text) => {
				text.inputEl.type = 'password';
				// The saved token is never put back into the field (PI4).
				text.setPlaceholder(store.hasToken() ? 'Saved: type to replace' : 'Paste the token');
				text.onChange((raw) => {
					const token = raw.trim();
					if (token) store.setToken(token);
				});
			});

		new Setting(containerEl).setName('Test connection').addButton((button) =>
			button.setButtonText('Test').onClick(async () => {
				const conn = store.connection();
				if (!conn) {
					new Notice('Set a valid server URL, device name and token first.');
					return;
				}
				new Notice(describeConnection(await testConnection(obsidianTransport, conn)));
			}),
		);
	}
}
