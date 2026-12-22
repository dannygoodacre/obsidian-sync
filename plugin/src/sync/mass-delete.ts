// Asks the user about held deletes (PI6) and remembers the answer for the next pass. The dialog
// itself is injected, so the engine doesn't import Obsidian.

export type Answer = 'delete' | 'restore' | null; // null: closed without answering

export class MassDelete {
	// Only the paths that were listed in the dialog. Not saved: after a restart the deletes are still
	// held, so the user is asked again.
	readonly confirmed = new Set<string>();
	readonly restoring = new Set<string>();
	private open = false;
	private dismissed = false;

	constructor(
		private readonly show: (paths: string[], sent: number) => Promise<Answer>,
		private readonly answered: () => void, // starts a pass
	) {}

	// For "Sync now": a closed dialog may be shown again.
	askAgain(): void {
		this.dismissed = false;
	}

	// An answer lasts only as long as the hold it was given for, so it can't settle a later delete.
	keepOnly(isHeld: (path: string) => boolean): void {
		for (const answers of [this.confirmed, this.restoring]) {
			for (const path of answers) if (!isHeld(path)) answers.delete(path);
		}
	}

	// Returns at once: waiting for an answer would hold the pass open (PI3). `sent`: how many files were
	// deleted on the server before this question.
	ask(paths: string[], sent: number, onDelete: () => void): void {
		if (paths.length === 0) this.dismissed = false; // resolved: a later mass delete is a new question
		if (paths.length === 0 || this.open || this.dismissed) return;
		this.open = true;
		void this.show(paths, sent).then((answer) => {
			this.open = false;
			if (answer === null) {
				this.dismissed = true;
				return;
			}
			if (answer === 'delete') onDelete();
			for (const path of paths) (answer === 'delete' ? this.confirmed : this.restoring).add(path);
			this.answered();
		});
	}
}
