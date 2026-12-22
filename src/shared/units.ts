import { display, type SizeUnit } from "./display.ts";

const SIZES: Record<SizeUnit, { base: number; units: string[] }> = {
	binary: { base: 1024, units: ["B", "KB", "MB", "GB", "TB", "PB"] },
	iec: { base: 1024, units: ["B", "KiB", "MiB", "GiB", "TiB", "PiB"] },
	decimal: { base: 1000, units: ["B", "KB", "MB", "GB", "TB", "PB"] },
};

function sizeExp(value: number, base: number, count: number): number {
	return Math.max(0, Math.min(count - 1, Math.floor(Math.log(value) / Math.log(base) + 1e-9)));
}

/** A size such as 1.5 GB, in the unit the viewer picked in Settings unless one is given. */
export function bytes(value: number | null | undefined, unit: SizeUnit = display().sizeUnit): string {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "0 B";
	const { base, units } = SIZES[unit];
	const exp = sizeExp(value, base, units.length);
	const n = value / base ** exp;
	return `${n >= 100 || exp === 0 ? Math.round(n) : n.toFixed(1).replace(/\.0$/, "")} ${units[exp]}`;
}

export function rate(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "no data";
	return `${bytes(value)}/s`;
}

/** How network traffic reads: bits per second like an ISP advertises, or bytes per second like a file transfer. */
export type NetworkUnit = "bits" | "bytes";

export const NETWORK_UNITS: readonly NetworkUnit[] = ["bits", "bytes"];

export function isNetworkUnit(value: unknown): value is NetworkUnit {
	return value === "bits" || value === "bytes";
}

const BIT_UNITS = ["bps", "Kbps", "Mbps", "Gbps", "Tbps", "Pbps"];

/** Bytes per second as bits per second, in steps of 1000 the way line speeds are counted. */
export function bitRate(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "no data";
	const bits = value * 8;
	if (bits <= 0) return "0 bps";
	const exp = Math.max(0, Math.min(BIT_UNITS.length - 1, Math.floor(Math.log10(bits) / 3)));
	const n = bits / 1000 ** exp;
	return `${n >= 100 || exp === 0 ? Math.round(n) : n.toFixed(1).replace(/\.0$/, "")} ${BIT_UNITS[exp]}`;
}

/** A network rate, given in bytes per second, in the unit the user picked. */
export function networkRate(value: number | null | undefined, unit: NetworkUnit): string {
	return unit === "bits" ? bitRate(value) : rate(value);
}

export function percent(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "no data";
	if (value > 0 && value < 0.1) return "<0.1%";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;
}

/** CPU in cores as a share of the whole host, the way the host itself is shown. */
export function cpuShare(cores: number | null | undefined, cpus: number | null | undefined): number | null {
	if (typeof cores !== "number" || !Number.isFinite(cores) || !cpus) return null;
	return (cores / cpus) * 100;
}

export function fraction(used: number | null | undefined, total: number | null | undefined): number | null {
	if (typeof used !== "number" || typeof total !== "number" || total <= 0) return null;
	return Math.max(0, Math.min(1, used / total));
}

export type Tone = "ok" | "warn" | "bad";

/** Meters turn amber at 75% and red at 90%. */
export function meterTone(share: number | null): Tone {
	if (share === null) return "ok";
	if (share >= 0.9) return "bad";
	if (share >= 0.75) return "warn";
	return "ok";
}

function niceStep(raw: number): number {
	const exp = Math.floor(Math.log10(raw));
	const base = raw / 10 ** exp;
	const nice = base <= 1 ? 1 : base <= 2 ? 2 : base <= 2.5 ? 2.5 : base <= 5 ? 5 : 10;
	return nice * 10 ** exp;
}

/** Round axis ticks from zero to at least `max`. Byte scales step in whole KB, MB or GB, bit scales in whole Kbps, Mbps or Gbps. */
export function ticks(max: number, kind: "number" | "bytes" | "bits", count = 4): number[] {
	if (!(max > 0)) return [0, 1];
	let unit = 1;
	if (kind === "bytes") {
		const { base, units } = SIZES[display().sizeUnit];
		unit = base ** sizeExp(max, base, units.length);
	}
	if (kind === "bits") unit = 1000 ** Math.max(0, Math.floor(Math.log10(max) / 3));
	const step = niceStep(max / unit / count) * unit;
	const out: number[] = [];
	for (let v = 0; v < max + step * 0.999; v += step) out.push(Number(v.toPrecision(12)));
	return out;
}

export function compactBytes(value: number, unit: SizeUnit = display().sizeUnit): string {
	if (value === 0) return "0";
	const { base, units } = SIZES[unit];
	const exp = sizeExp(value, base, units.length);
	const n = Number((value / base ** exp).toPrecision(12));
	return `${Number.isInteger(n) ? n : n.toFixed(1)} ${units[exp]}`;
}

/** An axis label for a value in bits per second, like 250 Mbps. */
export function compactBits(value: number): string {
	if (value === 0) return "0";
	const exp = Math.max(0, Math.min(BIT_UNITS.length - 1, Math.floor(Math.log10(value) / 3)));
	const n = Number((value / 1000 ** exp).toPrecision(12));
	return `${Number.isInteger(n) ? n : n.toFixed(1)} ${BIT_UNITS[exp]}`;
}
