// When passes run, and what the user hears about them.

// `same` says when two messages are one problem; the message itself if left out.
export type Problem = (message: string, same?: string) => void;

export interface Run {
	manual: boolean; // "Sync now", not a timer or an event
	problem: Problem; // reports why the pass can't finish, or leaves a file for the next one
}

// At most one pass at a time (PI3): a trigger during a pass gets one more pass after it, however
// many triggers arrive, since that pass sees every change they could have.
export class Passes {
	// Not saved: an idle pass would then rewrite data.json every minute.
	lastSuccess: Date | null = null;
	// What the last pass ran into, by `same`. Automatic passes come every minute, so a problem they
	// already reported stays quiet until it changes or a pass succeeds.
	problems: ReadonlyMap<string, string> = new Map();
	private running: Promise<void> | null = null;
	private again = false;
	private manual = false;

	constructor(
		private readonly pass: (run: Run) => Promise<boolean>, // true if it got to the end
		private readonly notify: (message: string) => void,
	) {}

	run(manual = false): Promise<void> {
		this.manual ||= manual; // kept for the pass after this one, so "Sync now" is never downgraded
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			try {
				do {
					this.again = false;
					const now = this.manual;
					this.manual = false;
					await this.once(now);
				} while (this.again);
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}

	private async once(manual: boolean): Promise<void> {
		const found = new Map<string, string>();
		const problem: Problem = (message, same = message) => {
			if (!found.has(same) && (manual || !this.problems.has(same))) this.notify(message);
			found.set(same, message);
		};
		let finished = false;
		try {
			finished = await this.pass({ manual, problem });
		} catch (e) {
			problem(`Syncd: sync failed: ${e instanceof Error ? e.message : String(e)}`);
		}
		if (finished && found.size === 0) this.lastSuccess = new Date();
		// A pass that stopped without a reason to report neither succeeded nor found another problem.
		if (finished || found.size > 0) this.problems = found;
	}
}

const QUIET_MS = 2000;

// Calls `sync` once a path has had no event for 2 s, so a file being written isn't sent half-done.
export class PathTimers {
	private readonly timers = new Map<string, number>();

	constructor(private readonly sync: () => void) {}

	changed(path: string): void {
		window.clearTimeout(this.timers.get(path));
		this.timers.set(
			path,
			window.setTimeout(() => {
				this.timers.delete(path);
				this.sync();
			}, QUIET_MS),
		);
	}

	stop(): void {
		for (const timer of this.timers.values()) window.clearTimeout(timer);
		this.timers.clear();
	}
}
