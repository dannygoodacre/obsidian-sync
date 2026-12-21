import obsidianmd from 'eslint-plugin-obsidianmd';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import { globalIgnores, defineConfig } from 'eslint/config';

export default defineConfig(
	globalIgnores(['node_modules', 'main.js', 'package.json', 'package-lock.json', 'tsconfig.json', 'manifest.json']),
	{
		languageOptions: {
			globals: { ...globals.browser },
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		linterOptions: { reportUnusedDisableDirectives: 'error' },
	},
	...obsidianmd.configs.recommended,
	{
		files: ['**/*.ts', '**/*.mts'],
		extends: [tseslint.configs.recommendedTypeChecked],
		rules: {
			'@typescript-eslint/no-explicit-any': 'error',
			'@typescript-eslint/no-unsafe-assignment': 'error',
			'@typescript-eslint/no-unsafe-member-access': 'error',
			'@typescript-eslint/no-unsafe-call': 'error',
			'@typescript-eslint/no-unsafe-return': 'error',
			'@typescript-eslint/no-unsafe-argument': 'error',
		},
	},
	{
		// Tests run in Node, where requestUrl doesn't exist: they reach syncd with Node's fetch.
		// Nor does window, so tests stand globalThis in for it.
		files: ['test/**/*.ts'],
		rules: { 'no-restricted-globals': 'off', 'obsidianmd/no-global-this': 'off' },
	},
);
