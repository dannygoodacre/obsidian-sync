import { ButtonComponent, Modal, Setting, type App, type DropdownComponent } from 'obsidian';
import type { Choice } from './sync/deleted-elsewhere';

const OPTIONS: Record<Choice | 'later', string> = { later: 'Decide later', keep: 'Keep and upload', delete: 'Delete here' };

// Asks what to do with each file that was deleted on another device but is still here. Closing it any
// other way than by "Apply" decides nothing.
export class DeletedElsewhereModal extends Modal {
	private readonly choices = new Map<string, Choice>();

	constructor(
		app: App,
		private readonly paths: string[],
		private readonly done: (choices: ReadonlyMap<string, Choice>) => void,
	) {
		super(app);
	}

	onOpen(): void {
		const dropdowns = new Map<string, DropdownComponent>();
		const setAll = (choice: Choice) => {
			for (const d of dropdowns.values()) d.setValue(choice);
		};
		this.setTitle('Deleted on another device');
		for (const text of [
			`${this.paths.length === 1 ? '1 file is' : `${this.paths.length} files are`} still on this device. Nothing happens until you choose "Apply", and files left on "Decide later" stay as they are.`,
			'"Keep and upload" puts a file back on the server and your other devices. "Delete here" moves it to the .trash folder in this vault.',
		]) this.contentEl.createEl('p', { text });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText('Keep all').onClick(() => setAll('keep')))
			.addButton((b) => b.setButtonText('Delete all').onClick(() => setAll('delete')));

		for (const path of this.paths) {
			const row = new Setting(this.contentEl).setName(path).addDropdown((d) => {
				d.addOptions(OPTIONS).setValue('later');
				d.selectEl.setAttribute('aria-label', `What to do with ${path}`);
				dropdowns.set(path, d);
			});
			// Obsidian's class with `overflow-wrap: anywhere`: with its u-break-word, a long name still runs
			// off a phone's screen, and the lint allows no inline styles.
			row.nameEl.addClass('list-item-part', 'mod-extended');
		}

		// Obsidian's classes again: the content scrolls and the button stays in view under hundreds of files.
		this.modalEl.addClass('mod-scrollable-content');
		new ButtonComponent(this.modalEl.createDiv('modal-button-container')).setButtonText('Apply').setCta().onClick(() => {
			for (const [path, d] of dropdowns) {
				const value = d.getValue();
				if (value === 'keep' || value === 'delete') this.choices.set(path, value);
			}
			this.close();
		});
	}

	onClose(): void {
		this.contentEl.empty();
		this.done(this.choices);
	}
}
