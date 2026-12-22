import { LineChart, type ChartData, type TimeWindow } from "./chart.ts";

interface UpsSeries {
	from: number;
	to: number;
	step: number;
	t: number[];
	charge: (number | null)[];
	runtime: (number | null)[];
	load: (number | null)[];
	battery: { from: number; to: number }[];
}

const pct = (v: number | null) => (v === null ? "no data" : `${Math.round(v)}%`);
const minutes = (v: number | null) => (v === null ? "no data" : `${v < 10 ? v.toFixed(1) : Math.round(v)} min`);

/** Charge, runtime left and load of a UPS, zoomed together, with time on battery shaded. */
export function upsCharts(): void {
	for (const root of document.querySelectorAll<HTMLElement>("[data-ups-charts]")) void start(root);
}

async function start(root: HTMLElement): Promise<void> {
	const charts = new Map<string, LineChart>();
	const events = {
		// A double click resets only by asking, so the chart it came from is reset too.
		window: (source: LineChart, window: TimeWindow | null) => {
			for (const chart of charts.values()) if (chart !== source || window === null) chart.setWindow(window, true);
		},
	};
	for (const figure of root.querySelectorAll<HTMLElement>("[data-chart]")) {
		charts.set(figure.dataset.chart!, new LineChart(figure.querySelector<HTMLElement>("[data-chart-plot]")!, events));
	}
	matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
		for (const chart of charts.values()) chart.restyle();
	});
	let data: UpsSeries;
	try {
		const res = await fetch(`/ups/${root.dataset.ups}/history.json?range=${encodeURIComponent(root.dataset.range ?? "24h")}`, {
			credentials: "same-origin",
			headers: { Accept: "application/json" },
		});
		if (!res.ok) throw new Error(String(res.status));
		data = (await res.json()) as UpsSeries;
	} catch {
		for (const chart of charts.values()) chart.message("The history could not be loaded.");
		return;
	}
	const shared = { t: data.t, w: data.t.map(() => data.step), from: data.from, to: data.to, bands: data.battery };
	const specs: Record<string, ChartData> = {
		charge: { ...shared, kind: "percent", max: 100, label: "Battery charge", format: pct, series: [{ label: "Charge", slot: 1, values: data.charge }] },
		runtime: { ...shared, kind: "minutes", label: "Runtime left", format: minutes, series: [{ label: "Runtime left", slot: 3, values: data.runtime }] },
		load: { ...shared, kind: "percent", label: "Load", format: pct, series: [{ label: "Load", slot: 2, values: data.load }] },
	};
	for (const [key, chart] of charts) {
		const spec = specs[key];
		if (!spec) continue;
		if (spec.series.every((s) => s.values.every((v) => v === null))) chart.message("No data for this range yet. The controller records a sample every minute.");
		else chart.render(spec);
	}
}
