import { Modal, type App } from 'obsidian';
import { describeSkip, type Skipped } from './sync/state';

export interface SyncStatus {
	lastSuccess: Date | null;
	problems: string[];
	skipped: ReadonlyMap<string, Skipped>;
	deletedElsewhere: ReadonlySet<string>;
}

// "Show sync status": what a notice said may be long gone, and a skipped file is easy to forget.
export class SyncStatusModal extends Modal {
	constructor(
		app: App,
		private readonly status: SyncStatus,
	) {
		super(app);
	}

	onOpen(): void {
		const { lastSuccess, problems, skipped, deletedElsewhere } = this.status;
		this.setTitle('Sync status');
		this.contentEl.createEl('p', {
			text: `Last successful sync: ${lastSuccess?.toLocaleString() ?? 'none since Obsidian was opened'}`,
		});
		this.list(problems.length === 0 ? 'No problems.' : 'Current problem:', problems.map((p) => p.replace(/^Syncd: /, '')));
		this.list(
			skipped.size === 0 ? 'No skipped files.' : 'Skipped files, which are not synced:',
			[...skipped].map(([path, { reason }]) => `${path}: ${describeSkip(reason)}`),
		);
		if (deletedElsewhere.size > 0) this.list('Deleted on another device but still here. Not synced until you choose what to do with them, and "Sync now" asks again:', [...deletedElsewhere]);
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private list(heading: string, items: string[]): void {
		this.contentEl.createEl('p', { text: heading });
		if (items.length === 0) return;
		const list = this.contentEl.createEl('ul');
		for (const text of items) list.createEl('li', { text });
	}
}
