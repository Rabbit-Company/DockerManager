import type { StorageReport } from "../shared/protocol.ts";
import {
	createParamsProblem,
	type CheckAction,
	type CreateArrayParams,
	type CreatedArray,
	type DeleteArrayParams,
	type DeletedArray,
	type MemberParams,
	type ImportParams,
	type ImportedArray,
	isArrayUuid,
} from "../shared/raid.ts";
import { forgetArray, rememberArray } from "./db/arrays.ts";
import { audit } from "./db/audit.ts";
import type { Host } from "./db/hosts.ts";
import type { Hub } from "./hub.ts";
import { LiveJobs } from "./jobs.ts";
import { ApiError } from "./lib/errors.ts";

export interface FinishedDiskJob {
	title: string;
	ok: boolean;
	output: string;
	finishedAt: number;
}

type User = { id: number | null; ip: string | null };

/** Why disks on this host cannot be changed from here, or null when they can. */
export function managementProblem(host: Pick<Host, "diskManagement">, report: StorageReport | null, online: boolean): string | null {
	if (!host.diskManagement) return "Disk management is off for this host. Turn it on in the host's Settings.";
	if (!online) return "The agent is offline.";
	if (!report?.management) return "Update the agent to manage disks.";
	if (!report.management.root) return "The agent does not run as root, so it cannot change disks.";
	if (report.management.missing.length > 0) return `Install ${report.management.missing.join(", ")} on this host first.`;
	return null;
}

function isCreated(value: unknown): value is CreatedArray {
	const v = value as CreatedArray;
	return typeof v === "object" && v !== null && typeof v.uuid === "string" && v.uuid !== "" && typeof v.name === "string" && typeof v.mountPoint === "string";
}

/**
 * Creating and deleting RAID arrays. One operation per host at a time; its
 * output goes to `disks:{hostId}` while it runs and the last one is kept.
 */
export class DiskOperations {
	readonly jobs: LiveJobs;
	private readonly finished = new Map<number, FinishedDiskJob>();
	private readonly titles = new Map<number, string>();

	constructor(private readonly hub: Hub) {
		this.jobs = new LiveJobs((topic, data) => hub.publish(topic, data));
	}

	static key(hostId: number): string {
		return `disks:${hostId}`;
	}

	running(hostId: number): boolean {
		return this.jobs.running(DiskOperations.key(hostId));
	}

	title(hostId: number): string | null {
		return this.titles.get(hostId) ?? null;
	}

	live(hostId: number): { output: string; total: number } | null {
		return this.jobs.live(DiskOperations.key(hostId));
	}

	last(hostId: number): FinishedDiskJob | null {
		return this.finished.get(hostId) ?? null;
	}

	wait(hostId: number): Promise<boolean> {
		return this.jobs.wait(DiskOperations.key(hostId));
	}

	private gate(host: Host): StorageReport {
		const report = this.hub.storage(host.id);
		const problem = managementProblem(host, report, this.hub.isOnline(host.id));
		if (problem) throw new ApiError(409, "disks_unavailable", problem);
		if (this.running(host.id) || report!.management!.busy) throw new ApiError(409, "busy", "A disk operation already runs on this host.");
		return report!;
	}

	private async start(
		host: Host,
		user: User,
		title: string,
		action: "disks.create" | "disks.delete" | "disks.member" | "disks.import",
		target: string,
		launch: (sink: { data: (text: string) => void; end: (error: string | null, result?: unknown) => void }) => Promise<void>,
		done: (result: unknown) => Promise<string | null>,
	): Promise<void> {
		const job = this.jobs.begin(DiskOperations.key(host.id), { title: `${title} on ${host.name}`, href: `/hosts/${host.id}/disks/job`, hostIds: [host.id] });
		this.titles.set(host.id, title);
		let ended = false;
		const end = async (error: string | null, result?: unknown) => {
			if (ended) return;
			ended = true;
			let detail = error;
			if (!error) detail = await done(result).catch((err: Error) => `Done on the host, but the controller could not record it: ${err.message}`);
			if (error) job.append(`\n${error}\n`);
			this.finished.set(host.id, { title, ok: error === null, output: job.output(), finishedAt: Date.now() });
			await audit({ userId: user.id, hostId: host.id, action, target, ok: error === null, detail, ip: user.ip }).catch(() => {});
			job.finish(error === null);
			this.hub.publish(`host:${host.id}`, JSON.stringify({ type: "changed", topic: `host:${host.id}` }));
		};
		try {
			await launch({ data: job.append, end: (error, result) => void end(error, result) });
		} catch (err) {
			await end((err as Error).message);
		}
	}

