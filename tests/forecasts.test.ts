import { expect, test } from "bun:test";
import { createHost } from "../src/controller/db/hosts.ts";
import { MetricsStore } from "../src/controller/db/metrics.ts";
import { fitTrend, forecast, refreshTrends, trendOf, untilFull, type Sums } from "../src/controller/forecasts.ts";
import { outlookText } from "../src/controller/ssr/pages/metrics.ts";
import type { MetricsSample } from "../src/shared/protocol.ts";

const G = 1024 ** 3;

/** The sums the query would return for points (days, GiB). */
function sums(points: [number, number][], size = 100 * G): Sums {
	const s: Sums = { n: 0, sx: 0, sy: 0, sxx: 0, sxy: 0, x0: Infinity, x1: -Infinity, size };
	for (const [x, y] of points) {
		s.n++;
		s.sx += x;
		s.sy += y;
		s.sxx += x * x;
		s.sxy += x * y;
		s.x0 = Math.min(s.x0, x);
		s.x1 = Math.max(s.x1, x);
	}
	return s;
}

test("a straight line through noisy growth finds the rate and the use at the newest point", () => {
	const points: [number, number][] = [];
	for (let i = 0; i <= 96; i++) points.push([i / 24, 50 + 2 * (i / 24) + (i % 2 === 0 ? 0.3 : -0.3)]);
	const trend = fitTrend(sums(points))!;
	expect(trend.perDay / G).toBeCloseTo(2, 1);
	expect(trend.used / G).toBeCloseTo(58, 0);
	expect(trend.spanHours).toBeCloseTo(96, 5);
	expect(forecast(trend).daysLeft).toBeCloseTo(21, 0);
	expect(forecast(trend, { used: 90 * G, avail: 10 * G }).daysLeft).toBeCloseTo(5, 0);
});

test("too little history, no spread in time or no size gives no trend", () => {
	expect(
		fitTrend(
			sums([
				[0, 1],
				[0.1, 2],
			]),
		),
	).toBeNull();
	expect(
		fitTrend(
			sums([
				[1, 1],
				[1, 2],
				[1, 3],
			]),
		),
	).toBeNull();
	expect(
		fitTrend({
			...sums([
				[0, 1],
				[1, 2],
				[2, 3],
			]),
			size: null,
		}),
	).toBeNull();
});

test("steady and shrinking use has no day it fills", () => {
	const flat = fitTrend(
		sums([
			[0, 50],
			[1, 50],
			[2, 50.001],
		]),
	)!;
	expect(forecast(flat).daysLeft).toBeNull();
	const shrinking = fitTrend(
		sums([
			[0, 50],
			[1, 49],
			[2, 48],
		]),
	)!;
	expect(forecast(shrinking).daysLeft).toBeNull();
});

test("the estimate reads with the history it is based on", () => {
	const live = { mount: "/", fstype: "ext4", size: 100 * G, used: 60 * G, avail: 40 * G };
	const trend = (spanHours: number, perDay: number) => ({ perDay, used: 60 * G, size: 100 * G, spanHours, points: 100 });
	expect(outlookText(null, live)).toBe("Estimate after an hour of history");
	expect(outlookText(trend(0.5, G), live)).toBe("Estimate after an hour of history");
	expect(outlookText(trend(3, 4 * G), live)).toBe("Full in about 10 days at 4 GB a day, based on 3 hours");
	expect(outlookText(trend(72, 4 * G), live)).toBe("Full in about 10 days at 4 GB a day, based on 3 days");
	expect(outlookText(trend(168, 4 * G), live)).toBe("Full in about 10 days at 4 GB a day, based on the last 7 days");
	expect(outlookText(trend(72, -G), live)).toBe("Shrinking 1 GB a day, based on 3 days");
	expect(outlookText(trend(72, 0), live)).toBe("Steady, based on 3 days");
	expect(outlookText(trend(72, G), live, false)).toBe("No history kept, so no estimate");
	expect([untilFull(400), untilFull(5.4), untilFull(0.5), untilFull(0.01)]).toEqual(["more than a year", "about 5 days", "about 12 hours", "about an hour"]);
});

test("trends are fitted from the stored minute averages of each filesystem", async () => {
	const { host } = await createHost("forecast");
	const store = new MetricsStore();
	const now = 1_900_000_000;
	const start = now - 2 * 86_400;
	for (let t = start; t < now; t += 60) {
		const grown = ((t - start) / 86_400) * 3 * G;
		const sample: MetricsSample = {
			t,
			interval: 60,
			host: {
				cpu: 0,
				cpus: 1,
				mem: 1,
				memTotal: 2,
				load1: 0,
				netRx: 0,
				netTx: 0,
				blkRead: 0,
				blkWrite: 0,
				filesystems: [
					{ mount: "/", fstype: "ext4", size: 100 * G, used: 10 * G + grown, avail: 80 * G - grown },
					{ mount: "/boot", fstype: "ext4", size: G, used: 0.2 * G, avail: 0.7 * G },
				],
			},
			containers: [{ id: "x", name: "web", cpu: 0, mem: 5 * G, memLimit: 0, netRx: 0, netTx: 0, blkRead: 0, blkWrite: 0, pids: 1 }],
		};
		store.add(host.id, [sample]);
	}
	await store.rollup(now + 120);
	await refreshTrends([host.id], now);
	const root = trendOf(host.id, "/")!;
	expect(root.perDay / G).toBeCloseTo(3, 2);
	expect(root.spanHours).toBeCloseTo(48, 0);
	expect(forecast(root).daysLeft).toBeCloseTo(80 / 3 - 2, 0);
	expect(forecast(trendOf(host.id, "/boot")!).daysLeft).toBeNull();
	expect(trendOf(host.id, "web")).toBeNull();
	await refreshTrends([], now);
	expect(trendOf(host.id, "/")).toBeNull();
});
