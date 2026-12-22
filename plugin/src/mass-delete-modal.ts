import { Modal, Setting, type App } from 'obsidian';
import type { Answer } from './sync/mass-delete';

// Asks before a mass delete reaches the server (PI6). Closing it any other way than by a button
// answers null, which changes nothing.
export class MassDeleteModal extends Modal {
	private answer: Answer = null;

	constructor(
		app: App,
		private readonly paths: string[],
		private readonly sent: number, // deleted on the server before this question
		private readonly done: (answer: Answer) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const files = this.paths.length === 1 ? '1 file' : `${this.paths.length} files`;
		this.setTitle(`${files} missing from this device`);
		this.contentEl.createEl('p', {
			text: `${this.sent === 0 ? 'Nothing' : 'Nothing more'} is deleted on the server until you choose. If you did not delete these files, restore them.`,
		});
		if (this.sent > 0) {
			const others = this.sent === 1 ? '1 other file was' : `${this.sent} other files were`;
			this.contentEl.createEl('p', { text: `${others} already deleted on the server in the last 10 minutes.` });
		}
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText('Restore them here').setCta().onClick(() => this.choose('restore')))
			.addButton((b) => b.setButtonText(`Delete ${files} on the server`).setDestructive().onClick(() => this.choose('delete')));
		const list = this.contentEl.createEl('ul');
		for (const path of this.paths) list.createEl('li', { text: path });
	}

	onClose(): void {
		this.contentEl.empty();
		this.done(this.answer);
	}

	private choose(answer: Answer): void {
		this.answer = answer;
		this.close();
	}
}
