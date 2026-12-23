// Asks before a device's files and a server's are combined, and remembers the answer for the next
// pass. The dialog itself is injected, so the engine doesn't import Obsidian.

import type { SyncState } from './state';

export interface CombineQuestion {
	here: number; // files on this device
	there: number; // files on the server
	relink: boolean; // synced before, so the server was restored or is another one
}

export const COMBINE_WAITING =
	'Syncd: sync is waiting: this device and the server both have files, and nothing is synced until you choose to combine them. "Sync now" asks again.';

export class Combine {
	// The epoch each answer was given for: another one is another server history, so a new question.
	private agreed: string | null = null;
	private dismissed: string | null = null;
	private open = false;

	constructor(
		private readonly show: (question: CombineQuestion) => Promise<boolean>, // false: closed without agreeing
		private readonly answered: () => void, // starts a pass
	) {}

	// For "Sync now": a closed dialog may be shown again.
	askAgain(): void {
		this.dismissed = null;
	}

	// Whether the user has agreed, which counts once. If not, it asks and returns at once: waiting for
	// an answer would hold the pass open (PI3).
	ask(epoch: string, question: CombineQuestion): boolean {
		if (this.agreed === epoch) {
			this.agreed = null;
			return true;
		}
		if (this.open || this.dismissed === epoch) return false;
		this.open = true;
		void this.show(question).then((yes) => {
			this.open = false;
			if (!yes) {
				this.dismissed = epoch;
				return;
			}
			this.agreed = epoch;
			this.answered();
		});
		return false;
	}
}

export function describeCombined({ downloaded, uploaded, copies }: NonNullable<SyncState['combining']>, waiting: number): string {
	const done = `Syncd: combining finished. Downloaded: ${downloaded}. Uploaded: ${uploaded}. Saved as conflict copies: ${copies}.`;
	return waiting === 0 ? done : `${done} Not synced, because they were deleted on another device: ${waiting}. "Show sync status" lists them.`;
}