	async create(host: Host, params: CreateArrayParams, user: User): Promise<void> {
		const problem = createParamsProblem(params);
		if (problem) throw new ApiError(400, "invalid", problem);
		const report = this.gate(host);
		if (params.filesystem === "xfs" && !report.management!.xfs)
			throw new ApiError(409, "missing_tools", "Install xfsprogs on this host for XFS, or pick ext4.");
		for (const chosen of params.disks) {
			const disk = report.disks?.find((d) => d.name === chosen.name);
			if (!disk || disk.status !== "free") throw new ApiError(409, "disk_in_use", `/dev/${chosen.name} is not free any more. Open the page again.`);
		}
		await this.start(
			host,
			user,
			`Create array ${params.name}`,
			"disks.create",
			params.name,
			(sink) => this.hub.runJob(host.id, "disks.create", params, sink),
			async (result) => {
				if (!isCreated(result)) return "The agent did not say which array it made.";
				await rememberArray(host.id, result);
				return `${params.level} of ${params.disks.map((d) => d.name).join(", ")} at ${params.mountPoint}`;
			},
		);
	}

	async delete(host: Host, params: DeleteArrayParams, user: User): Promise<void> {
		const report = this.gate(host);
		const array = report.arrays.find((a) => a.device === `/dev/${params.device}`);
		if (!array) throw new ApiError(404, "not_found", `/dev/${params.device} is gone.`);
		await this.start(
			host,
			user,
			`Delete ${array.name ?? params.device}`,
			"disks.delete",
			array.name ?? params.device,
			(sink) => this.hub.runJob(host.id, "disks.delete", params, sink),
			async (result) => {
				const uuid = (result as DeletedArray | undefined)?.uuid;
				if (uuid) await forgetArray(host.id, uuid);
				return `${array.level} of ${params.members.join(", ")}`;
			},
		);
	}

	async member(host: Host, params: MemberParams, user: User): Promise<void> {
		const report = this.gate(host);
		const array = report.arrays.find((a) => a.device === `/dev/${params.device}`);
		if (!array) throw new ApiError(404, "not_found", `/dev/${params.device} is gone.`);
		if (params.disk && !report.disks?.some((d) => d.name === params.disk!.name && d.status === "free"))
			throw new ApiError(409, "disk_in_use", `/dev/${params.disk.name} is not free any more. Open the page again.`);
		const name = array.name ?? params.device;
		const title =
			params.action === "replace"
				? `Replace ${params.member} in ${name}`
				: params.action === "add"
					? `Add /dev/${params.disk?.name} to ${name}`
					: `Remove ${params.member} from ${name}`;
		await this.start(
			host,
			user,
			title,
			"disks.member",
			name,
			(sink) => this.hub.runJob(host.id, "disks.member", params, sink),
			async () => title,
		);
	}

	/** Starts or stops a check. Quick, so it is a plain request without a job page. */
	async check(host: Host, device: string, action: CheckAction, user: User): Promise<void> {
		this.gate(host);
		const target = device;
		try {
			await this.hub.request(host.id, "disks.check", { device, action }, 30_000);
			await audit({ userId: user.id, hostId: host.id, action: action === "check" ? "disks.check" : "disks.check.stop", target, ip: user.ip });
		} catch (err) {
			await audit({
				userId: user.id,
				hostId: host.id,
				action: action === "check" ? "disks.check" : "disks.check.stop",
				target,
				ok: false,
				detail: (err as Error).message,
				ip: user.ip,
			});
			throw err;
		}
	}

	async import(host: Host, params: ImportParams, user: User, label = params.uuid.slice(0, 8)): Promise<void> {
		if (!isArrayUuid(params.uuid)) throw new ApiError(400, "invalid", "Unknown array.");
		this.gate(host);
		await this.start(
			host,
			user,
			`Import ${label}`,
			"disks.import",
			params.uuid,
			(sink) => this.hub.runJob(host.id, "disks.import", params, sink),
			async (result) => {
				const imported = result as ImportedArray | undefined;
				if (!imported?.uuid || typeof imported.mountPoint !== "string") return "The agent did not say what it imported.";
				await rememberArray(host.id, imported);
				return `${imported.name} at ${imported.mountPoint}`;
			},
		);
	}
}
