import type { Filesystem } from "../shared/protocol.ts";
import { FS_TARGET } from "./db/metrics.ts";
import { sql } from "./db/index.ts";

/** How far back the trend looks. Shorter history gives an estimate too, and says what it is based on. */
export const FORECAST_DAYS = 7;
/** Less history than this gives no estimate: a few minutes of usage says nothing about next week. */
export const MIN_SPAN_HOURS = 1;
/** The fills up soon alert waits for this much history, so a burst such as a backup's temporary files cannot raise it. */
export const ALERT_SPAN_HOURS = 24;
/** Forecasts are worked out in the background this often, so pages and the alert check only read memory. */
export const REFRESH_MS = 10 * 60_000;

const GIB = 1024 ** 3;

/** The trend of one filesystem: a straight line fitted to its minute averages. */
export interface Trend {
	/** Growth in bytes a day. Negative when it shrinks. */
	perDay: number;
	/** Bytes in use on the line at the newest point, and the usable size then. */
	used: number;
	size: number;
	/** Hours between the first and the newest point used. */
	spanHours: number;
	points: number;
}

/** Sums of a filesystem's points, with x in days from the start of the window and y in GiB, so they stay exact in a double. */
export interface Sums {
	n: number;
	sx: number;
	sy: number;
	sxx: number;
	sxy: number;
	x0: number;
	x1: number;
	size: number | null;
}

/** Least squares over the sums. Null when there are too few points or no spread in time. */
export function fitTrend(s: Sums): Trend | null {
	if (s.n < 3 || s.size === null || s.size <= 0) return null;
	const spanHours = (s.x1 - s.x0) * 24;
	const den = s.n * s.sxx - s.sx * s.sx;
	if (!(den > 0) || spanHours <= 0) return null;
	const slope = (s.n * s.sxy - s.sx * s.sy) / den;
	const intercept = (s.sy - slope * s.sx) / s.n;
	return { perDay: slope * GIB, used: Math.max(0, (intercept + slope * s.x1) * GIB), size: s.size, spanHours, points: s.n };
}

export interface Forecast extends Trend {
	/** Days until no space is left at this rate, or null when it is not growing. */
	daysLeft: number | null;
}

/**
 * Days until full, from the trend and, when the host is online, the space it reports free right now.
 * Growth under a hundredth of a percent of the size a day counts as steady.
 */
export function forecast(trend: Trend, live?: Pick<Filesystem, "used" | "avail"> | null): Forecast {
	const free = live ? live.avail : Math.max(0, trend.size - trend.used);
	const growing = trend.perDay > trend.size * 0.0001;
	return { ...trend, daysLeft: growing ? free / trend.perDay : null };
}

/** Like "about 5 days", "about 7 hours" or "more than a year", for titles and the Filesystems list. */
export function untilFull(days: number): string {
	if (days > 365) return "more than a year";
	if (days >= 2) return `about ${Math.round(days)} days`;
	const hours = Math.max(1, Math.round(days * 24));
	return hours === 1 ? "about an hour" : `about ${hours} hours`;
}

const trends = new Map<number, Map<string, Trend>>();

export function trendOf(hostId: number, mount: string): Trend | null {
	return trends.get(hostId)?.get(mount) ?? null;
}

/**
 * Fits every filesystem of these hosts with one aggregate query per host. The query walks the
 * fs: part of the primary key over a week of minute averages, so it reads only filesystem rows.
 */
export async function refreshTrends(hostIds: number[], now = Math.floor(Date.now() / 1000), days = FORECAST_DAYS): Promise<void> {
	const from = now - days * 86_400;
	for (const hostId of hostIds) {
		const rows: Record<string, unknown>[] = await sql`
			SELECT target, COUNT(*) AS n, SUM(x) AS sx, SUM(y) AS sy, SUM(x * x) AS sxx, SUM(x * y) AS sxy, MIN(x) AS x0, MAX(x) AS x1, MAX(size) AS size
			FROM (
				SELECT target, (ts - ${from}) / 86400.0 AS x, mem / ${GIB * 1.0} AS y, mem_limit AS size
				FROM metrics_1m
				WHERE host_id = ${hostId} AND target >= ${FS_TARGET} AND target < ${"fs;"} AND ts >= ${from} AND mem IS NOT NULL
			) points
			GROUP BY target`;
		const fitted = new Map<string, Trend>();
		for (const r of rows) {
			const trend = fitTrend({
				n: Number(r.n),
				sx: Number(r.sx),
				sy: Number(r.sy),
				sxx: Number(r.sxx),
				sxy: Number(r.sxy),
				x0: Number(r.x0),
				x1: Number(r.x1),
				size: r.size === null ? null : Number(r.size),
			});
			if (trend) fitted.set(String(r.target).slice(FS_TARGET.length), trend);
		}
		trends.set(hostId, fitted);
	}
	for (const id of trends.keys()) if (!hostIds.includes(id)) trends.delete(id);
}
