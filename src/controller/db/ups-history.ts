import type { Range } from "./metrics.ts";
import { sql, withWriteLock } from "./index.ts";

/** Minute samples are kept this long, hourly ones a year and a bit, so a year's chart reaches back a full year. */
const MINUTE_KEEP_S = 31 * 86_400;
const HOUR_KEEP_S = 400 * 86_400;

/** Seconds a range spans, and the bucket its chart uses. Up to 7 days from minute samples, longer from hourly ones. */
export const UPS_RANGES: Record<Range, { seconds: number; step: number }> = {
	"1h": { seconds: 3600, step: 60 },
	"6h": { seconds: 6 * 3600, step: 60 },
	"24h": { seconds: 86_400, step: 300 },
	"7d": { seconds: 7 * 86_400, step: 1800 },
	"30d": { seconds: 30 * 86_400, step: 7200 },
	"1y": { seconds: 365 * 86_400, step: 86_400 },
};

/** One minute of a UPS, averaged from the controller's readings. */
export interface UpsSample {
	ts: number;
	charge: number | null;
	/** Seconds. */
	runtime: number | null;
	load: number | null;
	onBattery: boolean;
}

export async function recordUpsSample(deviceId: number, s: UpsSample): Promise<void> {
	await withWriteLock(
		() => sql`INSERT INTO ups_samples (device_id, ts, charge, runtime, load, on_battery)
			VALUES (${deviceId}, ${s.ts}, ${s.charge}, ${s.runtime}, ${s.load}, ${s.onBattery ? 1 : 0})
			ON CONFLICT (device_id, ts) DO NOTHING`,
	);
}

/** Averages finished hours into the hourly table, and drops samples past their age. Safe to run as often as wanted. */
export async function rollupUpsSamples(now = Math.floor(Date.now() / 1000)): Promise<void> {
	const hour = now - (now % 3600);
	await withWriteLock(async () => {
		await sql`INSERT INTO ups_samples_1h (device_id, ts, charge, runtime, load, on_battery)
			SELECT device_id, ts - (ts % 3600), AVG(charge), AVG(runtime), AVG(load), MAX(on_battery)
			FROM ups_samples WHERE ts >= ${hour - MINUTE_KEEP_S} AND ts < ${hour}
			GROUP BY device_id, ts - (ts % 3600)
			ON CONFLICT (device_id, ts) DO NOTHING`;
		await sql`DELETE FROM ups_samples WHERE ts < ${now - MINUTE_KEEP_S}`;
		await sql`DELETE FROM ups_samples_1h WHERE ts < ${now - HOUR_KEEP_S}`;
		await sql`DELETE FROM ups_outages WHERE started_ms < ${(now - HOUR_KEEP_S) * 1000}`;
	});
}

