// Settings storage, kept free of Obsidian imports so it can be tested: main.ts passes the
// plugin (loadData/saveData) and app.secretStorage, which match these shapes.

import type { Connection } from './api';

export interface Settings {
	serverUrl: string;
	deviceName: string;
}

export interface DataStore {
	loadData(): Promise<unknown>;
	saveData(data: unknown): Promise<void>;
}

export interface SecretStore {
	getSecret(id: string): string | null;
	setSecret(id: string, secret: string): void;
}

// setSecret wants a lowercase alphanumeric ID with optional dashes.
export const TOKEN_ID = 'syncd-token';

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
	};
}

export class SettingsStore {
	settings: Settings = { serverUrl: '', deviceName: '' };

	constructor(
		private readonly data: DataStore,
		private readonly secrets: SecretStore,
	) {}

	async load(): Promise<void> {
		this.settings = parseSettings(await this.data.loadData());
	}

	// Only Settings fields are saved, so the token never reaches data.json (PI4).
	async update(patch: Partial<Settings>): Promise<void> {
		this.settings = { ...this.settings, ...patch };
		await this.data.saveData(this.settings);
	}

	hasToken(): boolean {
		return !!this.secrets.getSecret(TOKEN_ID);
	}

	setToken(token: string): void {
		this.secrets.setSecret(TOKEN_ID, token);
	}

	// Null until all three settings are set and valid: sync and Test connection need them all.
	connection(): Connection | null {
		const token = this.secrets.getSecret(TOKEN_ID);
		const { serverUrl, deviceName } = this.settings;
		if (!token || serverUrlError(serverUrl) || deviceNameError(deviceName)) return null;
		return { serverUrl, deviceName, token };
	}
}
