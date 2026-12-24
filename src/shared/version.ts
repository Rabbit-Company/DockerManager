export const APP_NAME = "RabbitHop";
export const VERSION = "1.3.0";

/** True when version a is older than b, comparing the numbers of x.y.z and ignoring anything after them. */
export function isOlderVersion(a: string, b: string): boolean {
	const parse = (v: string) => (/^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim()) ?? []).slice(1, 4).map(Number);
	const x = parse(a);
	const y = parse(b);
	if (x.length !== 3 || y.length !== 3) return false;
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
	return false;
}

/** Agents from this version on can replace themselves when the controller asks. */
export const SELF_UPDATE_SINCE = "0.3.0";

/** Agents from this version on can run a service on its own, for scheduled runs, and leave it out of deploys. */
export const SCHEDULED_RUNS_SINCE = "0.5.0";

export function canRunScheduled(agentVersion: string | null | undefined): boolean {
	return typeof agentVersion === "string" && /^v?\d+\.\d+\.\d+/.test(agentVersion) && !isOlderVersion(agentVersion, SCHEDULED_RUNS_SINCE);
}

/** Agents from this version on can limit who opens SSH connections, and how often. */
export const SSH_GUARD_SINCE = "1.2.0";

export function canGuardSsh(agentVersion: string | null | undefined): boolean {
	return typeof agentVersion === "string" && /^v?\d+\.\d+\.\d+/.test(agentVersion) && !isOlderVersion(agentVersion, SSH_GUARD_SINCE);
}

export function canSelfUpdate(agentVersion: string | null | undefined): boolean {
	return typeof agentVersion === "string" && /^v?\d+\.\d+\.\d+/.test(agentVersion) && !isOlderVersion(agentVersion, SELF_UPDATE_SINCE);
}
