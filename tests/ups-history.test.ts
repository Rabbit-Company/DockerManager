import { describe, expect, test } from "bun:test";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { sql } from "../src/controller/db/index.ts";
import { batteryHint, listOutages, readUpsSeries, recordUpsSample, rollupUpsSamples } from "../src/controller/db/ups-history.ts";
import { createUpsDevice, setHostPower } from "../src/controller/db/ups.ts";
import type { Hub } from "../src/controller/hub.ts";
import { UpsWatcher } from "../src/controller/ups.ts";
import { get, signIn, testApp } from "./helpers.ts";

const source = { address: "10.0.31.1", port: 3493, ups: "ups", username: null, password: null };
const device = () => createUpsDevice(`UPS ${Math.random().toString(36).slice(2, 8)}`, source);

/** A watcher over a UPS whose readings the test sets, at a clock the test moves. */
function watcher(hub: Partial<Hub> = {}) {
	let now = Date.UTC(2026, 11, 22, 20, 0, 5);
	let vars = new Map([
		["ups.status", "OL"],
		["battery.charge", "100"],
		["battery.runtime", "1800"],
		["ups.load", "30"],
	]);
	const w = new UpsWatcher(
		{ ups: () => null, isOnline: () => false, ...hub } as unknown as Hub,
		async () => vars,
		() => now,
	);
	return {
		w,
		set: (status: string, charge: number, runtime: number) => {
			vars = new Map([
				["ups.status", status],
				["battery.charge", String(charge)],
				["battery.runtime", String(runtime)],
				["ups.load", "30"],
			]);
		},
		tick: async (ms = 10_000) => {
			now += ms;
			await w.poll();
		},
		now: () => now,
	};
}

describe("UPS history", () => {
	test("averages readings into one sample a minute", async () => {
		const id = await device();
		const t = watcher();
		await t.w.poll();
		await t.tick();
		t.set("OL", 90, 1200);
		await t.tick();
		await t.tick(60_000);
		const [row] = await sql`SELECT * FROM ups_samples WHERE device_id = ${id} ORDER BY ts`;
		expect(Number(row.ts)).toBe(Date.UTC(2026, 11, 22, 20, 0, 0) / 1000);
		expect(Number(row.charge)).toBeCloseTo(96.67, 1);
		expect(Number(row.on_battery)).toBe(0);
	});

	test("logs a power cut with its lowest charge and the hosts that shut down", async () => {
		const id = await device();
		const { host, token } = await createHost(`app-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "app.lan");
		await setHostPower(host.id, { deviceId: id, policy: { chargePercent: 50, runtimeMinutes: 0, batteryMinutes: 0 } });
		let shutting = false;
		const t = watcher({ ups: (hostId: number) => (hostId === host.id && shutting ? ({ shutdownAt: 1 } as never) : null) });
		await t.w.poll();
		t.set("OB DISCHRG", 80, 900);
		await t.tick();
		t.set("OB DISCHRG", 45, 400);
		shutting = true;
		await t.tick();
		const started = t.now() - 10_000;
		t.set("OL CHRG", 46, 500);
		await t.tick();
		const [o] = await listOutages(id);
		expect(o).toMatchObject({ startedMs: started, endedMs: t.now(), minCharge: 45, minRuntime: 400, shutdowns: [host.name] });
	});

	test("ends a cut left open by a controller that went down at its last reading", async () => {
		const id = await device();
		const t = watcher();
		await t.w.poll();
		t.set("OB", 70, 600);
		await t.tick();
		const last = t.now();
		// A new controller starts after the power is back.
		const later = watcher();
		await later.w.poll();
		const [o] = await listOutages(id);
		expect(o?.endedMs).toBe(last);
	});

	test("charts a range with gaps, and shades the time on battery", async () => {
		const id = await device();
		const now = 1_800_000_000;
		const hour = now - (now % 3600);
		await recordUpsSample(id, { ts: hour - 600, charge: 100, runtime: 1800, load: 20, onBattery: false });
		await recordUpsSample(id, { ts: hour - 300, charge: 60, runtime: 600, load: 20, onBattery: true });
		await sql`INSERT INTO ups_outages (device_id, started_ms, last_ms, ended_ms, shutdowns) VALUES (${id}, ${(hour - 360) * 1000}, ${(hour - 200) * 1000}, ${(hour - 120) * 1000}, '[]')`;
		const s = await readUpsSeries(id, "1h", now);
		expect(s.step).toBe(60);
		expect(s.t.length).toBe(60);
		const at = (ts: number) => s.t.indexOf(ts);
		expect(s.charge[at(hour - 600)]).toBe(100);
		expect(s.runtime[at(hour - 300)]).toBe(10);
		expect(s.charge[at(hour - 540)]).toBeNull();
		expect(s.battery).toEqual([{ from: hour - 360, to: hour - 120 }]);
	});

	test("rolls finished hours up and drops old samples", async () => {
		const id = await device();
		const now = 1_800_000_000;
		const hour = now - (now % 3600);
		await recordUpsSample(id, { ts: hour - 3600, charge: 100, runtime: 1000, load: 10, onBattery: false });
		await recordUpsSample(id, { ts: hour - 1800, charge: 80, runtime: 2000, load: 30, onBattery: true });
		await recordUpsSample(id, { ts: hour + 60, charge: 50, runtime: 100, load: 10, onBattery: false });
		await recordUpsSample(id, { ts: now - 40 * 86_400, charge: 1, runtime: 1, load: 1, onBattery: false });
		await rollupUpsSamples(now);
		await rollupUpsSamples(now);
		const rows = await sql`SELECT * FROM ups_samples_1h WHERE device_id = ${id} ORDER BY ts`;
		expect(rows.map((r: any) => [Number(r.ts), Number(r.charge), Number(r.on_battery)])).toEqual([[hour - 3600, 90, 1]]);
		expect((await sql`SELECT ts FROM ups_samples WHERE device_id = ${id}`).length).toBe(3);
	});
});

describe("battery hint", () => {
	const hours = (fromDay: number, days: number, runtime: number) =>
		Array.from({ length: days * 24 }, (_, i) => ({ ts: (fromDay * 24 + i) * 3600, runtime, load: 25 }));

	test("compares the first and last two weeks once there are 74 days", () => {
		expect(batteryHint(hours(0, 30, 1800))).toBeNull();
		expect(batteryHint([...hours(0, 14, 1800), ...hours(80, 14, 1200)])).toEqual({ dropPercent: 33, since: 0 });
		expect(batteryHint([...hours(0, 14, 1800), ...hours(80, 14, 1800)])?.dropPercent).toBe(0);
	});
});

describe("UPS pages", () => {
	test("show the detail page, its history, and a line on the dashboard", async () => {
		const { app } = testApp();
		const user = await signIn(app);
		const name = `Rack ${Math.random().toString(36).slice(2, 6)}`;
		const id = await createUpsDevice(name, source);
		const detail = await (await get(app, `/ups/${id}?range=7d`, user.cookie)).text();
		expect(detail).toContain(`data-ups="${id}"`);
		expect(detail).toContain('data-range="7d"');
		expect(detail).toContain("No power cuts recorded yet.");
		const history = await (await get(app, `/ups/${id}/history.json?range=24h`, user.cookie)).json();
		expect(history.step).toBe(300);
		expect(history.t.length).toBe(288);
		expect(await (await get(app, "/", user.cookie)).text()).toContain(`href="/ups/${id}"`);
		expect((await get(app, `/ups/${id}/edit`, user.cookie)).status).toBe(200);
	});
});
