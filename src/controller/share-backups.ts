import type { Methods, ShareBackupResult, SnapshotListEntry } from "../shared/protocol.ts";
import { keepSet } from "./backups.ts";
import { audit } from "./db/audit.ts";
import { getDestination } from "./db/backups.ts";
import { getHost, type Host } from "./db/hosts.ts";
import {
	createShareBackup,
	createShareTask,
	dueSharePlans,
	finishShareBackup,
	finishShareTask,
	keptShareBackups,
	markShareBackupsDeleted,
	setShareNextRun,
	shareRepo,
	type ShareBackup,
	type SharePlan,
	type ShareTaskKind,
} from "./db/share-backups.ts";
import { findShare, type Share } from "./db/shares.ts";
import type { Hub } from "./hub.ts";
import { LiveJobs } from "./jobs.ts";
import { randomToken } from "./lib/crypto.ts";
import { ApiError } from "./lib/errors.ts";
import { logger } from "./lib/logger.ts";
import { nextRun } from "./lib/schedule.ts";

type User = { id: number | null; ip: string | null };

const plain = (value: string) => value.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 60) || "x";

/** Agents from before share backups answer with an unknown method. */
function agentMessage(err: unknown): string {
	const message = (err as Error).message ?? String(err);
	return /Unknown method sharebackup\./.test(message) ? "Update the agent on this host to back up shares." : message;
}

