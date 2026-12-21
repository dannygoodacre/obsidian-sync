// Settings storage, kept free of Obsidian imports so it can be tested: main.ts passes the
// plugin (loadData/saveData) and app.secretStorage, which match these shapes. data.json holds
// the name of a secret, never the token itself (PI4).

import type { Connection } from './api';

export interface Settings {
	serverUrl: string;
	deviceName: string;
	tokenSecret: string; // a secret's name in app.secretStorage, picked in Obsidian's secret UI
}

export const SETTING_KEYS = ['serverUrl', 'deviceName', 'tokenSecret'] as const;

export function isSettingKey(key: string): key is keyof Settings {
	return (SETTING_KEYS as readonly string[]).includes(key);
}

export interface DataStore {
	loadData(): Promise<unknown>;
	saveData(data: unknown): Promise<void>;
}

export interface SecretStore {
	getSecret(id: string): string | null;
}

export function serverUrlError(url: string): string | null {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return 'Not a valid URL.';
	}
	return parsed.protocol === 'https:' ? null : 'The URL must start with https://.';
}

// api.md's X-Device-Id rule: 1–64 bytes of 0x21–0x7E. All of these are one byte each.
export function deviceNameError(name: string): string | null {
	return /^[\x21-\x7E]{1,64}$/.test(name) ? null : 'Use 1–64 ASCII letters, digits or punctuation, with no spaces.';
}

function parseSettings(raw: unknown): Settings {
	const r = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
	return {
		serverUrl: typeof r.serverUrl === 'string' ? r.serverUrl : '',
		deviceName: typeof r.deviceName === 'string' ? r.deviceName : '',
		tokenSecret: typeof r.tokenSecret === 'string' ? r.tokenSecret : '',
	};
}

export class SettingsStore {
	settings: Settings = { serverUrl: '', deviceName: '', tokenSecret: '' };

	constructor(
		private readonly data: DataStore,
		private readonly secrets: SecretStore,
	) {}

	async load(): Promise<void> {
		this.settings = parseSettings(await this.data.loadData());
	}

	// Only Settings fields are saved: the secret's name, never the token (PI4).
	async update(patch: Partial<Settings>): Promise<void> {
		this.settings = { ...this.settings, ...patch };
		await this.data.saveData(this.settings);
	}

	// Null until all three settings are set and valid: sync and Test connection need them all.
	// Checked again here because data.json may hold values that were never validated.
	connection(): Connection | null {
		const { serverUrl, deviceName, tokenSecret } = this.settings;
		const token = tokenSecret ? this.secrets.getSecret(tokenSecret) : null;
		if (!token || serverUrlError(serverUrl) || deviceNameError(deviceName)) return null;
		return { serverUrl, deviceName, token };
	}
}
