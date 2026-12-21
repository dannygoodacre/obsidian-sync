import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

function version(file: string): unknown {
	const parsed: unknown = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
	return typeof parsed === 'object' && parsed !== null && 'version' in parsed ? parsed.version : undefined;
}

// Obsidian and BRAT need the release tag, release name and manifest version to match, so the
// manifest must never drift from package.json.
test('manifest.json and package.json have the same version', () => {
	expect(version('manifest.json')).toBe(version('package.json'));
});

// app.secretStorage, where the token lives, first shipped in Obsidian 1.11.4.
test('minAppVersion allows app.secretStorage', () => {
	const manifest: unknown = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
	expect(manifest).toMatchObject({ minAppVersion: '1.11.4' });
});
