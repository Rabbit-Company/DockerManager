import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpsMonitor } from "../src/agent/ups.ts";
import { conditions } from "../src/controller/alerts/engine.ts";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { getHostPower, listUpsDevices } from "../src/controller/db/ups.ts";
import type { Hub, Socket } from "../src/controller/hub.ts";
import { UpsWatcher } from "../src/controller/ups.ts";
import { listNut, readNut, type NutSource } from "../src/shared/nut.ts";
import { powerConfigOf, shutdownReason, upsReading, type PowerConfig, type PowerState } from "../src/shared/ups.ts";
import { get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

/** A NUT server with one UPS, answering the few commands RabbitHop sends. */
const vars: Record<string, string> = {
	"ups.status": "OL CHRG",
	"battery.charge": "100",
	"battery.runtime": "1800",
	"ups.load": "23",
	"device.mfr": "Ubiquiti",
	"device.model": "UPS Tower",
};
let server: Server;
let port = 0;
let needLogin = false;
const seen: string[] = [];

beforeAll(async () => {
	server = createServer((socket) => {
		let user = "";
		let authed = false;
		let buffer = "";
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
				const line = buffer.slice(0, at);
				buffer = buffer.slice(at + 1);
				seen.push(line);
				const [cmd, arg, arg2] = line.split(" ");
				if (cmd === "USERNAME") {
					user = arg ?? "";
					socket.write("OK\n");
				} else if (cmd === "PASSWORD") {
					authed = user === "monuser" && arg === "secret";
					socket.write(authed ? "OK\n" : "ERR ACCESS-DENIED\n");
				} else if (cmd === "LIST" && arg === "UPS") {
					socket.write('BEGIN LIST UPS\nUPS tower "UniFi UPS"\nEND LIST UPS\n');
				} else if (cmd === "LIST" && arg === "VAR") {
					if (needLogin && !authed) socket.write("ERR ACCESS-DENIED\n");
					else if (arg2 !== "tower") socket.write("ERR UNKNOWN-UPS\n");
					else
						socket.write(
							`BEGIN LIST VAR tower\n${Object.entries(vars)
								.map(([k, v]) => `VAR tower ${k} "${v.replace(/"/g, '\\"')}"`)
								.join("\n")}\nEND LIST VAR tower\n`,
						);
				} else if (cmd === "LOGOUT") socket.end("OK Goodbye\n");
				else socket.write("ERR UNKNOWN-COMMAND\n");
			}
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	port = (server.address() as { port: number }).port;
});

afterAll(() => server.close());

const source = (extra: Partial<NutSource> = {}): NutSource => ({ address: "127.0.0.1", port, ups: "tower", username: null, password: null, ...extra });

describe("NUT client", () => {
	test("reads all variables of a UPS and lists the UPS a server has", async () => {
		const read = await readNut(source());
		expect(read.get("ups.status")).toBe("OL CHRG");
		expect(upsReading(read)).toMatchObject({ model: "Ubiquiti UPS Tower", onBattery: false, charge: 100, runtimeSeconds: 1800, load: 23 });
		expect(await listNut(source())).toEqual(["tower"]);
	});

	test("logs in when credentials are set, and explains NUT errors", async () => {
		needLogin = true;
		try {
			await expect(readNut(source())).rejects.toThrow("refused access");
			await expect(readNut(source({ username: "monuser", password: "wrong" }))).rejects.toThrow("check the username and password");
			expect((await readNut(source({ username: "monuser", password: "secret" }))).get("battery.charge")).toBe("100");
			expect(seen).toContain("PASSWORD secret");
		} finally {
			needLogin = false;
		}
		await expect(readNut(source({ ups: "other" }))).rejects.toThrow("no UPS by that name");
		await expect(readNut(source({ port: 1 }), 1000)).rejects.toThrow("Cannot reach 127.0.0.1:1");
	});
});

describe("shutdown rules", () => {
	const reading = (status: string, charge: number | null, runtime: number | null) =>
		upsReading(
			new Map([
				["ups.status", status],
				...(charge === null ? [] : [["battery.charge", String(charge)]]),
				...(runtime === null ? [] : [["battery.runtime", String(runtime)]]),
			] as [string, string][]),
		);
	const policy = { chargePercent: 30, runtimeMinutes: 5, batteryMinutes: 10 };

	test("shuts down at whichever limit comes first, and only on battery", () => {
		expect(shutdownReason(reading("OL", 10, 60), policy, null, 0)).toBeNull();
		expect(shutdownReason(reading("OB DISCHRG", 80, 3000), policy, 0, 60_000)).toBeNull();
		expect(shutdownReason(reading("OB DISCHRG", 30, 3000), policy, 0, 0)).toBe("battery at 30%");
		expect(shutdownReason(reading("OB DISCHRG", 80, 240), policy, 0, 0)).toBe("about 4 minutes of battery left");
		expect(shutdownReason(reading("OB DISCHRG", 80, 3000), policy, 0, 10 * 60_000)).toBe("on battery for 10 minutes");
		expect(shutdownReason(reading("OB LB", 80, 3000), policy, 0, 0)).toBe("the UPS reports a low battery");
		expect(shutdownReason(reading("OL FSD", 80, 3000), policy, null, 0)).toBe("the UPS server forces a shutdown");
		expect(shutdownReason(reading("OB", 10, 60), { chargePercent: 0, runtimeMinutes: 0, batteryMinutes: 30 }, 0, 0)).toBeNull();
	});

	test("checks a power config from the wire", () => {
		const good = { label: "Rack", source: source(), policy };
		expect(powerConfigOf(good)).toEqual(good);
		expect(powerConfigOf({ ...good, source: source({ ups: "a b" }) })).toBeNull();
		expect(powerConfigOf({ ...good, source: source({ username: "x" }) })).toBeNull();
		expect(powerConfigOf({ ...good, source: source({ username: "x", password: 'a"b' }) })).toBeNull();
		expect(powerConfigOf({ ...good, policy: { chargePercent: 0, runtimeMinutes: 0, batteryMinutes: 0 } })).toBeNull();
	});
});

describe("agent UPS monitor", () => {
	const config: PowerConfig = { label: "Rack", source: { ...source(), port: 3493 }, policy: { chargePercent: 30, runtimeMinutes: 0, batteryMinutes: 0 } };

	function monitor() {
		let now = 1_000_000;
		let status = "OL";
		let charge = 100;
		let fail: string | null = null;
		const offs: number[] = [];
		const reports: (PowerState | null)[] = [];
		const warnings: string[] = [];
		const file = join(mkdtempSync(join(tmpdir(), "ups-")), "ups.json");
		const m = new UpsMonitor(
			file,
			(s) => reports.push(s),
			(w) => warnings.push(w),
			{
				now: () => now,
				read: async () => {
					if (fail) throw new Error(fail);
					return new Map([
						["ups.status", status],
						["battery.charge", String(charge)],
					]);
				},
				poweroff: async () => {
					offs.push(now);
				},
			},
		);
		return {
			m,
			file,
			offs,
			reports,
			warnings,
			set: (s: string, c: number) => {
				status = s;
				charge = c;
			},
			fail: (message: string | null) => {
				fail = message;
			},
			tick: async (ms = 5000) => {
				now += ms;
				return m.poll();
			},
		};
	}

	test("waits for two low readings and the grace time, then turns the host off", async () => {
		const t = monitor();
		await t.m.configure(config);
		expect(statSync(t.file).mode & 0o777).toBe(0o600);
		t.set("OB DISCHRG", 25);
		expect((await t.tick())?.shutdownAt).toBeNull();
		const armed = await t.tick();
		expect(armed?.shutdownAt).not.toBeNull();
		expect(t.warnings.at(-1)).toContain("battery at 25%");
		await t.tick(20_000);
		expect(t.offs).toEqual([]);
		t.fail("Cannot reach the server");
		const lost = await t.tick(10_000);
		expect(lost?.error).toBe("Cannot reach the server");
		expect(t.offs.length).toBe(1);
	});

	test("stays on when the power comes back during the grace time", async () => {
		const t = monitor();
		await t.m.configure(config);
		t.set("OB DISCHRG", 25);
		await t.tick();
		await t.tick();
		t.set("OL CHRG", 26);
		expect((await t.tick())?.shutdownAt).toBeNull();
		await t.tick(60_000);
		expect(t.offs).toEqual([]);
		expect(t.warnings.at(-1)).toContain("power is back");
	});

	test("a forced shutdown counts at once, and no config means no watching", async () => {
		const t = monitor();
		await t.m.configure(config);
		t.set("OL FSD", 100);
		expect((await t.tick())?.shutdownAt).not.toBeNull();
		await t.m.configure(null);
		expect(existsSync(t.file)).toBe(false);
		expect(t.reports.at(-1)).toBeNull();
		expect(await t.tick(60_000)).toBeNull();
		expect(t.offs).toEqual([]);
	});

	test("remembers its config across restarts", async () => {
		const t = monitor();
		await t.m.configure(config);
		const again = new UpsMonitor(
			t.file,
			() => {},
			() => {},
			{ read: async () => new Map([["ups.status", "OL"]]) },
		);
		expect((await again.poll())?.label).toBe("Rack");
	});
});

describe("UPS alerts", () => {
	test("on battery, low battery and unreachable, per UPS and per host", () => {
		const base = {
			hosts: [],
			online: () => true,
			hub: { snapshot: () => null, latest: () => null },
			settings: new Map(),
			deployedProjects: new Map(),
			now: 0,
			startedAt: 0,
			link: (p: string) => p,
		};
		const status = (s: string, error: string | null = null) => ({
			id: 4,
			name: "Rack",
			reading: upsReading(
				new Map([
					["ups.status", s],
					["battery.charge", "40"],
				]),
			),
			error,
			takenAt: 0,
			onBatterySince: null,
		});
		const rules = (c: { rule: string; target: string }[]) => c.map((x) => `${x.rule} ${x.target}`);
		expect(rules(conditions({ ...base, ups: [status("OL")] }))).toEqual([]);
		expect(rules(conditions({ ...base, ups: [status("OB")] }))).toEqual(["ups_on_battery ups:4"]);
		expect(rules(conditions({ ...base, ups: [status("OB LB")] }))).toEqual(["ups_on_battery ups:4", "ups_low_battery ups:4"]);
		expect(rules(conditions({ ...base, ups: [status("OB", "Cannot reach")] }))).toEqual(["ups_unreachable ups:4"]);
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

describe("UPS on the web", () => {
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

	const add = (values: Record<string, string>) =>
		post(
			ctx.app,
			"/ups",
			{ _csrf: ctx.user.csrf, name: "Rack", address: "127.0.0.1", port: String(port), ups: "", username: "", password: "", ...values },
			ctx.user.cookie,
		);

	test("adds a UPS after reading it, finding its name, and refuses one that does not answer", async () => {
		const name = `Rack ${Math.random().toString(36).slice(2, 6)}`;
		const bad = await add({ name, ups: "nope" });
		expect(bad.status).toBe(400);
		expect(await bad.text()).toContain("no UPS by that name");
		expect((await add({ name })).status).toBe(303);
		const device = (await listUpsDevices()).find((d) => d.name === name)!;
		expect(device.source).toMatchObject({ ups: "tower", port, username: null });
		const list = await (await get(ctx.app, "/ups", ctx.user.cookie)).text();
		expect(list).toContain(name);
		expect(list).toContain("on line power");
		expect(list).toContain("Ubiquiti UPS Tower");
		expect((await add({ name })).status).toBe(400);
	});

	test("picks the UPS of a host, sends it to the agent, and stops when the UPS is removed", async () => {
		const name = `Tower ${Math.random().toString(36).slice(2, 6)}`;
		await add({ name, username: "monuser", password: "secret" });
		const device = (await listUpsDevices()).find((d) => d.name === name)!;
		expect(device.source.password).toBe("secret");
		const settings = await (await get(ctx.app, `/hosts/${ctx.hostId}?tab=settings`, ctx.user.cookie)).text();
		expect(settings).toContain(`<option value="${device.id}"`);
		const bad = await post(
			ctx.app,
			`/hosts/${ctx.hostId}/power`,
			{ _csrf: ctx.user.csrf, device: String(device.id), charge: "0", runtime: "0", battery: "0" },
			ctx.user.cookie,
		);
		expect(bad.status).toBe(303);
		expect(await getHostPower(ctx.hostId)).toBeNull();
		await post(
			ctx.app,
			`/hosts/${ctx.hostId}/power`,
			{ _csrf: ctx.user.csrf, device: String(device.id), charge: "40", runtime: "5", battery: "0" },
			ctx.user.cookie,
		);
		expect((await getHostPower(ctx.hostId))?.policy).toEqual({ chargePercent: 40, runtimeMinutes: 5, batteryMinutes: 0 });
		const pushed = ctx.agent.sent.filter((m) => m.method === "ups.configure").map((m) => m.params.config);
		expect(pushed).toEqual([{ label: name, source: { ...device.source }, policy: { chargePercent: 40, runtimeMinutes: 5, batteryMinutes: 0 } }]);
		// Editing without a new password keeps the saved one.
		await post(
			ctx.app,
			`/ups/${device.id}`,
			{ _csrf: ctx.user.csrf, name, address: "127.0.0.1", port: String(port), ups: "tower", username: "monuser", password: "" },
			ctx.user.cookie,
		);
		expect((await listUpsDevices()).find((d) => d.id === device.id)?.source.password).toBe("secret");
		await post(ctx.app, `/ups/${device.id}/delete`, { _csrf: ctx.user.csrf }, ctx.user.cookie);
		expect(await getHostPower(ctx.hostId)).toBeNull();
		expect(ctx.agent.sent.filter((m) => m.method === "ups.configure").at(-1).params).toEqual({ config: null });
	});

	test("the watcher reads every UPS and sends a reconnecting agent its UPS", async () => {
		const watcher = new UpsWatcher(ctx.hub);
		await watcher.poll();
		expect(watcher.list().every((s) => s.error === null && s.reading?.flags.includes("OL"))).toBe(true);
	});
});
