import { Plugin } from 'obsidian';

export default class SyncdPlugin extends Plugin {
	onload(): void {
		console.debug('syncd loaded');
	}

	onunload(): void {
		console.debug('syncd unloaded');
	}
}
