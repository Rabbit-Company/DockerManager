import type { MetricsSample } from "../../shared/protocol.ts";
import { keepsHistory } from "./filesystems.ts";
import { sql, withWriteLock } from "./index.ts";

/** Host rows use an empty target, container rows the container name, which stays the same when compose recreates it. */
export const HOST_TARGET = "";
/**
 * Filesystem rows use fs: and the mount point, which no container name can start with. They reuse the memory
 * columns: mem is the space used and mem_limit the usable size, used plus available, so their share matches the
 * Filesystems list and the full disk alert.
 */
export const FS_TARGET = "fs:";

export interface MetricRow {
	host_id: number;
	target: string;
	ts: number;
	cpu: number | null;
	cpu_max: number | null;
	mem: number | null;
	mem_max: number | null;
	mem_limit: number | null;
	net_rx: number | null;
	net_tx: number | null;
	blk_read: number | null;
	blk_write: number | null;
	pids: number | null;
	samples: number;
}

export interface Retention {
	rawHours: number;
	minuteDays: number;
	hourDays: number;
}

export const DEFAULT_RETENTION: Retention = { rawHours: 24, minuteDays: 14, hourDays: 365 };

const finite = (value: number | null | undefined): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** Leaves out filesystems whose history was turned off for this host. */
export function rowsFromSample(hostId: number, sample: MetricsSample, keepFilesystem: (mount: string) => boolean = () => true): MetricRow[] {
	const ts = Math.floor(sample.t);
	const rows: MetricRow[] = [];
	if (sample.host) {
		const h = sample.host;
		rows.push({
			host_id: hostId,
			target: HOST_TARGET,
			ts,
			cpu: finite(h.cpu),
			cpu_max: finite(h.cpu),
			mem: finite(h.mem),
			mem_max: finite(h.mem),
			mem_limit: finite(h.memTotal),
			net_rx: finite(h.netRx),
			net_tx: finite(h.netTx),
			blk_read: finite(h.blkRead),
			blk_write: finite(h.blkWrite),
			pids: null,
			samples: 1,
		});
		const mounts = new Set<string>();
		for (const f of h.filesystems ?? []) {
			const target = `${FS_TARGET}${f.mount}`;
			if (typeof f.mount !== "string" || target.length > 255 || mounts.has(f.mount) || !keepFilesystem(f.mount)) continue;
			mounts.add(f.mount);
			const used = finite(f.used);
			const avail = finite(f.avail);
			rows.push({
				host_id: hostId,
				target,
				ts,
				cpu: null,
				cpu_max: null,
				mem: used,
				mem_max: used,
				mem_limit: used !== null && avail !== null ? used + avail : null,
				net_rx: null,
				net_tx: null,
				blk_read: null,
				blk_write: null,
				pids: null,
				samples: 1,
			});
		}
	}
	const seen = new Set<string>();
	for (const c of sample.containers) {
		if (typeof c.name !== "string" || c.name.length === 0 || c.name.length > 255 || seen.has(c.name)) continue;
		seen.add(c.name);
		rows.push({
			host_id: hostId,
			target: c.name,
			ts,
			cpu: finite(c.cpu),
			cpu_max: finite(c.cpu),
			mem: finite(c.mem),
			mem_max: finite(c.mem),
			mem_limit: finite(c.memLimit),
			net_rx: finite(c.netRx),
			net_tx: finite(c.netTx),
			blk_read: finite(c.blkRead),
			blk_write: finite(c.blkWrite),
			pids: finite(c.pids),
			samples: 1,
		});
	}
	return rows;
}

type Level = "1m" | "1h";
const SIZE: Record<Level, number> = { "1m": 60, "1h": 3600 };
const INSERT_CHUNK = 500;
/** Samples still arriving for the current minute are left for the next run. */
const SETTLE_SECONDS = 20;

function source(level: Level) {
	return level === "1m" ? sql`metrics_raw` : sql`metrics_1m`;
}

function destination(level: Level) {
	return level === "1m" ? sql`metrics_1m` : sql`metrics_1h`;
}

/**
 * Buffers incoming samples and writes them in batches, rolls raw rows up into
 * minutes and minutes into hours, and deletes rows past their retention.
 * Samples that arrive late, such as a replay after a disconnect, mark their
 * buckets dirty so the next rollup computes them again.
 */
