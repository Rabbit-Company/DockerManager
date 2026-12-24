import { bytes } from "./units.ts";

/** How far a running job is, as an agent or the controller reports it. */
export interface JobProgress {
	/** Bytes or items done so far. */
	done: number;
	/** Bytes or items in all, when known. Estimates may be passed, so a share is capped below 100 until the job ends. */
	total: number | null;
	unit: "bytes" | "items";
	/** What is being worked on, such as "Volume data". */
	label?: string;
	/** Which of several parts this is, such as 2 of 5. */
	part?: [number, number];
}

export function isJobProgress(value: unknown): value is JobProgress {
	if (typeof value !== "object" || value === null) return false;
	const p = value as Record<string, unknown>;
	const count = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
	return (
		count(p.done) &&
		(p.total === null || count(p.total)) &&
		(p.unit === "bytes" || p.unit === "items") &&
		(p.label === undefined || (typeof p.label === "string" && p.label.length <= 300)) &&
		(p.part === undefined || (Array.isArray(p.part) && p.part.length === 2 && p.part.every(count)))
	);
}

/** The share done, 0 to 99 while running, or null when the total is unknown. */
export function percent(progress: JobProgress | null): number | null {
	if (!progress || !progress.total || progress.done > progress.total) return null;
	return Math.max(0, Math.min(99, Math.floor((progress.done / progress.total) * 100)));
}

export function duration(seconds: number): string {
	const s = Math.max(0, Math.round(seconds));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
	return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const amount = (value: number, unit: JobProgress["unit"]) => (unit === "bytes" ? bytes(value) : value.toLocaleString("en"));

/** One line such as "42% | 1.2 GB of 2.9 GB | 85 MB/s | about 20s left", with what is known. */
export function describeProgress(progress: JobProgress | null, rate: number | null): string {
	if (!progress) return "";
	const parts: string[] = [];
	const share = percent(progress);
	if (share !== null) parts.push(`${share}%`);
	// An estimate that came out low stops meaning anything once it is passed.
	const total = progress.total && progress.total >= progress.done ? progress.total : null;
	parts.push(total ? `${amount(progress.done, progress.unit)} of ${amount(total, progress.unit)}` : `${amount(progress.done, progress.unit)} so far`);
	if (rate && rate > 0) {
		parts.push(progress.unit === "bytes" ? `${bytes(rate)}/s` : `${rate.toFixed(rate < 10 ? 1 : 0)}/s`);
		if (total && total > progress.done) parts.push(`about ${duration((total - progress.done) / rate)} left`);
	}
	return parts.join(" | ");
}

/** What is being worked on, such as "Volume data (2 of 5)". */
export function describePart(progress: JobProgress | null): string {
	if (!progress?.label) return "";
	return progress.part ? `${progress.label} (${progress.part[0]} of ${progress.part[1]})` : progress.label;
}
