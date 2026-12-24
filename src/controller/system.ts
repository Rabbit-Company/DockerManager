import type { SystemReport } from "../shared/protocol.ts";
import { audit } from "./db/audit.ts";
import { getHost } from "./db/hosts.ts";
import type { Hub } from "./hub.ts";
import { LiveJobs } from "./jobs.ts";
import { ApiError } from "./lib/errors.ts";

export interface FinishedUpgrade {
	ok: boolean;
	output: string;
	finishedAt: number;
}

type User = { id: number | null; ip: string | null };

/**
 * Operating system updates of hosts: checks, upgrades and reboots. An upgrade's
 * output is published to `system:{hostId}` while it runs, and the last one of
 * each host is kept in memory afterwards.
 */
export class SystemUpdates {
	readonly jobs: LiveJobs;
	private readonly finished = new Map<number, FinishedUpgrade>();

	constructor(private readonly hub: Hub) {
		this.jobs = new LiveJobs((topic, data) => hub.publish(topic, data));
	}

	static key(hostId: number): string {
		return `system:${hostId}`;
	}

	running(hostId: number): boolean {
		return this.jobs.running(SystemUpdates.key(hostId));
	}

	live(hostId: number): { output: string; total: number } | null {
		return this.jobs.live(SystemUpdates.key(hostId));
	}

	last(hostId: number): FinishedUpgrade | null {
		return this.finished.get(hostId) ?? null;
	}

	wait(hostId: number): Promise<boolean> {
		return this.jobs.wait(SystemUpdates.key(hostId));
	}

	async check(hostId: number, user: User): Promise<SystemReport> {
		try {
			const report = await this.hub.request(hostId, "system.check", { refresh: true }, 600_000);
			await audit({
				userId: user.id,
				hostId,
				action: "system.check",
				target: `${report.packages.length} updates`,
				ok: report.error === null,
				detail: report.error,
				ip: user.ip,
			});
			return report;
		} catch (err) {
			await audit({ userId: user.id, hostId, action: "system.check", ok: false, detail: (err as Error).message, ip: user.ip });
			throw err;
		}
	}

	async upgrade(hostId: number, user: User): Promise<void> {
		const key = SystemUpdates.key(hostId);
		if (this.jobs.running(key)) throw new ApiError(409, "busy", "An upgrade already runs on this host.");
		const report = this.hub.system(hostId);
		if (report && !report.permitted) throw new ApiError(409, "not_root", "The agent does not run as root, so it cannot install packages.");
		const host = await getHost(hostId);
		const job = this.jobs.begin(key, { title: `System update on ${host?.name ?? "a host"}`, href: `/hosts/${hostId}/system/upgrade`, hostIds: [hostId] });
		let ended = false;
		const end = async (error: string | null) => {
			if (ended) return;
			ended = true;
			if (error) job.append(`\n${error}\n`);
			this.finished.set(hostId, { ok: error === null, output: job.output(), finishedAt: Date.now() });
			await audit({ userId: user.id, hostId, action: "system.upgrade", ok: error === null, detail: error, ip: user.ip }).catch(() => {});
			job.finish(error === null);
			this.hub.publish(`host:${hostId}`, JSON.stringify({ type: "changed", topic: `host:${hostId}` }));
		};
		try {
			await this.hub.runJob(hostId, "system.upgrade", {}, { data: job.append, end: (error) => void end(error) });
		} catch (err) {
			await end((err as Error).message);
		}
	}

	async reboot(hostId: number, user: User): Promise<void> {
		if (this.running(hostId)) throw new ApiError(409, "busy", "An upgrade runs on this host. Wait for it to finish before rebooting.");
		try {
			await this.hub.request(hostId, "system.reboot", {}, 30_000);
			await audit({ userId: user.id, hostId, action: "system.reboot", ip: user.ip });
		} catch (err) {
			await audit({ userId: user.id, hostId, action: "system.reboot", ok: false, detail: (err as Error).message, ip: user.ip });
			throw err;
		}
	}
}