/** The folder name a restore into the share gets by default, such as "Restored 2026-12-23 0300". */
export function restoreFolderName(backup: Pick<ShareBackup, "startedAt">): string {
	const d = new Date(backup.startedAt);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `Restored ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** A folder name for a restore inside the share: one name, no slashes, nothing hidden or odd. */
export function restoreNameProblem(name: string): string | null {
	if (name.length === 0 || name.length > 200) return "Name the folder the files are restored to.";
	if (name.includes("/") || name.includes("\0") || name === "." || name === ".." || name.startsWith(".")) return "Use a plain folder name, without slashes.";
	return null;
}

/**
 * Incremental backups of shares: runs, retention, restores and checks. Each share does one of these at a time, so a
 * snapshot is never deleted while a backup is adding to the same repository.
 */
export class ShareBackups {
	readonly jobs: LiveJobs;
	private readonly busy = new Map<number, string>();
	/** Called after every backup run, for alerts. */
	onFinished: ((run: { hostId: number; share: Share; backupId: number; ok: boolean; error: string | null }) => void) | null = null;

	constructor(private readonly hub: Hub) {
		this.jobs = new LiveJobs((topic, data) => hub.publish(topic, data));
	}

	running(shareId: number): string | null {
		return this.busy.get(shareId) ?? null;
	}

	private lock(shareId: number, key: string): void {
		if (this.busy.has(shareId)) throw new ApiError(409, "busy", "A backup, restore or check of this share is running. Wait for it to finish.");
		this.busy.set(shareId, key);
	}

	private unlock(shareId: number, key: string): void {
		if (this.busy.get(shareId) === key) this.busy.delete(shareId);
	}

	/** Runs a job on the agent and waits for its end. */
	private async agentJob<M extends "sharebackup.run" | "sharebackup.restore" | "sharebackup.verify" | "sharebackup.prune">(
		hostId: number,
		method: M,
		params: Omit<Methods[M]["params"], "stream">,
		output: (text: string) => void,
	): Promise<Methods[M]["result"]> {
		let finish!: (error: string | null, result?: unknown) => void;
		const done = new Promise<Methods[M]["result"]>((resolve, reject) => {
			finish = (error, result) => (error ? reject(new Error(error)) : resolve(result as Methods[M]["result"]));
		});
		try {
			await this.hub.runJob(hostId, method, params, { data: output, end: finish });
		} catch (err) {
			throw new Error(agentMessage(err));
		}
		return done;
	}

	private async destination(id: number) {
		const destination = await getDestination(id);
		if (!destination) throw new ApiError(404, "not_found", "This backup destination does not exist.");
		return destination;
	}

	private ready(host: Host): void {
		if (!this.hub.isOnline(host.id)) throw new ApiError(409, "offline", "The agent of this host is offline.");
	}

	async start(
		host: Host,
		share: Share,
		options: { destinationId: number; trigger: "schedule" | "manual"; plan: SharePlan | null },
		user: User,
	): Promise<number> {
		this.ready(host);
		const destination = await this.destination(options.destinationId);
		// The share is locked before anything is written, so a second click adds no failed row and two starts never both pass.
		const pending = `pending:${randomToken(8)}`;
		this.lock(share.id, pending);
		let backupId: number;
		let repo: string;
		try {
			// A new folder gets a random part, so two controllers writing to one bucket never share a folder, or clean up each other's pieces.
			repo =
				(await shareRepo(share.id, destination.id)) ??
				`rabbithop/shares/${plain(host.name)}-${host.id}/${plain(share.name)}-${share.id}-${randomToken(6).replace(/[^A-Za-z0-9]/g, "x")}`;
			backupId = await createShareBackup({ shareId: share.id, destinationId: destination.id, repo, trigger: options.trigger, userId: user.id });
		} catch (err) {
			this.unlock(share.id, pending);
			throw err;
		}
		const key = `sharebackup:${backupId}`;
		this.busy.set(share.id, key);
		const job = this.jobs.begin(key, {
			title: `Backup of share ${share.name}`,
			href: `/hosts/${host.id}/shares/${share.id}/backups/${backupId}`,
			hostIds: [host.id],
		});
		job.append(`Backing up ${share.name} (${share.path}) to ${destination.name}, only what changed since the last snapshot\n`);
		let ended = false;
		const end = async (error: string | null, result?: unknown) => {
			if (ended) return;
			ended = true;
			if (error) job.append(`\n${error}\n`);
			const ok = error === null;
			try {
				await finishShareBackup(backupId, ok ? "ok" : "failed", job.output(), ok ? (result as ShareBackupResult) : undefined);
				await audit({
					userId: user.id,
					hostId: host.id,
					action: "share.backup",
					target: `${share.name} to ${destination.name}`,
					ok,
					detail: error,
					ip: user.ip,
				});
				if (ok && options.plan) {
					try {
						await this.retention(host, share, options.plan, job.append);
					} catch (err) {
						job.append(`Old snapshots could not be removed: ${(err as Error).message}. The new snapshot is fine.\n`);
						logger.warn(`Retention for share ${share.name} failed: ${(err as Error).message}`);
					}
					await finishShareBackup(backupId, "ok", job.output(), result as ShareBackupResult);
				}
			} finally {
				this.unlock(share.id, key);
				this.hub.publish(`host:${host.id}`, JSON.stringify({ type: "changed", topic: `host:${host.id}` }));
				job.finish(ok);
				this.onFinished?.({ hostId: host.id, share, backupId, ok, error });
			}
		};
		try {
			await this.hub.runJob(
				host.id,
				"sharebackup.run",
				{ destination: destination.config, key: destination.key, repo, share: share.path, excludeRecycle: !(options.plan?.includeRecycle ?? false) },
				{
					data: job.append,
					progress: job.progress,
					end: (error, result) => void end(error, result).catch((err: Error) => logger.error(`Share backup ${backupId} could not be recorded: ${err.message}`)),
				},
			);
		} catch (err) {
			await end(agentMessage(err));
		}
		return backupId;
	}

	/** Deletes the snapshots the plan no longer keeps at its destination, and the pieces only they needed. */
	private async retention(host: Host, share: Share, plan: SharePlan, output: (text: string) => void): Promise<void> {
		const list = await keptShareBackups(share.id, plan.destinationId);
		const keep = keepSet(list, { daily: plan.keepDaily, weekly: plan.keepWeekly, monthly: plan.keepMonthly });
		const drop = list.filter((b) => !keep.has(b.id));
		if (drop.length === 0) return;
		// One repository per share and destination, but older rows may name another after a rename, so each is pruned on its own.
		const destination = await this.destination(plan.destinationId);
		for (const repo of new Set(drop.map((b) => b.repo))) {
			const inRepo = drop.filter((b) => b.repo === repo);
			output(`Removing ${inRepo.length} snapshot(s) the plan no longer keeps\n`);
			await this.agentJob(
				host.id,
				"sharebackup.prune",
				{ destination: destination.config, key: destination.key, repo, remove: inRepo.map((b) => b.snapshot!) },
				output,
			);
			await markShareBackupsDeleted(inRepo.map((b) => b.id));
		}
	}

	/** A restore, check or deletion of one snapshot, with its own output page. */
	private async task(
		host: Host,
		share: Share,
		backup: ShareBackup,
		kind: ShareTaskKind,
		detail: string,
		user: User,
		work: (output: (text: string) => void, destination: Awaited<ReturnType<ShareBackups["destination"]>>) => Promise<void>,
	): Promise<number> {
		if (backup.status !== "ok" || backup.deletedAt || !backup.snapshot) throw new ApiError(409, "unusable", "Only a complete snapshot can be used.");
		this.ready(host);
		const destination = await this.destination(backup.destinationId);
		const pending = `pending:${randomToken(8)}`;
		this.lock(share.id, pending);
		let taskId: number;
		try {
			taskId = await createShareTask({ shareId: share.id, backupId: backup.id, kind, detail, userId: user.id });
		} catch (err) {
			this.unlock(share.id, pending);
			throw err;
		}
		const key = `sharetask:${taskId}`;
		this.busy.set(share.id, key);
		const job = this.jobs.begin(key, {
			title: `${{ restore: "Restore", verify: "Check", prune: "Removal" }[kind]} of a ${share.name} snapshot`,
			href: `/hosts/${host.id}/shares/${share.id}/backups/${backup.id}/tasks/${taskId}`,
			hostIds: [host.id],
		});
		void (async () => {
			let error: string | null = null;
			try {
				await work(job.append, destination);
			} catch (err) {
				error = (err as Error).message;
				job.append(`\n${error}\n`);
			}
			const ok = error === null;
			try {
				await finishShareTask(taskId, ok ? "ok" : "failed", job.output());
				await audit({
					userId: user.id,
					hostId: host.id,
					action: `share.backup.${kind}`,
					target: `${share.name} ${backup.snapshot}`,
					ok,
					detail: error ?? detail,
					ip: user.ip,
				});
			} finally {
				this.unlock(share.id, key);
				this.hub.publish(`host:${host.id}`, JSON.stringify({ type: "changed", topic: `host:${host.id}` }));
				job.finish(ok);
			}
		})().catch((err: Error) => logger.error(`Share backup task ${taskId} could not be recorded: ${err.message}`));
		return taskId;
	}

	/**
	 * Restores a file or folder of a snapshot. `target` is a folder name inside the share, or an absolute folder on the
	 * host; either must not exist yet or be empty, so nothing is overwritten.
	 */
	restore(host: Host, share: Share, backup: ShareBackup, input: { path: string; target: string }, user: User): Promise<number> {
		const what = input.path ? input.path : "everything";
		const where = input.target.startsWith("/") ? input.target : `${share.path}/${input.target}`;
		return this.task(host, share, backup, "restore", `${what} to ${where}`, user, async (output, destination) => {
			await this.agentJob(
				host.id,
				"sharebackup.restore",
				{
					destination: destination.config,
					key: destination.key,
					repo: backup.repo,
					share: share.path,
					snapshot: backup.snapshot!,
					path: input.path,
					target: input.target,
				},
				output,
			);
		});
	}

	verify(host: Host, share: Share, backup: ShareBackup, full: boolean, user: User): Promise<number> {
		return this.task(host, share, backup, "verify", full ? "read every piece back" : "check every piece is stored", user, async (output, destination) => {
			await this.agentJob(
				host.id,
				"sharebackup.verify",
				{ destination: destination.config, key: destination.key, repo: backup.repo, snapshot: backup.snapshot!, full },
				output,
			);
		});
	}

	/** Deletes one snapshot and the pieces only it needed. */
	remove(host: Host, share: Share, backup: ShareBackup, user: User): Promise<number> {
		return this.task(host, share, backup, "prune", `delete ${backup.snapshot}`, user, async (output, destination) => {
			await this.agentJob(
				host.id,
				"sharebackup.prune",
				{ destination: destination.config, key: destination.key, repo: backup.repo, remove: [backup.snapshot!] },
				output,
			);
			await markShareBackupsDeleted([backup.id]);
		});
	}

	async browse(host: Host, backup: ShareBackup, path: string): Promise<{ entries: SnapshotListEntry[]; truncated: boolean }> {
		if (backup.status !== "ok" || backup.deletedAt || !backup.snapshot) throw new ApiError(409, "unusable", "Only a complete snapshot can be browsed.");
		this.ready(host);
		const destination = await this.destination(backup.destinationId);
		try {
			return await this.hub.request(
				host.id,
				"sharebackup.browse",
				{ destination: destination.config, key: destination.key, repo: backup.repo, snapshot: backup.snapshot, path },
				300_000,
			);
		} catch (err) {
			throw new Error(agentMessage(err));
		}
	}

	/** Starts plans that are due. A host that is offline or busy is tried again on the next tick. */
	async tick(now = new Date()): Promise<number> {
		let started = 0;
		for (const plan of await dueSharePlans(now)) {
			const found = await findShare(plan.shareId);
			const host = found ? await getHost(found.hostId) : null;
			if (!found || !host) continue;
			if (!this.hub.isOnline(host.id) || this.busy.has(plan.shareId)) continue;
			await setShareNextRun(plan.shareId, nextRun(plan.schedule, now));
			try {
				await this.start(host, found.share, { destinationId: plan.destinationId, trigger: "schedule", plan }, { id: null, ip: null });
				started++;
			} catch (err) {
				logger.warn(`Scheduled backup of share ${found.share.name} did not start: ${(err as Error).message}`);
			}
		}
		return started;
	}
}
