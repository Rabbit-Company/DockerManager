import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAta, parseSmartctl, readStorage, StorageMonitor, syncing } from "../src/agent/storage.ts";
import type { StorageReport } from "../src/shared/protocol.ts";

const noDisks = {
	describe: async () => [],
	blockInfo: async () => ({ lsblk: '{"blockdevices":[]}', mounts: new Map(), swaps: new Set<string>(), byId: new Map() }),
};

const root = mkdtempSync(join(tmpdir(), "dm-storage-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const smart = JSON.stringify({
	model_name: "Example NVMe",
	serial_number: "SN123",
	user_capacity: { bytes: 1_000_000_000_000 },
	smart_status: { passed: true },
	nvme_smart_health_information_log: {
		critical_warning: 0,
		temperature: 42,
		available_spare: 98,
		available_spare_threshold: 10,
		percentage_used: 8,
		media_errors: { value: "0" },
		num_err_log_entries: { value: "2" },
		power_on_hours: { value: "1200" },
		data_units_written: { value: "2000000" },
	},
});

test("reads NVMe health and MD member status", async () => {
	mkdirSync(join(root, "class", "nvme", "nvme0"), { recursive: true });
	const md = join(root, "block", "md0");
	mkdirSync(join(md, "md"), { recursive: true });
	mkdirSync(join(md, "slaves", "nvme0n1p3"), { recursive: true });
	writeFileSync(join(md, "md", "level"), "raid1\n");
	writeFileSync(join(md, "md", "array_state"), "clean\n");
	writeFileSync(join(md, "md", "raid_disks"), "2\n");
	writeFileSync(join(md, "md", "degraded"), "1\n");
	writeFileSync(join(md, "md", "sync_action"), "idle\n");
	const report = await readStorage(root, async () => ({ stdout: smart, stderr: "", code: 8 }), noDisks);
	expect(report.smartctl).toBe("ok");
	expect(report.drives[0]).toMatchObject({ device: "/dev/nvme0", serial: "SN123", usedPercent: 8, mediaErrors: 0, dataWrittenBytes: 1_024_000_000_000 });
	expect(report.arrays[0]).toMatchObject({ device: "/dev/md0", level: "raid1", raidDisks: 2, degraded: 1, members: ["nvme0n1p3"] });
});

test("reports missing smartctl without treating the drive as healthy", async () => {
	const report = await readStorage(
		root,
		async () => {
			throw Object.assign(new Error("not found"), { code: "ENOENT" });
		},
		noDisks,
	);
	expect(report.smartctl).toBe("missing");
	expect(report.drives[0]).toMatchObject({ passed: null, error: "Install smartmontools on this host." });
});

test("rejects a SMART result without NVMe health data", () => {
	expect(() => parseSmartctl("/dev/nvme0", "{}")).toThrow("NVMe health data");
	expect(() => parseSmartctl("/dev/nvme0", JSON.stringify({ nvme_smart_health_information_log: { other: 1 } }))).toThrow("NVMe health data");
});

const sata = JSON.stringify({
	device: { name: "/dev/sda", protocol: "ATA" },
	model_name: "WDC WD40EFRX-68N32N0",
	serial_number: "WD-WCC7K0000001",
	user_capacity: { bytes: 4_000_787_030_016 },
	rotation_rate: 5400,
	smart_support: { available: true, enabled: true },
	smart_status: { passed: true },
	temperature: { current: 34 },
	power_on_time: { hours: 31_000 },
	ata_smart_attributes: {
		table: [
			{ id: 5, name: "Reallocated_Sector_Ct", raw: { value: 8, string: "8" } },
			{ id: 197, name: "Current_Pending_Sector", raw: { value: 2, string: "2" } },
			{ id: 198, name: "Offline_Uncorrectable", raw: { value: 0, string: "0" } },
		],
	},
});

const ssd = JSON.stringify({
	device: { protocol: "ATA" },
	model_name: "Samsung SSD 870 EVO 1TB",
	serial_number: "S6P",
	rotation_rate: 0,
	smart_status: { passed: true },
	ata_smart_attributes: { table: [{ id: 5, raw: { value: 0 } }] },
	ata_device_statistics: { pages: [{ number: 7, table: [{ name: "Percentage Used Endurance Indicator", value: 4 }] }] },
});

const sas = JSON.stringify({
	device: { protocol: "SCSI" },
	scsi_model_name: "ST4000NM0025",
	serial_number: "Z1Z",
	rotation_rate: 7200,
	smart_status: { passed: true },
	temperature: { current: 38 },
	scsi_grown_defect_list: 3,
	scsi_error_counter_log: { read: { total_uncorrected_errors: 1 }, write: { total_uncorrected_errors: 0 }, verify: { total_uncorrected_errors: 0 } },
});

test("reads SATA, SSD and SAS health from smartctl", () => {
	expect(parseAta("/dev/sda", sata)).toMatchObject({
		model: "WDC WD40EFRX-68N32N0",
		serial: "WD-WCC7K0000001",
		kind: "hdd",
		transport: "sata",
		smart: "ok",
		passed: true,
		temperatureC: 34,
		powerOnHours: 31_000,
		reallocated: 8,
		pending: 2,
		uncorrectable: 0,
		usedPercent: null,
	});
	expect(parseAta("/dev/sdb", ssd)).toMatchObject({ kind: "ssd", usedPercent: 4, reallocated: 0, pending: null });
	expect(parseAta("/dev/sdc", sas)).toMatchObject({ model: "ST4000NM0025", transport: "sas", reallocated: 3, pending: null, uncorrectable: 1 });
});