export interface UpsSeries {
	from: number;
	to: number;
	step: number;
	/** Start of each bucket, in seconds. */
	t: number[];
	charge: (number | null)[];
	/** Minutes left on battery. */
	runtime: (number | null)[];
	load: (number | null)[];
	/** Times on battery, in seconds, from the outage log. */
	battery: { from: number; to: number }[];
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export async function readUpsSeries(deviceId: number, range: Range, now = Math.floor(Date.now() / 1000)): Promise<UpsSeries> {
	const { seconds, step } = UPS_RANGES[range];
	const to = now - (now % step) + step;
	const from = to - seconds;
	// Grouped by the first column: PostgreSQL does not see two uses of ${step} as the same expression, and refuses the query when the bucket is written out again.
	const rows: any[] =
		seconds <= 7 * 86_400
			? await sql`SELECT ts - (ts % ${step}) AS b, AVG(charge) AS charge, AVG(runtime) AS runtime, AVG(load) AS load FROM ups_samples
				WHERE device_id = ${deviceId} AND ts >= ${from} AND ts < ${to} GROUP BY 1`
			: await sql`SELECT ts - (ts % ${step}) AS b, AVG(charge) AS charge, AVG(runtime) AS runtime, AVG(load) AS load FROM ups_samples_1h
				WHERE device_id = ${deviceId} AND ts >= ${from} AND ts < ${to} GROUP BY 1`;
	const byBucket = new Map(rows.map((r) => [Number(r.b), r]));
	const series: UpsSeries = { from, to, step, t: [], charge: [], runtime: [], load: [], battery: [] };
	for (let b = from; b < to; b += step) {
		const r = byBucket.get(b);
		series.t.push(b);
		series.charge.push(r ? num(r.charge) : null);
		const runtime = r ? num(r.runtime) : null;
		series.runtime.push(runtime === null ? null : Math.round((runtime / 60) * 10) / 10);
		series.load.push(r ? num(r.load) : null);
	}
	for (const o of await listOutages(deviceId, 500)) {
		const end = Math.ceil((o.endedMs ?? o.lastMs) / 1000);
		const start = Math.floor(o.startedMs / 1000);
		if (end >= from && start < to) series.battery.push({ from: Math.max(from, start), to: Math.min(to, end) });
	}
	return series;
}

/** A power cut, as the controller saw it. */
export interface UpsOutage {
	id: number;
	deviceId: number;
	startedMs: number;
	/** The last reading on battery, which is the best end there is when the controller went down with the power. */
	lastMs: number;
	endedMs: number | null;
	minCharge: number | null;
	/** Seconds. */
	minRuntime: number | null;
	/** Hosts that began to shut down. */
	shutdowns: string[];
}

function toOutage(r: any): UpsOutage {
	let shutdowns: unknown = [];
	try {
		shutdowns = JSON.parse(String(r.shutdowns));
	} catch {}
	return {
		id: Number(r.id),
		deviceId: Number(r.device_id),
		startedMs: Number(r.started_ms),
		lastMs: Number(r.last_ms),
		endedMs: r.ended_ms === null ? null : Number(r.ended_ms),
		minCharge: num(r.min_charge),
		minRuntime: num(r.min_runtime),
		shutdowns: Array.isArray(shutdowns) ? shutdowns.filter((s): s is string => typeof s === "string") : [],
	};
}

export async function listOutages(deviceId: number, limit = 50): Promise<UpsOutage[]> {
	return (await sql`SELECT * FROM ups_outages WHERE device_id = ${deviceId} ORDER BY started_ms DESC LIMIT ${limit}`).map(toOutage);
}

export async function openOutage(deviceId: number): Promise<UpsOutage | null> {
	const [r] = await sql`SELECT * FROM ups_outages WHERE device_id = ${deviceId} AND ended_ms IS NULL ORDER BY started_ms DESC LIMIT 1`;
	return r ? toOutage(r) : null;
}

export async function startOutage(deviceId: number, atMs: number, charge: number | null, runtime: number | null): Promise<number> {
	const [r] = await withWriteLock(
		() => sql`INSERT INTO ups_outages (device_id, started_ms, last_ms, min_charge, min_runtime)
			VALUES (${deviceId}, ${atMs}, ${atMs}, ${charge}, ${runtime}) RETURNING id`,
	);
	return Number(r.id);
}

/** Notes a reading on battery: the lowest charge and runtime so far, and that the outage still lasts. */
export async function updateOutage(o: UpsOutage, atMs: number, charge: number | null, runtime: number | null): Promise<UpsOutage> {
	const low = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
	const next = { ...o, lastMs: Math.max(o.lastMs, atMs), minCharge: low(o.minCharge, charge), minRuntime: low(o.minRuntime, runtime) };
	await withWriteLock(
		() => sql`UPDATE ups_outages SET last_ms = ${next.lastMs}, min_charge = ${next.minCharge}, min_runtime = ${next.minRuntime} WHERE id = ${o.id}`,
	);
	return next;
}

export async function endOutage(id: number, atMs: number): Promise<void> {
	await withWriteLock(() => sql`UPDATE ups_outages SET ended_ms = ${atMs} WHERE id = ${id}`);
}

export async function addShutdown(o: UpsOutage, host: string): Promise<UpsOutage> {
	if (o.shutdowns.includes(host)) return o;
	const next = { ...o, shutdowns: [...o.shutdowns, host] };
	await withWriteLock(() => sql`UPDATE ups_outages SET shutdowns = ${JSON.stringify(next.shutdowns)} WHERE id = ${o.id}`);
	return next;
}

/** Hourly samples on line power with a full battery, for the battery hint. */
export async function fullBatteryHours(deviceId: number): Promise<{ ts: number; runtime: number; load: number }[]> {
	const rows = await sql`SELECT ts, runtime, load FROM ups_samples_1h
		WHERE device_id = ${deviceId} AND on_battery = 0 AND charge >= 98 AND runtime > 0 AND load > 0 ORDER BY ts`;
	return rows.map((r: any) => ({ ts: Number(r.ts), runtime: Number(r.runtime), load: Number(r.load) }));
}

function median(values: number[]): number {
	const s = [...values].sort((a, b) => a - b);
	const mid = Math.floor(s.length / 2);
	return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * How the battery holds up: the runtime a full battery promises, scaled by load (runtime roughly halves when the load
 * doubles), over the last 14 days against the first 14 days on record. Needs 60 days between them, and the UPS's own
 * estimate is only a model, so it is a hint, not a measurement.
 */
export function batteryHint(hours: { ts: number; runtime: number; load: number }[]): { dropPercent: number; since: number } | null {
	if (hours.length < 48) return null;
	const first = hours[0]!.ts;
	const last = hours[hours.length - 1]!.ts;
	if (last - first < 74 * 86_400) return null;
	const score = (h: { runtime: number; load: number }) => h.runtime * h.load;
	const early = hours.filter((h) => h.ts < first + 14 * 86_400).map(score);
	const recent = hours.filter((h) => h.ts > last - 14 * 86_400).map(score);
	if (early.length < 24 || recent.length < 24) return null;
	const before = median(early);
	const now = median(recent);
	if (before <= 0) return null;
	return { dropPercent: Math.round(((before - now) / before) * 100), since: first };
}