export class MetricsStore {
	private queue: MetricRow[] = [];
	private dirty: Record<Level, number> = { "1m": Infinity, "1h": Infinity };
	private done: Record<Level, number> | null = null;
	private flushing: Promise<void> | null = null;

	constructor(readonly retention: Retention = DEFAULT_RETENTION) {}

	add(hostId: number, samples: MetricsSample[]): void {
		const keep = (mount: string) => keepsHistory(hostId, mount);
		for (const sample of samples) this.queue.push(...rowsFromSample(hostId, sample, keep));
	}

	get pending(): number {
		return this.queue.length;
	}

	flush(): Promise<void> {
		if (this.flushing) return this.flushing.then(() => this.flush());
		if (this.queue.length === 0) return Promise.resolve();
		const rows = this.queue;
		this.queue = [];
		this.flushing = this.write(rows).finally(() => (this.flushing = null));
		return this.flushing;
	}

	private async write(rows: MetricRow[]): Promise<void> {
		const done = await this.watermarks();
		let oldest = Infinity;
		for (const row of rows) if (row.ts < oldest) oldest = row.ts;
		await withWriteLock(() =>
			sql.begin(async (tx) => {
				for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
					await tx`INSERT INTO metrics_raw ${sql(rows.slice(i, i + INSERT_CHUNK))} ON CONFLICT DO NOTHING`;
				}
			}),
		);
		if (oldest < done["1m"]) this.dirty["1m"] = Math.min(this.dirty["1m"], oldest);
	}

	private async watermarks(): Promise<Record<Level, number>> {
		if (this.done) return this.done;
		const rows: { level: string; done_until: number | string }[] = await sql`SELECT level, done_until FROM metric_rollups`;
		const done: Record<Level, number> = { "1m": 0, "1h": 0 };
		for (const row of rows) if (row.level === "1m" || row.level === "1h") done[row.level] = Number(row.done_until);
		this.done = done;
		return done;
	}

	private async rollLevel(level: Level, until: number): Promise<void> {
		const done = await this.watermarks();
		const size = SIZE[level];
		const to = Math.floor(until / size) * size;
		const start = Math.min(done[level], this.dirty[level]);
		const from = Math.floor(start / size) * size;
		if (from >= to) return;
		this.dirty[level] = Infinity;
		await withWriteLock(() =>
			sql.begin(async (tx) => {
				await tx`DELETE FROM ${destination(level)} WHERE ts >= ${from} AND ts < ${to}`;
				await tx`
					INSERT INTO ${destination(level)} (host_id, target, ts, cpu, cpu_max, mem, mem_max, mem_limit, net_rx, net_tx, blk_read, blk_write, pids, samples)
					SELECT host_id, target, ts - (ts % ${size}), AVG(cpu), MAX(cpu_max), AVG(mem), MAX(mem_max), MAX(mem_limit),
						AVG(net_rx), AVG(net_tx), AVG(blk_read), AVG(blk_write), MAX(pids), SUM(samples)
					FROM ${source(level)}
					WHERE ts >= ${from} AND ts < ${to}
					GROUP BY host_id, target, 3`;
				await tx`
					INSERT INTO metric_rollups (level, done_until) VALUES (${level}, ${to})
					ON CONFLICT (level) DO UPDATE SET done_until = excluded.done_until`;
			}),
		);
		done[level] = Math.max(done[level], to);
		if (level === "1m") this.dirty["1h"] = Math.min(this.dirty["1h"], from);
	}

	async rollup(now = Math.floor(Date.now() / 1000)): Promise<void> {
		await this.flush();
		await this.rollLevel("1m", now - SETTLE_SECONDS);
		const done = await this.watermarks();
		await this.rollLevel("1h", done["1m"]);
	}

	async prune(now = Math.floor(Date.now() / 1000)): Promise<void> {
		const r = this.retention;
		await withWriteLock(async () => {
			await sql`DELETE FROM metrics_raw WHERE ts < ${now - r.rawHours * 3600}`;
			await sql`DELETE FROM metrics_1m WHERE ts < ${now - r.minuteDays * 86_400}`;
			await sql`DELETE FROM metrics_1h WHERE ts < ${now - r.hourDays * 86_400}`;
		});
	}
}