test("tells a sleeping drive and a disk without SMART from a fault", () => {
	expect(parseAta("/dev/sda", "", "Device is in STANDBY mode, exit(2)")).toBe("asleep");
	expect(parseAta("/dev/sda", JSON.stringify({ smartctl: { messages: [{ string: "Device is in STANDBY mode, exit(2)" }] } }))).toBe("asleep");
	expect(parseAta("/dev/sda", JSON.stringify({ model_name: "QEMU HARDDISK", smart_support: { available: false } }))).toMatchObject({
		smart: "unsupported",
		error: null,
	});
	expect(() => parseAta("/dev/sda", JSON.stringify({ model_name: "x" }))).toThrow("SMART data was not returned");
});

test("reads SATA drives, keeps the last values while one sleeps, and leaves USB bridges without SMART alone", async () => {
	const sys = mkdtempSync(join(tmpdir(), "dm-ata-"));
	try {
		for (const name of ["sda", "sdb"]) mkdirSync(join(sys, "block", name), { recursive: true });
		let asleep = false;
		const run = async (device: string, args?: string[]) => {
			expect(args).toContain("standby");
			if (device === "/dev/sdb") throw new Error("Unknown USB bridge");
			return asleep ? { stdout: "", stderr: "Device is in STANDBY mode, exit(2)", code: 2 } : { stdout: sata, stderr: "", code: 0 };
		};
		const first = await readStorage(sys, run, noDisks);
		expect(first.smartctl).toBe("error");
		expect(first.ata?.map((d) => [d.device, d.smart, d.asleep])).toEqual([
			["/dev/sda", "ok", false],
			["/dev/sdb", "error", false],
		]);
		asleep = true;
		const second = await readStorage(sys, run, { ...noDisks, previous: first });
		expect(second.ata?.[0]).toMatchObject({ asleep: true, reallocated: 8, serial: "WD-WCC7K0000001" });
	} finally {
		rmSync(sys, { recursive: true, force: true });
	}
});

test("reads rebuild progress and member roles, and a quick read keeps the drives", async () => {
	const sys = mkdtempSync(join(tmpdir(), "dm-md-"));
	try {
		const md = join(sys, "block", "md2", "md");
		for (const name of ["sda1", "sdb1", "sdc1"]) mkdirSync(join(md, `dev-${name}`), { recursive: true });
		mkdirSync(join(sys, "block", "md2", "slaves"), { recursive: true });
		const files: Record<string, string> = {
			"block/md2/size": "7814037504",
			"block/md2/md/level": "raid5",
			"block/md2/md/array_state": "clean",
			"block/md2/md/raid_disks": "3",
			"block/md2/md/degraded": "1",
			"block/md2/md/sync_action": "recover",
			"block/md2/md/sync_completed": "1000000 / 4000000",
			"block/md2/md/sync_speed": "100000",
			"block/md2/md/mismatch_cnt": "0",
			"block/md2/md/dev-sda1/state": "in_sync",
			"block/md2/md/dev-sda1/slot": "0",
			"block/md2/md/dev-sdb1/state": "in_sync",
			"block/md2/md/dev-sdb1/slot": "1",
			"block/md2/md/dev-sdc1/state": "spare",
			"block/md2/md/dev-sdc1/slot": "none",
		};
		for (const [path, value] of Object.entries(files)) writeFileSync(join(sys, path), `${value}\n`);
		const report = await readStorage(sys, async () => ({ stdout: smart, stderr: "", code: 0 }), noDisks);
		const array = report.arrays[0]!;
		expect(array).toMatchObject({
			device: "/dev/md2",
			level: "raid5",
			sizeBytes: 7814037504 * 512,
			degraded: 1,
			progress: 0.25,
			speedBytes: 102_400_000,
			mismatches: 0,
		});
		expect(array.secondsLeft).toBe(Math.round((3_000_000 * 512) / 102_400_000));
		expect(array.memberStates).toEqual([
			{ name: "sda1", state: "in_sync", slot: 0 },
			{ name: "sdb1", state: "in_sync", slot: 1 },
			{ name: "sdc1", state: "spare", slot: null },
		]);
		expect(syncing(report.arrays)).toBe(true);
		let smartCalls = 0;
		const previous: StorageReport = { takenAt: 0, smartctl: "ok", drives: [], arrays: [], ata: [], disks: [] };
		const quick = await readStorage(sys, async () => (smartCalls++, { stdout: smart, stderr: "", code: 0 }), { previous, full: false });
		expect(smartCalls).toBe(0);
		expect(quick.arrays[0]?.progress).toBe(0.25);
	} finally {
		rmSync(sys, { recursive: true, force: true });
	}
});

test("reads every 15 seconds while an array rebuilds and every five minutes otherwise", async () => {
	let now = 1_000_000;
	const calls: boolean[] = [];
	let action = "recover";
	const monitor = new StorageMonitor(
		() => {},
		() => {},
		async (options) => {
			calls.push(options.full ?? true);
			return {
				takenAt: now,
				smartctl: "ok",
				drives: [],
				arrays: [{ device: "/dev/md0", level: "raid1", state: "clean", raidDisks: 2, degraded: 0, syncAction: action, members: [] }],
			};
		},
		() => now,
	);
	await monitor.tick();
	expect(monitor.nextDelay()).toBe(15_000);
	now += 15_000;
	await monitor.tick();
	action = "idle";
	now += 15_000;
	await monitor.tick();
	expect(monitor.nextDelay()).toBe(5 * 60_000 - 30_000);
	now += 5 * 60_000;
	await monitor.tick();
	expect(calls).toEqual([true, false, false, true]);
	monitor.stop();
});
