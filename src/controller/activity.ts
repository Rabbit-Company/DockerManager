import type { JobProgress } from "../shared/progress.ts";

/** What a running job shows in the activity list. */
export interface ActivityInfo {
	/** Such as "Backup of nextcloud". */
	title: string;
	/** The job's own page. */
	href: string;
	/** Hosts the job works on. Accounts limited to other hosts do not see it. */
	hostIds: number[];
	/** Shown only to accounts that see every one of the hosts, for jobs whose steps name all of them. */
	everyHost?: boolean;
}

export interface Activity extends ActivityInfo {
	key: string;
	startedAt: number;
	finishedAt: number | null;
	status: "running" | "ok" | "failed";
	/** The last line of output, as the step it is on. */
	step: string | null;
	progress: JobProgress | null;
	/** Units per second, smoothed. */
	rate: number | null;
}

/** How long finished jobs stay in the list, and how many of them. */
const KEEP_MS = 30 * 60_000;
const KEEP_MAX = 25;
/** The list is announced at most this often, so fast output does not flood browsers. */
const ANNOUNCE_MS = 1000;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /;

/**
 * Every job that runs or ran lately, for the activity menu in the header and the progress bars on job pages. Jobs
 * report their steps and progress here as they go; browsers hear that the list changed and fetch the part they may see.
 */
export class Activities {
	private readonly entries = new Map<string, Activity>();
	private readonly samples = new Map<string, { at: number; done: number }>();
	private publish: ((topic: string, data: string) => void) | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;

	/** Where announcements go. The last hub to attach is used, which in a running controller is the only one. */
	attach(publish: (topic: string, data: string) => void): void {
		this.publish = publish;
	}

	start(key: string, info: ActivityInfo): void {
		this.entries.delete(key);
		this.samples.delete(key);
		this.entries.set(key, { ...info, key, startedAt: Date.now(), finishedAt: null, status: "running", step: null, progress: null, rate: null });
		this.announce();
	}

	/** Takes the last line of new output as the current step. */
	output(key: string, text: string): void {
		const entry = this.entries.get(key);
		if (!entry || entry.status !== "running") return;
		const line = text
			.split(/[\r\n]/)
			.map((part) => part.replace(TIMESTAMP, "").trim())
			.filter((part) => part.length > 0)
			.at(-1);
		if (!line) return;
		entry.step = line.length > 160 ? `${line.slice(0, 157)}...` : line;
		this.announce();
	}

	progress(key: string, progress: JobProgress): void {
		const entry = this.entries.get(key);
		if (!entry || entry.status !== "running") return;
		const now = Date.now();
		const last = this.samples.get(key);
		// Counts go on across the parts of a job; a new count, such as the restore after its check, starts the rate again.
		const sameKind = entry.progress?.unit === progress.unit;
		if (last && sameKind && now - last.at >= 500 && progress.done >= last.done) {
			const current = ((progress.done - last.done) * 1000) / (now - last.at);
			entry.rate = entry.rate === null ? current : entry.rate * 0.7 + current * 0.3;
			this.samples.set(key, { at: now, done: progress.done });
		} else if (!last || !sameKind || progress.done < last.done) {
			if (!sameKind) entry.rate = null;
			this.samples.set(key, { at: now, done: progress.done });
		}
		entry.progress = progress;
		if (progress.label && !entry.step) entry.step = progress.label;
		this.announce();
	}

	finish(key: string, ok: boolean): void {
		const entry = this.entries.get(key);
		if (!entry) return;
		entry.status = ok ? "ok" : "failed";
		entry.finishedAt = Date.now();
		entry.rate = null;
		this.samples.delete(key);
		this.announce();
	}

	get(key: string): Activity | null {
		return this.entries.get(key) ?? null;
	}

	/** Running jobs first, newest first, then finished ones, newest first. */
	list(sees: (hostId: number) => boolean, allHosts: boolean): Activity[] {
		this.prune();
		return [...this.entries.values()]
			.filter((entry) => (entry.hostIds.length === 0 ? allHosts : entry.everyHost ? entry.hostIds.every(sees) : entry.hostIds.some(sees)))
			.sort((a, b) =>
				(a.status === "running") === (b.status === "running") ? (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt) : a.status === "running" ? -1 : 1,
			);
	}

	private prune(): void {
		const now = Date.now();
		const finished = [...this.entries.values()].filter((entry) => entry.finishedAt !== null).sort((a, b) => b.finishedAt! - a.finishedAt!);
		for (const [index, entry] of finished.entries()) if (index >= KEEP_MAX || now - entry.finishedAt! > KEEP_MS) this.entries.delete(entry.key);
	}

	private announce(): void {
		if (this.timer) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.publish?.("activity", JSON.stringify({ type: "activity" }));
		}, ANNOUNCE_MS);
		this.timer.unref?.();
	}
}

export const activities = new Activities();