export const RANGES = {
	"1h": { seconds: 3600, level: "raw", step: 10 },
	"6h": { seconds: 6 * 3600, level: "raw", step: 60 },
	"24h": { seconds: 86_400, level: "1m", step: 300 },
	"7d": { seconds: 7 * 86_400, level: "1m", step: 1800 },
	"30d": { seconds: 30 * 86_400, level: "1h", step: 7200 },
	"1y": { seconds: 365 * 86_400, level: "1h", step: 86_400 },
} as const;

export type Range = keyof typeof RANGES;

export function isRange(value: string | null | undefined): value is Range {
	return typeof value === "string" && Object.hasOwn(RANGES, value);
}

/** What a page with charts opens on: a named range, and a zoomed window inside it when the link asked for one. */
export interface ChartView {
	range: Range;
	/** In seconds. */
	window: { from: number; to: number } | null;
}

/**
 * Reads range, from and to of a page address. A window needs from and to in whole seconds, from before to.
 * It is narrowed to end by now and widened to MIN_WINDOW, and the range grows to the shortest that holds
 * its start, so a link from an alert still opens on the right span days later.
 */
/** Without a range in the link, charts open on `fallback`, the range the user picked in Settings. */
export function chartView(params: URLSearchParams, now = Math.floor(Date.now() / 1000), fallback: Range = "1h"): ChartView {
	const asked = params.get("range");
	let range: Range = isRange(asked) ? asked : fallback;
	const from = Number(params.get("from"));
	let to = Number(params.get("to"));
	if (!params.has("from") || !params.has("to") || !Number.isInteger(from) || !Number.isInteger(to) || to <= from) return { range, window: null };
	to = Math.min(to, now);
	const start = Math.min(from, to - MIN_WINDOW);
	const ranges = Object.keys(RANGES) as Range[];
	const fits = (r: Range) => start >= now - RANGES[r].seconds;
	if (!fits(range)) {
		const wider = ranges.find((r) => RANGES[r].seconds > RANGES[range].seconds && fits(r));
		if (!wider) return { range, window: null };
		range = wider;
	}
	return { range, window: { from: start, to } };
}

export interface Series {
	/** The named range, or null for a window picked by zooming. */
	range: Range | null;
	step: number;
	from: number;
	to: number;
	t: number[];
	cpu: (number | null)[];
	cpuMax: (number | null)[];
	mem: (number | null)[];
	memMax: (number | null)[];
	memLimit: (number | null)[];
	netRx: (number | null)[];
	netTx: (number | null)[];
	blkRead: (number | null)[];
	blkWrite: (number | null)[];
	pids: (number | null)[];
	/** Only for the host: one entry per filesystem with history in this span, in the same buckets. */
	filesystems?: FilesystemSeries[];
}

export interface FilesystemSeries {
	mount: string;
	used: (number | null)[];
	/** Used plus available. */
	size: (number | null)[];
}

const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

type Table = "raw" | Level;

/** One point per step across the whole range, with null where nothing was recorded, so gaps show as gaps. */
export async function readSeries(hostId: number, target: string, range: Range, now = Math.floor(Date.now() / 1000)): Promise<Series> {
	const { seconds, level, step } = RANGES[range];
	const to = Math.floor(now / step) * step + step;
	const from = to - Math.ceil(seconds / step) * step;
	return query(hostId, target, range, level, step, from, to);
}

/** Steps a zoomed window may use. Each is a whole multiple of the table it reads, so buckets line up with stored rows. */
const WINDOW_STEPS = [10, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10_800, 21_600, 43_200, 86_400];
/** Enough points to fill a full screen chart without drawing more than a pixel can show. */
export const WINDOW_POINTS = 720;
/** The narrowest window, a few raw samples. */
export const MIN_WINDOW = 60;

/**
 * A window chosen by zooming, read from the finest table that still holds its start,
 * with the smallest step that keeps it within WINDOW_POINTS points.
 */
