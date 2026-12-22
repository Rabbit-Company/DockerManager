import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hdparmValue, Spindown, spinningDrives } from "../src/agent/spindown.ts";
import { ataSelfTest, nvmeSelfTest } from "../src/agent/storage.ts";
import type { SystemExec } from "../src/agent/system.ts";
import { recordTestRun, testRuns } from "../src/controller/db/drives.ts";
import { createHost, enrollHost, getHost } from "../src/controller/db/hosts.ts";
import type { Hub, Socket } from "../src/controller/hub.ts";
import { dueTests, SelfTests } from "../src/controller/self-tests.ts";
import type { AtaDrive, StorageReport } from "../src/shared/protocol.ts";
import { get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

const DAY = 86_400_000;

const hdd = (device: string, serial: string, extra: Partial<AtaDrive> = {}): AtaDrive => ({
	device,
	model: "WDC WD40EFRX",
	serial,
	capacityBytes: 4e12,
	transport: "sata",
	kind: "hdd",
	smart: "ok",
	asleep: false,
	passed: true,
	temperatureC: 34,
	powerOnHours: 1000,
	reallocated: 0,
	pending: 0,
	uncorrectable: 0,
	usedPercent: null,
	selfTest: { last: null, running: null },
	error: null,
	...extra,
});

describe("self-test log", () => {
	test("reads the newest finished SATA test and one that runs", () => {
		const data = {
			ata_smart_data: { self_test: { status: { value: 0, passed: true } } },
			ata_smart_self_test_log: {
				standard: {
					table: [
						{ type: { value: 2, string: "Extended offline" }, status: { value: 121, string: "Completed: read failure", passed: false }, lifetime_hours: 990 },
						{ type: { value: 1, string: "Short offline" }, status: { value: 0, passed: true }, lifetime_hours: 900 },
					],
				},
			},
		};
		expect(ataSelfTest(data)).toEqual({ last: { kind: "long", result: "failed", powerOnHours: 990 }, running: null });
		const running = { ...data, ata_smart_data: { self_test: { status: { value: 249, remaining_percent: 90 } } } };
		expect(ataSelfTest(running)?.running).toBe(10);
		const aborted = { ata_smart_self_test_log: { standard: { table: [{ type: { string: "Short offline" }, status: { value: 33 }, lifetime_hours: 5 }] } } };
		expect(ataSelfTest(aborted)?.last).toEqual({ kind: "short", result: "aborted", powerOnHours: 5 });
		expect(ataSelfTest({ ata_smart_self_test_log: { standard: { count: 0 } } })).toEqual({ last: null, running: null });
		expect(ataSelfTest({})).toBeNull();
	});

	test("reads the NVMe self-test log", () => {
		const data = {
			nvme_self_test_log: {
				current_self_test_operation: { value: 0 },
				table: [
					{ self_test_code: { value: 2 }, self_test_result: { value: 7 }, power_on_hours: 4000 },
					{ self_test_code: { value: 1 }, self_test_result: { value: 0 }, power_on_hours: 3900 },
				],
			},
		};
		expect(nvmeSelfTest(data)).toEqual({ last: { kind: "long", result: "failed", powerOnHours: 4000 }, running: null });
		const running = { nvme_self_test_log: { current_self_test_operation: { value: 1 }, current_self_test_completion_percent: 40, table: [] } };
		expect(nvmeSelfTest(running)).toEqual({ last: null, running: 40 });
		expect(nvmeSelfTest({})).toBeNull();
	});
});

describe("self-test schedule", () => {
	const now = Date.UTC(2026, 11, 22, 2);
	const report = (ata: AtaDrive[], extra: Partial<StorageReport> = {}): StorageReport => ({
		takenAt: now,
		smartctl: "ok",
		drives: [],
		arrays: [],
		ata,
		...extra,
	});

	test("runs a long test every 4 weeks and a short one in the weeks between", () => {
		const a = hdd("/dev/sda", "A");
		expect(dueTests(report([a]), new Map(), now)).toEqual([{ device: "/dev/sda", drive: "A", kind: "long" }]);
		const afterLong = new Map([["A:long", now - 3 * DAY]]);
		expect(dueTests(report([a]), afterLong, now)).toEqual([]);
		const weekOn = new Map([["A:long", now - 8 * DAY]]);
		expect(dueTests(report([a]), weekOn, now)).toEqual([{ device: "/dev/sda", drive: "A", kind: "short" }]);
		weekOn.set("A:short", now - DAY);
		expect(dueTests(report([a]), weekOn, now)).toEqual([]);
	});

	test("skips drives that test now, cannot be read, or whose agent keeps no log, and waits for arrays", () => {
		const drives = [
			hdd("/dev/sda", "A", { selfTest: { last: null, running: 30 } }),
			hdd("/dev/sdb", "B", { smart: "error", error: "x" }),
			hdd("/dev/sdc", "C", { selfTest: undefined }),
			hdd("/dev/sdd", "D"),
		];
		expect(dueTests(report(drives), new Map(), now).map((t) => t.drive)).toEqual(["D"]);
		const syncing = report(drives, {
			arrays: [{ device: "/dev/md0", level: "raid1", state: "clean", raidDisks: 2, degraded: 0, syncAction: "check", members: [] } as never],
		});
		expect(dueTests(syncing, new Map(), now)).toEqual([]);
	});

	test("starts due tests at night on hosts that have them on, and remembers them", async () => {
		const { host, token } = await createHost(`nas-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "nas.lan");
		const asked: unknown[] = [];
		const hub = {
			isOnline: () => true,
			storage: (id: number) => (id === host.id ? report([hdd("/dev/sda", "A")]) : null),
			request: async (_id: number, method: string, params: unknown) => {
				asked.push({ method, params });
				return { ok: true };
			},
		} as unknown as Hub;
		const night = new Date(2026, 11, 22, 2).getTime();
		expect(await new SelfTests(hub, () => night).tick()).toBe(0);
		const { setSmartTests } = await import("../src/controller/db/drives.ts");
		await setSmartTests(host.id, true);
		expect(await new SelfTests(hub, () => new Date(2026, 11, 22, 14).getTime()).tick()).toBe(0);
		expect(await new SelfTests(hub, () => night).tick()).toBe(1);
		expect(asked).toEqual([{ method: "smart.test", params: { device: "/dev/sda", kind: "long" } }]);
		expect((await testRuns(host.id)).get("A:long")).toBe(night);
		await recordTestRun(host.id, "A", "long", night + 1);
		expect((await testRuns(host.id)).get("A:long")).toBe(night + 1);
	});
});

describe("spin-down", () => {
	test("maps idle minutes to hdparm values", () => {
		expect([0, 10, 20, 30, 60, 120].map(hdparmValue)).toEqual([0, 120, 240, 241, 242, 244]);
		expect(spinningDrives([hdd("/dev/sda", "A"), hdd("/dev/sdb", "B", { kind: "ssd" }), hdd("/dev/sdc", "C", { smart: "unsupported" })])).toEqual(["/dev/sda"]);
	});

	test("sets each hard drive once, again after a change, and only undoes a timer it set", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "spindown-")), "spindown.json");
		const ran: string[] = [];
		const exec: SystemExec = async (cmd) => {
			ran.push(cmd.join(" "));
			return { code: 0, output: "" };
		};
		const warn = () => {};
		const drives = [hdd("/dev/sda", "A"), hdd("/dev/sdb", "B", { kind: "ssd" })];
		const fresh = new Spindown(file, exec);
		await fresh.apply(drives, warn);
		expect(ran).toEqual([]);
		await fresh.set(20);
		await fresh.apply(drives, warn);
		await fresh.apply(drives, warn);
		expect(ran).toEqual(["hdparm -S 240 /dev/sda"]);
		await fresh.apply([...drives, hdd("/dev/sdc", "C")], warn);
		expect(ran.at(-1)).toBe("hdparm -S 240 /dev/sdc");
		await fresh.set(0);
		await fresh.apply(drives, warn);
		expect(ran.at(-1)).toBe("hdparm -S 0 /dev/sda");
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ minutes: 0, reset: true });
		ran.length = 0;
		await new Spindown(file, exec).apply(drives, warn);
		expect(ran).toEqual(["hdparm -S 0 /dev/sda"]);
		writeFileSync(file, '{"minutes": 7}');
		expect(await new Spindown(file, exec).load()).toEqual({ minutes: 0, reset: false });
		await expect(fresh.set(7)).rejects.toThrow("not one this agent knows");
	});

	test("says when hdparm is missing", async () => {
		const file = join(mkdtempSync(join(tmpdir(), "spindown-")), "spindown.json");
		const warnings: string[] = [];
		const spindown = new Spindown(file, async () => ({ code: 127, output: "" }));
		await spindown.set(10);
		await spindown.apply([hdd("/dev/sda", "A")], (m) => warnings.push(m));
		expect(warnings).toEqual(["Spin-down needs hdparm. Install it on this host."]);
	});
});

class FakeAgent implements Socket {
	sent: any[] = [];
	hub!: Hub;
	hostId = 0;
	send(data: string) {
		const m = JSON.parse(data);
		this.sent.push(m);
		if (m.method) queueMicrotask(() => this.hub.receive(this.hostId, this, JSON.stringify({ type: "res", id: m.id, ok: true, result: { ok: true } })));
	}
	close() {}
}

describe("drive care on the web", () => {
	let ctx: { app: ReturnType<typeof testApp>["app"]; hub: Hub; user: SignedIn; hostId: number; agent: FakeAgent };

	beforeEach(async () => {
		const { app, hub } = testApp();
		const user = await signIn(app);
		const { host, token } = await createHost(`nas-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "nas.lan");
		const agent = new FakeAgent();
		agent.hub = hub;
		agent.hostId = host.id;
		hub.attach(host.id, agent);
		ctx = { app, hub, user, hostId: host.id, agent };
	});

	test("saves self-tests and spin-down, and sends the time to the host", async () => {
		const settings = await (await get(ctx.app, `/hosts/${ctx.hostId}?tab=settings`, ctx.user.cookie)).text();
		expect(settings).toContain("Drive care");
		const res = await post(ctx.app, `/hosts/${ctx.hostId}/disks/care`, { _csrf: ctx.user.csrf, smart_tests: "1", spindown: "30" }, ctx.user.cookie);
		expect(res.status).toBe(303);
		expect(await getHost(ctx.hostId)).toMatchObject({ smartTests: true, spindownMinutes: 30 });
		expect(ctx.agent.sent.filter((m) => m.method === "disks.spindown").map((m) => m.params)).toEqual([{ minutes: 30 }]);
		const bad = await post(ctx.app, `/hosts/${ctx.hostId}/disks/care`, { _csrf: ctx.user.csrf, spindown: "7" }, ctx.user.cookie);
		expect(bad.status).toBe(400);
		expect((await getHost(ctx.hostId))!.spindownMinutes).toBe(30);
	});

	test("sends the spin-down time again when the agent says hello", async () => {
		const { sendSpindownOnHello } = await import("../src/controller/self-tests.ts");
		const stop = sendSpindownOnHello(ctx.hub);
		try {
			const { setSpindown } = await import("../src/controller/db/drives.ts");
			await setSpindown(ctx.hostId, 60);
			ctx.hub.receive(ctx.hostId, ctx.agent, JSON.stringify({ type: "hello", protocol: 1, facts: { hostname: "nas" } }));
			await Bun.sleep(50);
			expect(ctx.agent.sent.filter((m) => m.method === "disks.spindown").map((m) => m.params)).toEqual([{ minutes: 60 }]);
		} finally {
			stop();
		}
	});
});
