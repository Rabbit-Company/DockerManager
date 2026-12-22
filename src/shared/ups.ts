import { nutSourceProblem, type NutSource } from "./nut.ts";

/** A UPS reading, from the variables NUT serves. */
export interface UpsReading {
	model: string | null;
	/** Raw ups.status flags, such as OL, OB, LB, FSD, CHRG, RB. */
	flags: string[];
	onBattery: boolean;
	lowBattery: boolean;
	/** The NUT primary forces every client to shut down. */
	forcedShutdown: boolean;
	/** Battery charge in percent. */
	charge: number | null;
	/** Battery runtime left in seconds, as the UPS estimates it. */
	runtimeSeconds: number | null;
	/** Load in percent of what the UPS can carry. */
	load: number | null;
}

/** When a host shuts down on battery: whichever comes first. 0 turns a limit off. */
export interface UpsPolicy {
	chargePercent: number;
	runtimeMinutes: number;
	/** Minutes on battery, whatever the charge. */
	batteryMinutes: number;
}

export const DEFAULT_UPS_POLICY: UpsPolicy = { chargePercent: 30, runtimeMinutes: 5, batteryMinutes: 0 };

/** What a host's agent watches: the UPS that powers it and when to shut down. */
export interface PowerConfig {
	/** The UPS's name in RabbitHop, for messages. */
	label: string;
	source: NutSource;
	policy: UpsPolicy;
}

/** Seconds a host waits after reaching its shutdown point, in case the power comes back. */
export const SHUTDOWN_GRACE_SECONDS = 30;

/** What an agent tells the controller about the UPS it watches. */
export interface PowerState {
	label: string;
	reading: UpsReading | null;
	error: string | null;
	takenAt: number;
	/** When the power went out, as this agent saw it. */
	onBatterySince: number | null;
	/** This host turns off at this time unless the power comes back. */
	shutdownAt: number | null;
}

export function upsPolicyProblem(p: UpsPolicy): string | null {
	const int = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
	if (!int(p.chargePercent, 0, 95)) return "Battery charge must be 0 to 95 percent.";
	if (!int(p.runtimeMinutes, 0, 240)) return "Runtime left must be 0 to 240 minutes.";
	if (!int(p.batteryMinutes, 0, 1440)) return "Minutes on battery must be 0 to 1440.";
	if (p.chargePercent === 0 && p.runtimeMinutes === 0 && p.batteryMinutes === 0) return "Set at least one limit, or the host never shuts down.";
	return null;
}

/** Reads a power config from the wire, or null when it is not a valid one. */
export function powerConfigOf(raw: unknown): PowerConfig | null {
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as Record<string, any>;
	const s = r.source ?? {};
	const source: NutSource = {
		address: String(s.address ?? ""),
		port: Number(s.port),
		ups: String(s.ups ?? ""),
		username: typeof s.username === "string" ? s.username : null,
		password: typeof s.password === "string" ? s.password : null,
	};
	const p = r.policy ?? {};
	const policy: UpsPolicy = { chargePercent: Number(p.chargePercent), runtimeMinutes: Number(p.runtimeMinutes), batteryMinutes: Number(p.batteryMinutes) };
	if (nutSourceProblem(source) || upsPolicyProblem(policy)) return null;
	return { label: String(r.label ?? source.ups).slice(0, 64), source, policy };
}

function num(value: string | undefined): number | null {
	if (value === undefined || value === "") return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

export function upsReading(vars: Map<string, string>): UpsReading {
	const flags = (vars.get("ups.status") ?? "").split(/\s+/).filter(Boolean);
	const model = [vars.get("device.mfr") ?? vars.get("ups.mfr"), vars.get("device.model") ?? vars.get("ups.model")].filter(Boolean).join(" ");
	return {
		model: model || null,
		flags,
		onBattery: flags.includes("OB"),
		lowBattery: flags.includes("LB"),
		forcedShutdown: flags.includes("FSD"),
		charge: num(vars.get("battery.charge")),
		runtimeSeconds: num(vars.get("battery.runtime")),
		load: num(vars.get("ups.load")),
	};
}

/** Why a host on this UPS should shut down now, or null. */
export function shutdownReason(r: UpsReading, policy: UpsPolicy, onBatterySince: number | null, now: number): string | null {
	if (r.forcedShutdown) return "the UPS server forces a shutdown";
	if (!r.onBattery) return null;
	if (r.lowBattery) return "the UPS reports a low battery";
	if (policy.chargePercent > 0 && r.charge !== null && r.charge <= policy.chargePercent) return `battery at ${r.charge}%`;
	if (policy.runtimeMinutes > 0 && r.runtimeSeconds !== null && r.runtimeSeconds <= policy.runtimeMinutes * 60)
		return `about ${Math.round(r.runtimeSeconds / 60)} minutes of battery left`;
	if (policy.batteryMinutes > 0 && onBatterySince !== null && now - onBatterySince >= policy.batteryMinutes * 60_000)
		return `on battery for ${policy.batteryMinutes} minutes`;
	return null;
}
