import { readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import type { AtaDrive, BlockDisk, DiskManagement, DormantArray, MdArray, MdMember, NvmeDrive, SelfTestState, StorageReport } from "../shared/protocol.ts";
import { fstabMounts, inFstab, inMdadmConf, mdadmConfPath, normalizeUuid, parseBlkid, parseExamine, parseExport } from "./mdconf.ts";
import { execCommand, type SystemExec } from "./system.ts";
import type { CheckHistory } from "./checks.ts";
import { arrayUse, disksOf, readBlockInfo, type BlockInfo } from "./disks.ts";

type SmartResult = { stdout: string; stderr: string; code: number };
export type SmartRunner = (device: string, args?: string[]) => Promise<SmartResult>;

const NVME_ARGS = ["-j", "-H", "-A", "-i", "-l", "selftest"];
/** `-n standby` leaves a spun-down hard drive asleep instead of waking it every few minutes. -c holds a running self-test. */
const ATA_ARGS = ["-j", "-H", "-A", "-i", "-c", "-l", "devstat", "-l", "selftest", "-n", "standby"];

export async function runSmartctl(device: string, args: string[] = NVME_ARGS): Promise<SmartResult> {
	const proc = Bun.spawn(["smartctl", ...args, device], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const timer = setTimeout(() => proc.kill(), 15_000);
	try {
		const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { stdout, stderr, code };
	} finally {
		clearTimeout(timer);
	}
}

function number(value: unknown): number | null {
	const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>).value : value;
	const result = typeof raw === "number" || (typeof raw === "string" && /^\d+$/.test(raw)) ? Number(raw) : NaN;
	return Number.isSafeInteger(result) && result >= 0 ? result : null;
}

function object(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** ATA self-test status codes: the high nibble of the status value. 15 is a test that runs now. */
function ataResult(status: number): "passed" | "failed" | "aborted" | null {
	const code = status >> 4;
	if (code === 15) return null;
	if (code === 0) return "passed";
	if (code === 1 || code === 2) return "aborted";
	return "failed";
}

function testKind(name: string): "short" | "long" | "other" {
	return /short/i.test(name) ? "short" : /extended|long/i.test(name) ? "long" : "other";
}

/** The self-test log of a SATA drive, from `-c -l selftest`. Null when the drive keeps none. */
export function ataSelfTest(data: Record<string, unknown>): SelfTestState | null {
	const log = object(object(data.ata_smart_self_test_log).standard);
	const current = object(object(object(data.ata_smart_data).self_test).status);
	const runningCode = number(current.value);
	const remaining = number(current.remaining_percent);
	const running = runningCode !== null && runningCode >> 4 === 15 ? 100 - (remaining ?? 100) : null;
	if (!("table" in log) && running === null && !("ata_smart_self_test_log" in data)) return null;
	let last: SelfTestState["last"] = null;
	for (const entry of list(log.table)) {
		const status = object(entry.status);
		const code = number(status.value);
		const result = code === null ? null : ataResult(code);
		if (!result) continue;
		last = { kind: testKind(String(object(entry.type).string ?? "")), result, powerOnHours: number(entry.lifetime_hours) };
		break;
	}
	return { last, running };
}

/** NVMe self-test results: 0 passed, 5 to 7 failed, 15 an unused entry, the rest aborted. */
export function nvmeSelfTest(data: Record<string, unknown>): SelfTestState | null {
	if (!("nvme_self_test_log" in data)) return null;
	const log = object(data.nvme_self_test_log);
	const operation = number(object(log.current_self_test_operation).value);
	const running = operation !== null && operation > 0 ? (number(log.current_self_test_completion_percent) ?? 0) : null;
	let last: SelfTestState["last"] = null;
	for (const entry of list(log.table)) {
		const code = number(object(entry.self_test_result).value);
		if (code === null || code === 15) continue;
		const kind = number(object(entry.self_test_code).value);
		last = {
			kind: kind === 1 ? "short" : kind === 2 ? "long" : "other",
			result: code === 0 ? "passed" : code >= 5 && code <= 7 ? "failed" : "aborted",
			powerOnHours: number(entry.power_on_hours),
		};
		break;
	}
	return { last, running };
}

export function parseSmartctl(device: string, text: string): NvmeDrive {
	const data = object(JSON.parse(text));
	const health = object(data.nvme_smart_health_information_log);
	if (["critical_warning", "available_spare", "percentage_used", "media_errors"].every((key) => number(health[key]) === null))
		throw new Error("NVMe health data was not returned.");
	const capacity = object(data.user_capacity);
	const status = object(data.smart_status);
	const units = number(health.data_units_written);
	const written = units === null ? null : units * 512_000;
	return {
		device,
		model: typeof data.model_name === "string" ? data.model_name : typeof data.model_number === "string" ? data.model_number : null,
		serial: typeof data.serial_number === "string" ? data.serial_number : null,
		capacityBytes: number(capacity.bytes),
		passed: typeof status.passed === "boolean" ? status.passed : null,
		criticalWarning: number(health.critical_warning),
		temperatureC: number(health.temperature),
		sparePercent: number(health.available_spare),
		spareThresholdPercent: number(health.available_spare_threshold),
		usedPercent: number(health.percentage_used),
		mediaErrors: number(health.media_errors),
		errorLogEntries: number(health.num_err_log_entries),
		powerOnHours: number(health.power_on_hours),
		dataWrittenBytes: written !== null && Number.isSafeInteger(written) ? written : null,
		selfTest: nvmeSelfTest(data),
		error: null,
	};
}

function list(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value) ? value.map(object) : [];
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function emptyAta(device: string, smart: AtaDrive["smart"], error: string | null): AtaDrive {
	return {
		device,
		model: null,
		serial: null,
		capacityBytes: null,
		kind: null,
		transport: null,
		smart,
		asleep: false,
		passed: null,
		temperatureC: null,
		powerOnHours: null,
		reallocated: null,
		pending: null,
		uncorrectable: null,
		usedPercent: null,
		error,
	};
}

/** A SATA or SAS drive from `smartctl -j`. Returns "asleep" when the drive was spun down and smartctl left it alone. */
export function parseAta(device: string, raw: string, stderr = ""): AtaDrive | "asleep" {
	if (/\b(STANDBY|SLEEP) mode\b/i.test(`${raw}\n${stderr}`)) return "asleep";
	const data = object(JSON.parse(raw));
	if (object(data.smart_support).available === false) return emptyAta(device, "unsupported", null);
	const attributes = list(object(data.ata_smart_attributes).table);
	const attribute = (id: number) => {
		const found = attributes.find((a) => a.id === id);
		return found ? number(object(found.raw).value) : null;
	};
	const scsi = "scsi_grown_defect_list" in data || "scsi_error_counter_log" in data;
	const status = object(data.smart_status);
	if (typeof status.passed !== "boolean" && attributes.length === 0 && !scsi) throw new Error("SMART data was not returned.");
	let usedPercent: number | null = null;
	for (const page of list(object(data.ata_device_statistics).pages))
		for (const entry of list(page.table)) if (entry.name === "Percentage Used Endurance Indicator") usedPercent = number(entry.value);
	let uncorrectable = attribute(198);
	if (scsi) {
		const log = object(data.scsi_error_counter_log);
		const counts = ["read", "write", "verify"].map((k) => number(object(log[k]).total_uncorrected_errors)).filter((n): n is number => n !== null);
		uncorrectable = counts.length > 0 ? counts.reduce((a, b) => a + b, 0) : null;
	}
	const rotation = typeof data.rotation_rate === "number" ? data.rotation_rate : null;
	const protocol = object(data.device).protocol;
	return {
		device,
		model: text(data.model_name) ?? text(data.scsi_model_name) ?? text(data.product),
		serial: text(data.serial_number),
		capacityBytes: number(object(data.user_capacity).bytes),
		kind: rotation === null ? null : rotation === 0 ? "ssd" : "hdd",
		transport: protocol === "ATA" ? "sata" : protocol === "SCSI" ? "sas" : null,
		smart: "ok",
		asleep: false,
		passed: typeof status.passed === "boolean" ? status.passed : null,
		temperatureC: number(object(data.temperature).current),
		powerOnHours: number(object(data.power_on_time).hours),
		reallocated: scsi ? number(data.scsi_grown_defect_list) : attribute(5),
		pending: scsi ? null : attribute(197),
		uncorrectable,
		usedPercent,
		selfTest: ataSelfTest(data),
		error: null,
	};
}

function unreadable(device: string, error: string): NvmeDrive {
	return {
		device,
		model: null,
		serial: null,
		capacityBytes: null,
		passed: null,
		criticalWarning: null,
		temperatureC: null,
		sparePercent: null,
		spareThresholdPercent: null,
		usedPercent: null,
		mediaErrors: null,
		errorLogEntries: null,
		powerOnHours: null,
		dataWrittenBytes: null,
		error,
	};
}

async function names(path: string): Promise<string[]> {
	return readdir(path).catch(() => []);
}

async function value(path: string): Promise<string> {
	return (await readFile(path, "utf8").catch(() => "")).trim();
}

/** Each member's role, from md/dev-<name>/state and slot. */
async function memberStates(md: string): Promise<MdMember[]> {
	const out: MdMember[] = [];
	for (const entry of (await names(md)).filter((name) => name.startsWith("dev-")).sort()) {
		const slot = await value(join(md, entry, "slot"));
		out.push({ name: entry.slice(4), state: await value(join(md, entry, "state")), slot: number(slot) });
	}
	return out;
}

/** "1234 / 5678" sectors done while a resync, rebuild or check runs, "none" otherwise. */
function syncProgress(completed: string, speedKiB: string): Pick<MdArray, "progress" | "speedBytes" | "secondsLeft"> {
	const m = /^(\d+)\s*\/\s*(\d+)$/.exec(completed);
	if (!m) return { progress: null, speedBytes: null, secondsLeft: null };
	const done = Number(m[1]);
	const total = Number(m[2]);
	const speed = number(speedKiB);
	const speedBytes = speed === null ? null : speed * 1024;
	return {
		progress: total > 0 ? Math.min(1, done / total) : null,
		speedBytes,
		secondsLeft: speedBytes && total > done ? Math.round(((total - done) * 512) / speedBytes) : null,
	};
}

/** Names from /dev/md, such as tank for /dev/md/tank pointing at md127, keyed by kernel name. */
async function arrayNames(dev: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const name of await names(join(dev, "md"))) {
		const target = await readlink(join(dev, "md", name)).catch(() => null);
		if (target) out.set(target.split("/").pop()!, name);
	}
	return out;
}

export async function readArrays(root = "/sys", dev = "/dev"): Promise<MdArray[]> {
	const result: MdArray[] = [];
	const named = await arrayNames(dev);
	for (const device of (await names(join(root, "block"))).filter((name) => /^md\d+$/.test(name)).sort()) {
		const path = join(root, "block", device);
		const md = join(path, "md");
		const level = await value(join(md, "level"));
		if (!level) continue;
		const sectors = number(await value(join(path, "size")));
		const mismatches = await value(join(md, "mismatch_cnt"));
		result.push({
			device: `/dev/${device}`,
			level,
			state: await value(join(md, "array_state")),
			raidDisks: number(await value(join(md, "raid_disks"))),
			degraded: number(await value(join(md, "degraded"))),
			syncAction: await value(join(md, "sync_action")),
			members: (await names(join(path, "slaves"))).sort(),
			name: named.get(device) ?? null,
			sizeBytes: sectors === null ? null : sectors * 512,
			memberStates: await memberStates(md),
			...syncProgress(await value(join(md, "sync_completed")), await value(join(md, "sync_speed"))),
			mismatches: mismatches === "" ? null : number(mismatches),
		});
	}
	return result;
}

/** A resync, rebuild, reshape or check runs on one of the arrays. */
export function syncing(arrays: MdArray[]): boolean {
	return arrays.some((array) => array.syncAction !== "" && array.syncAction !== "idle" && array.syncAction !== "frozen");
}

/** SATA, SAS and USB disks go through the SCSI layer as sdX. NVMe is read on its own. */
async function ataDevices(root: string): Promise<{ name: string; usb: boolean }[]> {
	const out: { name: string; usb: boolean }[] = [];
	for (const name of (await names(join(root, "block"))).filter((n) => /^sd[a-z]+$/.test(n)).sort()) {
		const link = await readlink(join(root, "block", name)).catch(() => "");
		out.push({ name, usb: /\/usb\d*\//.test(link) });
	}
	return out;
}

async function readAta(root: string, run: SmartRunner, previous: AtaDrive[]): Promise<{ drives: AtaDrive[]; missing: boolean; failed: boolean }> {
	const drives: AtaDrive[] = [];
	let missing = false;
	let failed = false;
	for (const { name, usb } of await ataDevices(root)) {
		const device = `/dev/${name}`;
		try {
			const result = await run(device, ATA_ARGS);
			const parsed = parseAta(device, result.stdout, result.stderr);
			if (parsed === "asleep") {
				const last = previous.find((d) => d.device === device && d.smart === "ok");
				drives.push({ ...(last ?? emptyAta(device, "ok", null)), asleep: true });
			} else drives.push(parsed);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				missing = true;
				drives.push(emptyAta(device, "error", "Install smartmontools on this host."));
			} else if (usb) {
				drives.push(emptyAta(device, "unsupported", null));
			} else {
				failed = true;
				drives.push(emptyAta(device, "error", (err as Error).message.slice(0, 200)));
			}
		}
	}
	return { drives, missing, failed };
}

export interface StorageOptions {
	/** The last report, for drives that were asleep and for a quick read that keeps the drives. */
	previous?: StorageReport | null;
	/** False reads only the arrays and keeps the rest of the previous report, for live rebuild progress. */
	full?: boolean;
	blockInfo?: () => Promise<BlockInfo>;
	/** Can this agent change disks, and does it right now. */
	management?: () => DiskManagement;
	dev?: string;
	checks?: CheckHistory;
	/** Adds UUIDs, filesystems and boot persistence to the arrays and finds arrays that are not running. */
	describe?: ArrayDescriber;
}

export type ArrayDescriber = (arrays: MdArray[], disks: BlockDisk[]) => Promise<DormantArray[]>;

/** Filesystems an array can be mounted with from fstab. Anything else, such as LVM or swap on top, needs no fstab line of its own. */
const MOUNTABLE = new Set(["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs"]);

export function describeArrays(exec: SystemExec = execCommand, etc = "/etc"): ArrayDescriber {
	return async (arrays, disks) => {
		const fstab = await readFile(join(etc, "fstab"), "utf8").catch(() => "");
		const conf = await readFile(mdadmConfPath(etc), "utf8").catch(() => "");
		for (const array of arrays) {
			const md = parseExport((await exec(["mdadm", "--detail", "--export", array.device], { timeoutMs: 10_000 })).output);
			const fs = parseBlkid((await exec(["blkid", "-o", "export", array.device], { timeoutMs: 10_000 })).output);
			array.uuid = md.MD_UUID ?? null;
			array.filesystem = fs.TYPE ?? null;
			const sources = new Set([
				array.device,
				...(array.name ? [`/dev/md/${array.name}`] : []),
				...(fs.UUID ? [`UUID=${fs.UUID}`, `/dev/disk/by-uuid/${fs.UUID}`] : []),
				...(fs.LABEL ? [`LABEL=${fs.LABEL}`, `/dev/disk/by-label/${fs.LABEL}`] : []),
			]);
			const needsFstab = MOUNTABLE.has(fs.TYPE ?? "") && (array.layers ?? []).length === 0;
			const mounted = fstabMounts(fstab);
			array.persistent = {
				mdadmConf: array.uuid !== null && inMdadmConf(conf, array.uuid),
				fstab: !needsFstab || inFstab(fstab, sources) || (array.mounts ?? []).some((m) => mounted.includes(m)),
			};
		}
		if (!disks.some((d) => d.reasons.includes("RAID member, array not running"))) return [];
		const running = new Set(arrays.flatMap((a) => (a.uuid ? [normalizeUuid(a.uuid)] : [])));
		const result = await exec(["mdadm", "--examine", "--scan", "--verbose"], { timeoutMs: 30_000 });
		return parseExamine(result.output).filter((e) => !running.has(normalizeUuid(e.uuid)));
	};
}

export async function readStorage(root = "/sys", run: SmartRunner = runSmartctl, options: StorageOptions = {}): Promise<StorageReport> {
	const previous = options.previous ?? null;
	const dev = options.dev ?? "/dev";
	const management = options.management?.();
	if (options.full === false && previous) {
		const arrays = (await readArrays(root, dev)).map((array) => {
			const before = previous.arrays.find((a) => a.device === array.device);
			return before
				? {
						...array,
						mounts: before.mounts,
						system: before.system,
						layers: before.layers,
						uuid: before.uuid,
						filesystem: before.filesystem,
						persistent: before.persistent,
					}
				: array;
		});
		await options.checks?.observe(previous.arrays, arrays);
		return { ...previous, takenAt: Date.now(), arrays, ...(management ? { management } : {}) };
	}
	const devices = (await names(join(root, "class", "nvme"))).filter((name) => /^nvme\d+$/.test(name)).sort();
	const drives: NvmeDrive[] = [];
	let smartctl: StorageReport["smartctl"] = "ok";
	for (const name of devices) {
		const device = `/dev/${name}`;
		try {
			const result = await run(device);
			drives.push(parseSmartctl(device, result.stdout));
		} catch (err) {
			const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
			smartctl = missing ? "missing" : "error";
			drives.push(unreadable(device, missing ? "Install smartmontools on this host." : (err as Error).message.slice(0, 200)));
		}
	}
	const ata = await readAta(root, run, previous?.ata ?? []);
	if (ata.missing) smartctl = "missing";
	else if (ata.failed && smartctl === "ok") smartctl = "error";
	let disks: BlockDisk[] = [];
	let info: BlockInfo | null = null;
	let inventoryError: string | null = null;
	try {
		info = await (options.blockInfo ?? (() => readBlockInfo()))();
		disks = disksOf(info);
	} catch (err) {
		inventoryError = (err as Error).message.slice(0, 300);
	}
	const arrays = await readArrays(root, dev);
	for (const array of arrays) {
		const use = info ? arrayUse(info, array.device.slice(5)) : null;
		if (use) Object.assign(array, { mounts: use.mounts, system: use.system, layers: use.layers });
	}
	let dormant: DormantArray[] = [];
	try {
		dormant = await (options.describe ?? describeArrays())(arrays, disks);
	} catch {}
	await options.checks?.observe(previous?.arrays ?? [], arrays);
	return { takenAt: Date.now(), smartctl, drives, arrays, ata: ata.drives, disks, inventoryError, dormant, ...(management ? { management } : {}) };
}

const FULL_MS = 5 * 60_000;
/** While an array rebuilds or checks, its progress is read this often. Drives are still read every five minutes. */
const SYNC_MS = 15_000;

export class StorageMonitor {
	last: StorageReport | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private busy = false;
	private stopped = true;
	private lastFull = 0;

	constructor(
		private readonly onReport: (report: StorageReport) => void,
		private readonly onError: (message: string) => void,
		private readonly read: (options: StorageOptions) => Promise<StorageReport> = (options) => readStorage(undefined, undefined, options),
		private readonly now: () => number = Date.now,
	) {}

	start(): void {
		this.stopped = false;
		void this.tick();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}

	/** The wait before the next reading: short while an array syncs, so its progress stays current. */
	nextDelay(): number {
		const untilFull = Number.isFinite(this.lastFull) ? Math.max(0, this.lastFull + FULL_MS - this.now()) : 0;
		return this.last && syncing(this.last.arrays) ? Math.min(SYNC_MS, untilFull) : untilFull;
	}

	/** Reads everything again soon, such as right after an array was created. */
	refresh(): void {
		this.lastFull = Number.NEGATIVE_INFINITY;
		if (!this.busy && !this.stopped) void this.tick();
	}

	async tick(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			const full = this.last === null || this.now() - this.lastFull >= FULL_MS;
			this.last = await this.read({ previous: this.last, full });
			if (full) this.lastFull = this.now();
			this.onReport(this.last);
		} catch (err) {
			this.onError(`Storage check failed: ${(err as Error).message}`);
			this.lastFull = this.now();
		} finally {
			this.busy = false;
			if (this.timer) clearTimeout(this.timer);
			this.timer = this.stopped ? null : setTimeout(() => void this.tick(), Math.max(1000, this.nextDelay()));
		}
	}
}
