import { Modal, Setting, type App } from 'obsidian';
import type { CombineQuestion } from './sync/combine';

const files = (n: number): string => (n === 1 ? '1 file' : `${n} files`);

// Asks before this device's files and the server's are combined. Closing it any other way than by
// "Combine" means not now, which changes nothing.
export class CombineModal extends Modal {
	private agreed = false;

	constructor(
		app: App,
		private readonly question: CombineQuestion,
		private readonly done: (agreed: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const { here, there, relink } = this.question;
		this.setTitle('Combine this device with the server?');
		const paragraphs = [
			`This device has ${files(here)} and the server has ${files(there)}.`,
			'Files that only one side has are copied to the other. Where the two differ, the server\'s version keeps the name and this device\'s is saved beside it as a conflict copy.',
			'Nothing is changed or synced until you choose.',
		];
		if (relink) paragraphs.unshift('The server was restored from a backup, or it is not the one this device synced with before.');
		for (const text of paragraphs) this.contentEl.createEl('p', { text });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText('Combine').setCta().onClick(() => {
				this.agreed = true;
				this.close();
			}))
			.addButton((b) => b.setButtonText('Not now').onClick(() => this.close()));
	}

	onClose(): void {
		this.contentEl.empty();
		this.done(this.agreed);
	}
}
