// Asks what to do with the files another device deleted before this one was linked, and carries out the
// answers in the next pass. The dialog itself is injected, so the engine doesn't import Obsidian.

import type { Classified } from './classify';
import { sameStat, statWithTyping } from './pull';
import type { StateStore } from './state';
import type { FileStat, Vault } from './vault';

export type Choice = 'keep' | 'delete';

export class DeletedElsewhere {
	// Each answer with the file as it was when shown. Not saved: after a restart the files are still
	// on the list, so the user is asked again.
	private readonly answers = new Map<string, { choice: Choice; shown: FileStat }>();
	private readonly later = new Set<string>(); // left undecided: not asked about in every pass
	private open = false;

	constructor(
		private readonly show: (paths: string[]) => Promise<ReadonlyMap<string, Choice>>, // without the undecided ones
		private readonly answered: () => void, // starts a pass
	) {}

	// For "Sync now": the undecided files may be shown again.
	askAgain(): void {
		this.later.clear();
	}

	// Carries out the answers, then asks about what still waits. Only after a complete pull and a fresh
	// classify, so a file that's live on the server again is no longer 'waiting' and its answer lapses.
	// Updates `local` to match.
	async settle(vault: Vault, store: StateStore, local: Map<string, Classified>): Promise<void> {
		for (const [path, { choice, shown }] of this.answers) {
			this.answers.delete(path); // first, so a file that can't be trashed is asked about again, not retried in every pass
			const file = local.get(path);
			if (file?.status !== 'waiting') continue;
			if (choice === 'delete') {
				file.stat = await statWithTyping(vault, path);
				if (!sameStat(file.stat, shown)) continue; // not the version the user chose to delete (PI1)
				await vault.moveToTrash(path);
				local.delete(path); // it has no base, so nothing is left that looks like a local delete (PI6)
			} else {
				file.status = 'new';
			}
			store.state.deletedElsewhere.delete(path);
			store.changed();
		}

		const waiting = new Map<string, FileStat>();
		for (const [path, { status, stat }] of local) if (status === 'waiting' && stat) waiting.set(path, stat);
		this.ask(waiting);
	}

	// Returns at once: waiting for an answer would hold the pass open (PI3).
	private ask(files: ReadonlyMap<string, FileStat>): void {
		if (this.open || [...files.keys()].every((path) => this.later.has(path))) return;
		this.open = true;
		this.later.clear(); // all of them are shown, so each gets a new answer
		void this.show([...files.keys()]).then((choices) => {
			this.open = false;
			for (const [path, shown] of files) {
				const choice = choices.get(path);
				if (choice) this.answers.set(path, { choice, shown });
				else this.later.add(path);
			}
			if (choices.size > 0) this.answered();
		});
	}
}