export async function readWindow(
	hostId: number,
	target: string,
	fromTime: number,
	toTime: number,
	retention: Retention = DEFAULT_RETENTION,
	now = Math.floor(Date.now() / 1000),
): Promise<Series> {
	const level: Table = fromTime >= now - retention.rawHours * 3600 ? "raw" : fromTime >= now - retention.minuteDays * 86_400 ? "1m" : "1h";
	const least = level === "raw" ? 10 : level === "1m" ? 60 : 3600;
	const span = Math.max(MIN_WINDOW, toTime - fromTime);
	const step = WINDOW_STEPS.find((s) => s >= least && s % least === 0 && span / s <= WINDOW_POINTS) ?? WINDOW_STEPS[WINDOW_STEPS.length - 1]!;
	const from = Math.floor(fromTime / step) * step;
	const to = Math.ceil(toTime / step) * step;
	return query(hostId, target, null, level, step, from, Math.max(to, from + step));
}

/** Every filesystem of a host that has rows in the span, ordered by mount point, with gaps as null. */
async function filesystemSeries(hostId: number, level: Table, step: number, from: number, to: number): Promise<FilesystemSeries[]> {
	const table = level === "raw" ? sql`metrics_raw` : level === "1m" ? sql`metrics_1m` : sql`metrics_1h`;
	const rows: { target: string; b: number | string; used: unknown; size: unknown }[] = await sql`
		SELECT target, ts - (ts % ${step}) AS b, AVG(mem) AS used, MAX(mem_limit) AS size
		FROM ${table}
		WHERE host_id = ${hostId} AND target LIKE ${`${FS_TARGET}%`} AND ts >= ${from} AND ts < ${to}
		GROUP BY 1, 2`;
	const byMount = new Map<string, Map<number, { used: number | null; size: number | null }>>();
	for (const r of rows) {
		const mount = r.target.slice(FS_TARGET.length);
		if (!byMount.has(mount)) byMount.set(mount, new Map());
		byMount.get(mount)!.set(Number(r.b), { used: num(r.used), size: num(r.size) });
	}
	return [...byMount.keys()]
		.sort((a, b) => a.localeCompare(b))
		.map((mount) => {
			const buckets = byMount.get(mount)!;
			const out: FilesystemSeries = { mount, used: [], size: [] };
			for (let b = from; b < to; b += step) {
				out.used.push(buckets.get(b)?.used ?? null);
				out.size.push(buckets.get(b)?.size ?? null);
			}
			return out;
		});
}

async function query(hostId: number, target: string, range: Range | null, level: Table, step: number, from: number, to: number): Promise<Series> {
	const table = level === "raw" ? sql`metrics_raw` : level === "1m" ? sql`metrics_1m` : sql`metrics_1h`;
	const rows: Record<string, unknown>[] = await sql`
		SELECT ts - (ts % ${step}) AS b, AVG(cpu) AS cpu, MAX(cpu_max) AS cpu_max, AVG(mem) AS mem, MAX(mem_max) AS mem_max, MAX(mem_limit) AS mem_limit,
			AVG(net_rx) AS net_rx, AVG(net_tx) AS net_tx, AVG(blk_read) AS blk_read, AVG(blk_write) AS blk_write, MAX(pids) AS pids
		FROM ${table}
		WHERE host_id = ${hostId} AND target = ${target} AND ts >= ${from} AND ts < ${to}
		GROUP BY 1
		ORDER BY 1`;
	const byBucket = new Map(rows.map((r) => [Number(r.b), r]));
	const out: Series = {
		range,
		step,
		from,
		to,
		t: [],
		cpu: [],
		cpuMax: [],
		mem: [],
		memMax: [],
		memLimit: [],
		netRx: [],
		netTx: [],
		blkRead: [],
		blkWrite: [],
		pids: [],
	};
	if (target === HOST_TARGET) out.filesystems = await filesystemSeries(hostId, level, step, from, to);
	for (let b = from; b < to; b += step) {
		const r = byBucket.get(b);
		out.t.push(b);
		out.cpu.push(num(r?.cpu));
		out.cpuMax.push(num(r?.cpu_max));
		out.mem.push(num(r?.mem));
		out.memMax.push(num(r?.mem_max));
		out.memLimit.push(num(r?.mem_limit));
		out.netRx.push(num(r?.net_rx));
		out.netTx.push(num(r?.net_tx));
		out.blkRead.push(num(r?.blk_read));
		out.blkWrite.push(num(r?.blk_write));
		out.pids.push(num(r?.pids));
	}
	return out;
}
