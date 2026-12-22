import type { AtaDrive, NvmeDrive, StorageReport } from "../shared/protocol.ts";
import { recordTestRun, testRuns } from "./db/drives.ts";
import { getHost, listHosts } from "./db/hosts.ts";
import type { Hub } from "./hub.ts";
import { logger } from "./lib/logger.ts";

const DAY = 86_400_000;
export const SHORT_EVERY_DAYS = 7;
export const LONG_EVERY_DAYS = 28;
/** Tests start between 1 and 5 at night, the controller's time, when nobody uses the disks much. */
export const NIGHT = [1, 5] as const;

export interface DueTest {
	device: string;
	/** Serial, or the device when the drive gives none. Runs are remembered by this. */
	drive: string;
	kind: "short" | "long";
}

/** Drives that can run a self-test now: SMART read fine, no test running, and the agent reads the self-test log. */
function candidates(report: StorageReport): { device: string; drive: string }[] {
	const ok = (d: NvmeDrive | AtaDrive) => !d.error && d.selfTest !== undefined && d.selfTest !== null && d.selfTest.running === null;
	return [
		...report.drives.filter(ok).map((d) => ({ device: d.device, drive: d.serial ?? d.device })),
		...(report.ata ?? []).filter((d) => d.smart === "ok" && ok(d)).map((d) => ({ device: d.device, drive: d.serial ?? d.device })),
	];
}

/**
 * Which tests to start: a long one every 4 weeks, and a short one when neither ran in the last week. Nothing while an
 * array resyncs, rebuilds or checks, as a long test on top would slow both down.
 */
export function dueTests(report: StorageReport, runs: Map<string, number>, now: number): DueTest[] {
	if (report.arrays.some((a) => a.syncAction !== "" && a.syncAction !== "idle" && a.syncAction !== "frozen")) return [];
	const out: DueTest[] = [];
	for (const { device, drive } of candidates(report)) {
		const long = runs.get(`${drive}:long`) ?? 0;
		const short = runs.get(`${drive}:short`) ?? 0;
		if (now - long >= LONG_EVERY_DAYS * DAY) out.push({ device, drive, kind: "long" });
		else if (now - Math.max(long, short) >= SHORT_EVERY_DAYS * DAY) out.push({ device, drive, kind: "short" });
	}
	return out;
}

/** Starts the self-tests that are due on hosts that have them turned on. */
export class SelfTests {
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(
		private readonly hub: Hub,
		private readonly now: () => number = Date.now,
	) {}

	start(): void {
		this.timer ??= setInterval(() => void this.tick().catch((err: Error) => logger.warn(`Drive self-tests: ${err.message}`)), 15 * 60_000);
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	async tick(): Promise<number> {
		const now = this.now();
		const hour = new Date(now).getHours();
		if (hour < NIGHT[0] || hour >= NIGHT[1]) return 0;
		let started = 0;
		for (const host of await listHosts()) {
			if (!host.smartTests || !this.hub.isOnline(host.id)) continue;
			const report = this.hub.storage(host.id);
			if (!report) continue;
			for (const test of dueTests(report, await testRuns(host.id), now)) {
				try {
					await this.hub.request(host.id, "smart.test", { device: test.device, kind: test.kind }, 60_000);
					await recordTestRun(host.id, test.drive, test.kind, now);
					started++;
				} catch (err) {
					logger.warn(`Could not start a ${test.kind} self-test of ${test.device} on ${host.name}: ${(err as Error).message}`);
				}
			}
		}
		return started;
	}
}

/** Sends a host its spin-down time. Agents from before spin-down do not know the method, which is fine while it is off. */
export async function pushSpindown(hub: Hub, hostId: number, minutes: number): Promise<void> {
	await hub.request(hostId, "disks.spindown", { minutes }, 30_000);
}

/** Sends the spin-down time to each agent as it connects, so a reinstalled agent gets it back. */
export function sendSpindownOnHello(hub: Hub): () => void {
	return hub.onHello((hostId) => {
		void getHost(hostId)
			.then((host) => (host && host.spindownMinutes > 0 ? pushSpindown(hub, hostId, host.spindownMinutes) : undefined))
			.catch((err: Error) => logger.warn(`Sending the spin-down time to host ${hostId} failed: ${err.message}`));
	});
}
