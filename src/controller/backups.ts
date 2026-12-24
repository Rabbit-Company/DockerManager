import { generateKey } from "../agent/backup/crypto.ts";
import type { JobProgress } from "../shared/progress.ts";
import type { BackupItem, BackupMode, BackupResult, ContainerSummary, Methods, SyncSourceItem, SyncTargetItem } from "../shared/protocol.ts";
import { otherComposeFiles, relocateLocalPaths } from "../shared/compose.ts";
import { below, hostProvidedPath, resolvePath, safeAbsolute } from "../shared/paths.ts";
import { audit } from "./db/audit.ts";
import {
	backupInUse,
	createBackup,
	createMove,
	createTask,
	createTransfer,
	duePlans,
	finishBackup,
	finishMove,
	finishTask,
	finishTransfer,
	getBackup,
	getDestination,
	getTransfer,
	handOverStack,
	keptBackups,
	markBackupDeleted,
	setMoveBackup,
	setMoveTarget,
	setNextRun,
	setTransferStack,
	type Backup,
	type Plan,
} from "./db/backups.ts";
import { getHost, type Host } from "./db/hosts.ts";
import { handOverSchedule, skippedServices } from "./db/schedules.ts";
import { createStack, findStack, getStack, getVersion, setDeployed, setDirectory, setMovedTo, type Stack, type StackVersion } from "./db/stacks.ts";
import type { Deployments } from "./deployments.ts";
import type { Hub } from "./hub.ts";
import { LiveJobs } from "./jobs.ts";
import { randomToken } from "./lib/crypto.ts";
import { ApiError } from "./lib/errors.ts";
import { logger } from "./lib/logger.ts";
import { nextRun } from "./lib/schedule.ts";
import { Relay } from "./relay.ts";

type User = { id: number | null; ip: string | null };

/** Which backups retention keeps: the newest, then the newest of each of the last N days, weeks and months. */
export function keepSet(backups: { id: number; startedAt: string }[], keep: { daily: number; weekly: number; monthly: number }): Set<number> {
	const sorted = [...backups].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id - a.id);
	const kept = new Set<number>();
	if (sorted[0]) kept.add(sorted[0].id);
	const bucket = (count: number, key: (d: Date) => string) => {
		const seen = new Set<string>();
		for (const b of sorted) {
			if (seen.size >= count) break;
			const k = key(new Date(b.startedAt));
			if (seen.has(k)) continue;
			seen.add(k);
			kept.add(b.id);
		}
	};
	const day = (d: Date) => d.toISOString().slice(0, 10);
	const week = (d: Date) => {
		const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
		const dow = t.getUTCDay() || 7;
		t.setUTCDate(t.getUTCDate() + 4 - dow);
		const start = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
		return `${t.getUTCFullYear()}-W${Math.ceil(((t.getTime() - start.getTime()) / 86_400_000 + 1) / 7)}`;
	};
	const month = (d: Date) => d.toISOString().slice(0, 7);
	bucket(keep.daily, day);
	bucket(keep.weekly, week);
	bucket(keep.monthly, month);
	return kept;
}

function stamp(d: Date): string {
	return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

const plain = (value: string) => value.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 60) || "x";

type LocalItem = Pick<BackupItem, "id" | "kind" | "label" | "path" | "relativePath">;

/** Folders and files a stack reads from outside its own folder, without those inside another one of them. These are the ones a transfer can place elsewhere. */
export function outsideItems(items: LocalItem[]): LocalItem[] {
	const outside = items.filter((item) => (item.kind === "bind" || item.kind === "file") && item.path && item.relativePath === undefined);
	return outside.filter((item) => !outside.some((other) => other.path !== item.path && below(other.path!, item.path!) !== null));
}

export interface LocalPlan {
	/** The compose file for the new host, with moved paths written in. */
	compose: string;
	/** Folders and files the compose file reads, restored before the containers are created. */
	local: string[];
	/** New places of outside folders and files, by backup item, for the restore. */
	mappings: Record<string, string>;
	/** Where each outside folder or file lands on the new host, which must be free there. */
	targets: { path: string; label: string; kind: "bind" | "file" }[];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Plans where a stack's folders and files go on the new host. Those inside the stack folder follow it there. Those outside
 * stay at the same path unless `requested` names a new one; folders inside one that moves move with it, and the compose
 * file is rewritten to match.
 */
export function planLocalPaths(items: LocalItem[], directory: string, compose: string, env: string, requested: Record<string, string>): LocalPlan {
	const unsupported = otherComposeFiles(compose);
	if (unsupported.length > 0)
		throw new ApiError(409, "unsupported", `${unsupported[0]} Paths in other compose files are not changed for the new host. Merge them into this one first.`);
	const local = items.filter((item) => (item.kind === "bind" || item.kind === "file") && item.path);
	for (const item of local)
		if (item.relativePath === undefined && (item.path === directory || below(item.path!, directory) !== null))
			throw new ApiError(409, "stack_folder", `${item.label} is the stack folder or holds it. Mount a folder inside the stack folder instead.`);
	const top = outsideItems(local);
	const moved = new Map<string, string>();
	for (const [id, raw] of Object.entries(requested)) {
		const item = top.find((candidate) => candidate.id === id);
		if (!item) throw new ApiError(400, "bad_path", "A path was given for something this stack does not use. Reload the page.");
		const path = raw.trim();
		if (path === "" || path === item.path) continue;
		if (!safeAbsolute(path) || hostProvidedPath(path))
			throw new ApiError(
				400,
				"bad_path",
				`${item.label}: use an absolute path such as /srv/${item.kind === "file" ? "app/config.yml" : "app"}, not / or a system folder.`,
			);
		moved.set(item.path!, path);
	}
	const targets = top.map((item) => ({ path: moved.get(item.path!) ?? item.path!, label: item.label, kind: item.kind as "bind" | "file" }));
	for (const a of targets)
		for (const b of targets)
			if (a !== b && (a.path === b.path || below(a.path, b.path) !== null))
				throw new ApiError(400, "bad_path", `${b.label} would end up at or inside ${a.path}, where ${a.label} goes. Give them separate paths.`);
	const place = (path: string): string | null => {
		for (const [from, to] of moved) {
			const rest = below(from, path);
			if (rest !== null) return rest === "" ? to : `${to}/${rest}`;
		}
		return null;
	};
	const mappings: Record<string, string> = {};
	for (const item of local) {
		if (item.relativePath !== undefined) continue;
		const target = place(item.path!);
		if (target !== null) mappings[item.id] = target;
	}
	const rewritten = relocateLocalPaths(compose, directory, place);
	for (const from of moved.keys())
		if (new RegExp(`(^|[\\s"':=,\\[])${escapeRegExp(from)}(?=$|[\\s"':/,\\]])`, "m").test(`${rewritten}\n${env}`))
			throw new ApiError(
				409,
				"path_left",
				`${from} is also written where RabbitHop does not change it, such as in .env or a variable. Keep its path, or change the stack files first.`,
			);
	return { compose: rewritten, local: local.map((item) => item.id), mappings, targets };
}

export class Backups {
	readonly jobs: LiveJobs;
	/** Carries direct transfers between agents that cannot reach each other. */
	readonly relay: Relay;
	/** Called after every backup, for alerts. */
	onFinished: ((run: { stack: Stack; backupId: number; ok: boolean; error: string | null }) => void) | null = null;

	constructor(
		private readonly hub: Hub,
		private readonly deployments: Deployments,
	) {
		this.jobs = new LiveJobs((topic, data) => hub.publish(topic, data));
		this.relay = new Relay(hub);
	}

	/** What the stack's host offers to back up. */
	async items(stack: Stack): Promise<BackupItem[]> {
		try {
			return await this.hub.request(stack.hostId, "backup.inventory", { project: stack.name, directory: stack.directory, file: stack.file }, 30_000);
		} catch (err) {
			if (/Unknown method backup\.inventory/.test((err as Error).message))
				throw new ApiError(409, "agent_update", "Update this host's agent to use complete backups.");
			throw err;
		}
	}

	private async checkTargetVolumes(hostId: number, items: BackupItem[]): Promise<void> {
		const names = items.filter((item) => item.kind === "volume").map((item) => item.id.slice("volume:".length));
		const { existing } = await this.hub.request(hostId, "backup.volume.check", { names }, 30_000);
		if (existing.length > 0) throw new ApiError(409, "volume_exists", `The target already has these volumes: ${existing.join(", ")}.`);
	}

	private checkDatabaseVolumes(items: BackupItem[], containers: ContainerSummary[]): void {
		for (const dump of items.filter((item) => item.kind === "dump")) {
			const service = dump.id.slice("dump:".length);
			const container = containers.find((item) => item.service === service || item.name === service);
			const dataRoot = dump.engine === "postgres" ? "/var/lib/postgresql" : dump.engine === "mysql" ? "/var/lib/mysql" : "/data/db";
			if (
				!container?.mounts.some(
					(mount) =>
						((mount.type === "volume" && mount.name) || (mount.type === "bind" && mount.source && !hostProvidedPath(mount.source))) &&
						(mount.destination === dataRoot || mount.destination.startsWith(`${dataRoot}/`) || dataRoot.startsWith(`${mount.destination}/`)),
				)
			)
				throw new ApiError(
					409,
					"database",
					`${dump.label} keeps its data in neither a named volume nor a mounted folder. Its database files cannot be transferred safely.`,
				);
		}
	}

	/**
	 * Copies a stack straight to the target host: its folders while the source keeps running, then the containers are
	 * created stopped, then its volumes, and after the source stops, only what changed. Returns the new stack.
	 */
	private async copyDirect(input: {
		source: Stack;
		targetHost: Host;
		plan: LocalPlan;
		version: StackVersion;
		available: BackupItem[];
		user: User;
		lockKey: string;
		running: boolean;
		append: (text: string) => void;
		progress: (progress: JobProgress) => void;
		stopSource: () => Promise<void>;
		created: (id: number) => Promise<void>;
	}): Promise<number> {
		const { source, targetHost, plan, version, append } = input;
		const target = await createStack({
			hostId: targetHost.id,
			name: source.name,
			directory: null,
			file: source.file,
			adopted: false,
			compose: plan.compose,
			env: version.env,
			message: `Transferred directly from ${source.name}`,
			userId: input.user.id,
			deployed: false,
		});
		await input.created(target.id);
		this.deployments.lock(target.id, input.lockKey);
		const files = { name: source.name, directory: null, file: source.file, compose: plan.compose, env: version.env };
		append(`Writing the stack files of ${source.name} on ${targetHost.name}\n`);
		const directory = await this.stackJob(targetHost.id, { ...files, action: "stage" }, append);
		if (!directory) throw new Error("The target did not return its stack folder.");
		await setDirectory(target.id, directory);
		const local = input.available.filter((item) => (item.kind === "bind" || item.kind === "file") && item.path);
		// A folder inside another one travels with it.
		const folders = local.filter((item) => !local.some((other) => other !== item && other.kind === "bind" && below(other.path!, item.path!) !== null));
		const volumes = input.available.filter((item) => item.kind === "volume");
		const send = (item: BackupItem): SyncSourceItem =>
			item.kind === "volume"
				? { id: item.id, kind: "volume", label: item.label, volume: item.id.slice("volume:".length) }
				: { id: item.id, kind: item.kind as "bind" | "file", label: item.label, path: item.path! };
		const receive = (item: BackupItem): SyncTargetItem =>
			item.kind === "volume"
				? { id: item.id, kind: "volume", volume: item.id.slice("volume:".length) }
				: {
						id: item.id,
						kind: item.kind as "bind" | "file",
						path: item.relativePath !== undefined ? resolvePath(directory, item.relativePath) : (plan.mappings[item.id] ?? item.path!),
					};
		for (const item of folders) if (plan.mappings[item.id]) append(`${item.label} goes to ${plan.mappings[item.id]}\n`);
		const session = randomToken(24);
		const key = generateKey();
		const token = randomToken(32);
		this.relay.open(session, source.hostId, targetHost.id);
		try {
			let urls: string[] = [];
			if (folders.length + volumes.length > 0) {
				const opened = await this.hub.request(
					targetHost.id,
					"sync.open",
					{ session, key, token, directory, items: [...folders, ...volumes].map(receive) },
					60_000,
				);
				urls = opened.addresses.map((address) => `http://${address}:${opened.port}`);
			}
			const copy = async (phase: 1 | 2, items: BackupItem[]) => {
				if (items.length > 0)
					await this.backupJob(source.hostId, "sync.send", { session, key, token, urls, phase, items: items.map(send) }, append, input.progress);
			};
			if (folders.length > 0) {
				append(`Copying ${folders.length} folder(s) and file(s)${input.running ? ` while ${source.name} keeps running` : ""}\n`);
				await copy(1, folders);
			}
			append(`Creating the containers of ${source.name} without starting them\n`);
			await this.stackJob(targetHost.id, { ...files, directory, action: "create" }, append);
			const targetVolumes = new Set((await this.items({ ...target, directory })).filter((item) => item.kind === "volume").map((item) => item.id));
			if (volumes.some((item) => !targetVolumes.has(item.id)) || targetVolumes.size !== volumes.length)
				throw new Error("The named volumes on the target differ from the source. Check them before starting the stack.");
			if (volumes.length > 0) {
				append(`Copying ${volumes.length} named volume(s)${input.running ? ` while ${source.name} keeps running` : ""}\n`);
				await copy(1, volumes);
			}
			await input.stopSource();
			if (folders.length + volumes.length > 0) {
				append("Sending what changed since the first copy\n");
				await copy(2, [...folders, ...volumes]);
			}
		} finally {
			this.relay.close(session);
			await Promise.allSettled([
				this.hub.request(targetHost.id, "sync.close", { session }, 30_000),
				this.hub.request(source.hostId, "sync.forget", { session }, 30_000),
			]);
		}
		await setDeployed(target.id, 1);
		await this.hub.request(targetHost.id, "snapshot.refresh", {});
		return target.id;
	}

	/** Refuses a transfer that would put a folder or file where the new host already has something, before anything stops. */
	private async checkTargetPaths(hostId: number, hostName: string, plan: LocalPlan): Promise<void> {
		if (plan.local.length === 0) return;
		let states: Methods["backup.paths"]["result"]["paths"];
		try {
			states = (await this.hub.request(hostId, "backup.paths", { paths: plan.targets.map((target) => target.path) }, 30_000)).paths;
		} catch (err) {
			if (/Unknown method backup\.paths/.test((err as Error).message))
				throw new ApiError(409, "agent_update", `Update the agent on ${hostName} to transfer stacks that use folders or files from the host.`);
			throw err;
		}
		for (const target of plan.targets) {
			const state = states.find((entry) => entry.path === target.path)?.state ?? "unsafe";
			if (state === "missing" || (state === "empty" && target.kind === "bind")) continue;
			const where = `${target.path} on ${hostName}`;
			throw new ApiError(
				409,
				"path_used",
				state === "mount"
					? `${where} is a mounted disk. Choose a folder inside it for ${target.label}.`
					: state === "unsafe"
						? `${where} cannot be used for ${target.label}. Choose another path.`
						: `${where} already exists${target.kind === "bind" ? " and is not empty" : ""}. A transfer never replaces data, so choose another path for ${target.label}.`,
			);
		}
	}

	private async stackJob(hostId: number, params: Omit<Methods["stack.run"]["params"], "stream">, output: (text: string) => void): Promise<string> {
		let finish!: (error: string | null) => void;
		const done = new Promise<void>((resolve, reject) => {
			finish = (error) => (error ? reject(new Error(error)) : resolve());
		});
		const result = await this.hub.runStack(hostId, params, { data: output, end: finish });
		await done;
		return result.directory;
	}

	private async backupJob<M extends "backup.verify" | "backup.restore" | "sync.send">(
		hostId: number,
		method: M,
		params: Omit<Methods[M]["params"], "stream">,
		output: (text: string) => void,
		progress?: (progress: JobProgress) => void,
	): Promise<void> {
		let finish!: (error: string | null) => void;
		const done = new Promise<void>((resolve, reject) => {
			finish = (error) => (error ? reject(new Error(error)) : resolve());
		});
		await this.hub.runJob(hostId, method, params, { data: output, progress, end: finish });
		await done;
	}

	/**
	 * Moves a stack to another host, directly between the hosts or, with a destination, through a fresh backup. A direct
	 * move copies while the source runs and stops it only to send what changed; a move through a backup stops it first.
	 * Once the target is healthy, the source containers are removed unless `keepSource` asks to leave them stopped for a
	 * manual check. Volumes and files on the old host always stay.
	 */
	async move(
		source: Stack,
		targetHostId: number,
		destinationId: number | null,
		user: User,
		keepSource = false,
		paths: Record<string, string> = {},
	): Promise<number> {
		const targetHost = await getHost(targetHostId);
		const destination = destinationId === null ? null : await getDestination(destinationId);
		if (!targetHost || !targetHost.enrolled || (destinationId !== null && !destination))
			throw new ApiError(404, "not_found", "The target host or destination is missing.");
		if (source.deployedVersion === null) throw new ApiError(409, "unsupported", "Deploy the stack before transferring it.");
		if (source.hostId === targetHostId) throw new ApiError(400, "same_host", "Choose another host.");
		if (!this.hub.isOnline(source.hostId) || !this.hub.isOnline(targetHostId)) throw new ApiError(409, "offline", "Both hosts must be online.");
		const lockKey = `move:${randomToken(12)}`;
		this.deployments.lock(source.id, lockKey);
		let available: BackupItem[];
		let version: StackVersion;
		let plan: LocalPlan;
		let wasRunning: boolean;
		let moveId: number;
		try {
			await Promise.all([this.hub.request(source.hostId, "snapshot.refresh", {}), this.hub.request(targetHostId, "snapshot.refresh", {})]);
			const sourceFacts = this.hub.facts(source.hostId);
			const targetFacts = this.hub.facts(targetHostId);
			if (!sourceFacts || !targetFacts || sourceFacts.runtime !== targetFacts.runtime)
				throw new ApiError(409, "runtime", "Both hosts must use the same container runtime.");
			if (await findStack(targetHostId, source.name)) throw new ApiError(409, "exists", "A stack with this name already exists on the target host.");
			if (this.hub.snapshot(targetHostId)?.containers.some((container) => container.project === source.name))
				throw new ApiError(409, "exists", "A project with this name already runs on the target host.");
			const sourceContainers = this.hub.snapshot(source.hostId)?.containers.filter((container) => container.project === source.name);
			if (!sourceContainers || sourceContainers.length === 0) throw new ApiError(409, "missing", "The source stack has no containers to transfer.");
			wasRunning = sourceContainers.some((container) => container.state === "running");
			available = await this.items(source);
			await this.checkTargetVolumes(targetHostId, available);
			this.checkDatabaseVolumes(available, sourceContainers);
			const saved = await getVersion(source.id, source.deployedVersion);
			if (!saved) throw new ApiError(404, "not_found", "The deployed stack version is missing.");
			if (!source.directory) throw new ApiError(409, "missing", "The source stack has no folder on its host.");
			version = saved;
			plan = planLocalPaths(available, source.directory, saved.compose, saved.env, paths);
			await this.checkTargetPaths(targetHostId, targetHost.name, plan);
			// The source writes the backup after it is stopped, so a destination it cannot reach would only cost downtime.
			const sourceHost = await getHost(source.hostId);
			await Promise.all(
				[
					{ id: source.hostId, name: sourceHost?.name ?? "The source host" },
					{ id: targetHostId, name: targetHost.name },
				].map(async (host) => {
					if (!destination) {
						try {
							await this.hub.request(host.id, "sync.check", {}, 30_000);
						} catch (err) {
							if (/Unknown method sync\.check/.test((err as Error).message))
								throw new ApiError(409, "agent_update", `Update the agent on ${host.name} to transfer directly, or choose a backup destination.`);
							throw err;
						}
						return;
					}
					try {
						await this.hub.request(host.id, "backup.test", { destination: destination.config }, 60_000);
					} catch (err) {
						throw new ApiError(409, "destination", `${host.name} cannot use the backup destination ${destination.name}: ${(err as Error).message}`);
					}
				}),
			);
			moveId = await createMove(source.id, targetHostId, destinationId, user.id, keepSource);
		} catch (err) {
			this.deployments.unlock(source.id, lockKey);
			throw err;
		}
		const key = `move:${moveId}`;
		const job = this.jobs.begin(key, {
			title: `Transfer of ${source.name} to ${targetHost.name}`,
			href: `/hosts/${source.hostId}/stacks/${source.id}/transfers/${moveId}`,
			hostIds: [source.hostId, targetHostId],
		});
		const run = async () => {
			let stopAttempted = false;
			let targetStartAttempted = false;
			let targetStackId: number | null = null;
			let transferId: number | null = null;
			const stopSource = async () => {
				if (wasRunning) {
					stopAttempted = true;
					job.append(`Stopping ${source.name} on the source host\n`);
					await this.stackJob(
						source.hostId,
						{ name: source.name, directory: source.directory, file: source.file, compose: "", env: "", action: "stop" },
						job.append,
					);
				}
				await this.hub.request(source.hostId, "snapshot.refresh", {});
				if (this.hub.snapshot(source.hostId)?.containers.some((container) => container.project === source.name && container.state === "running"))
					throw new Error("A source container is still running after the stop command.");
			};
			try {
				if (!destination) {
					targetStackId = await this.copyDirect({
						source,
						targetHost,
						plan,
						version,
						available,
						user,
						lockKey,
						running: wasRunning,
						append: job.append,
						progress: job.progress,
						stopSource,
						created: async (id) => {
							targetStackId = id;
							await setMoveTarget(moveId, id);
						},
					});
				} else {
					await stopSource();
					job.append(`Saving stack files, named volumes${plan.local.length > 0 ? " and folders" : ""} while the source is stopped\n`);
					const items = available.filter((item) => item.kind !== "dump").map((item) => item.id);
					const backupId = await this.start(source, { destinationId: destination.id, mode: "stop", items, trigger: "manual", lockOwner: lockKey }, user);
					await setMoveBackup(moveId, backupId);
					await this.jobs.wait(`backup:${backupId}`);
					const backup = await getBackup(backupId);
					if (!backup || backup.status !== "ok") throw new Error(`The backup failed: ${backup?.output ?? "no result"}`);
					await this.hub.request(source.hostId, "snapshot.refresh", {});
					if (this.hub.snapshot(source.hostId)?.containers.some((container) => container.project === source.name && container.state === "running"))
						throw new Error("A source container started during the backup. The transfer was stopped before the target started.");
					job.append(`Backup ${backupId} complete. Restoring it on ${targetHost.name}\n`);
					transferId = await this.transfer(backup, targetHostId, user, lockKey, paths);
					await this.jobs.wait(`transfer:${transferId}`);
					const transfer = await getTransfer(transferId);
					targetStackId = transfer?.targetStackId ?? null;
					if (!transfer || transfer.status !== "ok" || !targetStackId) throw new Error(`The restore failed: ${transfer?.output ?? "no result"}`);
				}
				await setMoveTarget(moveId, targetStackId);
				const target = await getStack(targetStackId);
				if (!target) throw new Error("The target stack was removed.");
				job.append("Starting the target and checking container health\n");
				targetStartAttempted = true;
				const skipServices = await skippedServices(source.id);
				await this.stackJob(
					targetHostId,
					{
						name: target.name,
						directory: target.directory,
						file: target.file,
						compose: plan.compose,
						env: version.env,
						action: "deploy",
						...(skipServices.length > 0 ? { skipServices } : {}),
					},
					job.append,
				);
				await this.hub.request(targetHostId, "snapshot.refresh", {});
				await this.hub.request(source.hostId, "snapshot.refresh", {});
				if (this.hub.snapshot(source.hostId)?.containers.some((container) => container.project === source.name && container.state === "running"))
					throw new Error("A source container restarted during transfer. The target will be stopped.");
				if (keepSource) job.append("Keeping the stopped source containers, as asked. Remove the old stack when the new copy works.\n");
				else {
					job.append("Removing the stopped source containers while keeping their volumes\n");
					await this.stackJob(
						source.hostId,
						{ name: source.name, directory: source.directory, file: source.file, compose: "", env: "", action: "down" },
						job.append,
					);
				}
				await setDeployed(source.id, null);
				await setMovedTo(source.id, targetStackId);
				const handed = await handOverStack(source.id, targetStackId);
				if (await handOverSchedule(source.id, targetStackId)) job.append("The run schedule now belongs to the stack on the new host.\n");
				job.append(
					handed.plan
						? "The backup plan and update settings now belong to the stack on the new host.\n"
						: "The update settings were copied. This stack had no backup plan, so set one up on the new host.\n",
				);
				job.append(
					keepSource
						? "Transfer complete. The old copy is stopped and cannot be started from here. Remove it with Take it down first when the new copy works.\n"
						: "Transfer complete. The source volumes and stack files remain available, and the old copy cannot be started by accident.\n",
				);
				await finishMove(moveId, "ok", job.output());
				await audit({ userId: user.id, hostId: targetHostId, action: "stack.move", target: source.name, ok: true, ip: user.ip });
				job.finish(true);
			} catch (err) {
				job.append(`Transfer failed: ${(err as Error).message}\n`);
				let targetStopped = true;
				if (targetStartAttempted && targetStackId !== null) {
					try {
						const target = await getStack(targetStackId);
						if (target)
							await this.stackJob(
								targetHostId,
								{ name: target.name, directory: target.directory, file: target.file, compose: "", env: "", action: "stop" },
								job.append,
							);
						job.append("Stopped the target containers.\n");
					} catch (stopError) {
						targetStopped = false;
						job.append(`Could not stop the target: ${(stopError as Error).message}. The source remains stopped.\n`);
					}
				}
				if (targetStackId !== null) await setDeployed(targetStackId, null).catch(() => {});
				if (stopAttempted && wasRunning && targetStopped) {
					try {
						await this.stackJob(
							source.hostId,
							{ name: source.name, directory: source.directory, file: source.file, compose: version.compose, env: version.env, action: "deploy" },
							job.append,
						);
						job.append("Restarted the source stack.\n");
					} catch (restartError) {
						job.append(`Could not restart the source: ${(restartError as Error).message}. Start it manually.\n`);
					}
				}
				await finishMove(moveId, "failed", job.output());
				await audit({
					userId: user.id,
					hostId: source.hostId,
					action: "stack.move",
					target: source.name,
					ok: false,
					detail: (err as Error).message,
					ip: user.ip,
				});
				job.finish(false);
			} finally {
				if (targetStackId === null && transferId !== null) targetStackId = (await getTransfer(transferId).catch(() => null))?.targetStackId ?? null;
				if (targetStackId !== null) this.deployments.unlock(targetStackId, lockKey);
				this.deployments.unlock(source.id, lockKey);
				this.hub.publish(`host:${source.hostId}`, JSON.stringify({ type: "changed", topic: `host:${source.hostId}` }));
				this.hub.publish(`host:${targetHostId}`, JSON.stringify({ type: "changed", topic: `host:${targetHostId}` }));
			}
		};
		void run();
		return moveId;
	}

	async start(
		stack: Stack,
		options: { destinationId: number; mode: BackupMode; items: string[] | null; trigger: "schedule" | "manual"; plan?: Plan | null; lockOwner?: string },
		user: User,
	): Promise<number> {
		if (!this.hub.isOnline(stack.hostId)) throw new ApiError(409, "offline", "The agent of this host is offline.");
		const destination = await getDestination(options.destinationId);
		if (!destination) throw new ApiError(404, "not_found", "This backup destination does not exist.");
		const host = await getHost(stack.hostId);
		const available = await this.items(stack);
		const chosen = options.items === null ? available : available.filter((i) => options.items!.includes(i.id));
		if (chosen.length === 0) throw new ApiError(400, "nothing", "Nothing to back up. Choose at least one item.");
		const requirements = [...new Set(available.flatMap((item) => item.requirements ?? []))];
		if (requirements.length > 0) chosen[0] = { ...chosen[0]!, requirements };
		if (chosen.length < available.length)
			chosen[0] = { ...chosen[0]!, warning: `Partial backup: ${available.length - chosen.length} available item(s) were not selected.` };
		const startedAt = new Date();
		const set = `rabbithop/${plain(host?.name ?? "host")}-${stack.hostId}/${plain(stack.name)}/${stamp(startedAt)}-${randomToken(4).replace(/[^A-Za-z0-9]/g, "x")}`;
		const backupId = await createBackup({
			stackId: stack.id,
			stackVersion: stack.deployedVersion,
			destinationId: destination.id,
			setPath: set,
			trigger: options.trigger,
			mode: options.mode,
			userId: user.id,
		});
		const key = `backup:${backupId}`;
		const owned = options.lockOwner !== undefined && this.deployments.busy(stack.id) === options.lockOwner;
		if (!owned)
			try {
				this.deployments.lock(stack.id, key);
			} catch (err) {
				await finishBackup(backupId, "failed", (err as Error).message);
				throw err;
			}
		const job = this.jobs.begin(key, {
			title: `Backup of ${stack.name}`,
			href: `/hosts/${stack.hostId}/stacks/${stack.id}/backups/${backupId}`,
			hostIds: [stack.hostId],
		});
		job.append(
			`Backing up ${chosen.length} item(s) of ${stack.name} to ${destination.name}, ${options.mode === "stop" ? "with the containers stopped" : "while the containers run"}\n`,
		);
		let ended = false;
		const end = async (error: string | null, result?: unknown) => {
			if (ended) return;
			ended = true;
			if (!owned) this.deployments.unlock(stack.id, key);
			if (error) job.append(`\n${error}\n`);
			const ok = error === null;
			const summary = (result ?? { items: [], bytes: 0 }) as BackupResult;
			await finishBackup(backupId, ok ? "ok" : "failed", job.output(), summary.items ?? [], summary.bytes ?? 0);
			await audit({
				userId: user.id,
				hostId: stack.hostId,
				action: "backup.run",
				target: `${stack.name} to ${destination.name}`,
				ok,
				detail: error,
				ip: user.ip,
			});
			if (ok && options.plan) await this.prune(stack, options.plan).catch((err: Error) => logger.warn(`Retention for ${stack.name} failed: ${err.message}`));
			this.hub.publish(`host:${stack.hostId}`, JSON.stringify({ type: "changed", topic: `host:${stack.hostId}` }));
			job.finish(ok);
			this.onFinished?.({ stack, backupId, ok, error });
		};
		try {
			await this.hub.runJob(
				stack.hostId,
				"backup.run",
				{
					destination: destination.config,
					key: destination.key,
					set,
					project: stack.name,
					directory: stack.directory,
					file: stack.file,
					items: chosen,
					mode: options.mode,
				},
				{ data: job.append, progress: job.progress, end: (error, result) => void end(error, result) },
			);
		} catch (err) {
			await end((err as Error).message);
		}
		return backupId;
	}

	private async task(backup: Backup, kind: "restore" | "verify", items: string[], user: User, mappings: Record<string, string> = {}): Promise<number> {
		const stack = await getStack(backup.stackId);
		if (!stack) throw new ApiError(404, "not_found", "This stack does not exist.");
		if (!this.hub.isOnline(stack.hostId)) throw new ApiError(409, "offline", "The agent of this host is offline.");
		const destination = await getDestination(backup.destinationId);
		if (!destination) throw new ApiError(404, "not_found", "The destination of this backup was removed.");
		const taskId = await createTask(backup.id, kind, items, user.id);
		const key = `task:${taskId}`;
		try {
			this.deployments.lock(stack.id, key);
		} catch (err) {
			await finishTask(taskId, "failed", (err as Error).message);
			throw err;
		}
		const job = this.jobs.begin(key, {
			title: `${kind === "restore" ? "Restore" : "Check"} of a ${stack.name} backup`,
			href: `/hosts/${stack.hostId}/stacks/${stack.id}/backups/${backup.id}/tasks/${taskId}`,
			hostIds: [stack.hostId],
		});
		let ended = false;
		const end = async (error: string | null) => {
			if (ended) return;
			ended = true;
			this.deployments.unlock(stack.id, key);
			if (error) job.append(`\n${error}\n`);
			const ok = error === null;
			await finishTask(taskId, ok ? "ok" : "failed", job.output());
			await audit({
				userId: user.id,
				hostId: stack.hostId,
				action: `backup.${kind}`,
				target: `${stack.name} backup ${backup.id}`,
				ok,
				detail: error,
				ip: user.ip,
			});
			this.hub.publish(`host:${stack.hostId}`, JSON.stringify({ type: "changed", topic: `host:${stack.hostId}` }));
			job.finish(ok);
		};
		const target = { destination: destination.config, key: destination.key, set: backup.setPath };
		const sink = { data: job.append, progress: job.progress, end: (error: string | null) => void end(error) };
		try {
			if (kind === "restore")
				await this.hub.runJob(stack.hostId, "backup.restore", { ...target, project: stack.name, directory: stack.directory, items, mappings }, sink);
			else await this.hub.runJob(stack.hostId, "backup.verify", target, sink);
		} catch (err) {
			await end((err as Error).message);
		}
		return taskId;
	}

	restore(backup: Backup, items: string[], user: User, mappings: Record<string, string> = {}): Promise<number> {
		if (backup.status !== "ok" || backup.deletedAt) throw new ApiError(409, "unusable", "Only a complete backup can be restored.");
		const known = new Set(backup.items.map((i) => i.id));
		const chosen = items.filter((i) => known.has(i));
		if (chosen.length === 0) throw new ApiError(400, "nothing", "Choose at least one item to restore.");
		return this.task(backup, "restore", chosen, user, mappings);
	}

	verify(backup: Backup, user: User): Promise<number> {
		if (backup.status !== "ok" || backup.deletedAt) throw new ApiError(409, "unusable", "Only a complete backup can be verified.");
		return this.task(backup, "verify", [], user);
	}

	async transfer(backup: Backup, targetHostId: number, user: User, lockOwner?: string, paths: Record<string, string> = {}): Promise<number> {
		if (backup.status !== "ok" || backup.deletedAt || backup.mode !== "stop" || backup.stackVersion === null)
			throw new ApiError(409, "unusable", 'Use a complete backup of the deployed version, made with "Stop the containers".');
		const source = await getStack(backup.stackId);
		const targetHost = await getHost(targetHostId);
		const destination = await getDestination(backup.destinationId);
		if (!source || !targetHost || !targetHost.enrolled || !destination)
			throw new ApiError(404, "not_found", "The stack, target host or destination is missing.");
		if (source.hostId === targetHostId) throw new ApiError(400, "same_host", "Choose another host.");
		if (!this.hub.isOnline(source.hostId) || !this.hub.isOnline(targetHostId)) throw new ApiError(409, "offline", "Both hosts must be online.");
		if (source.deployedVersion !== backup.stackVersion)
			throw new ApiError(409, "changed", "The source stack has changed since this backup. Make a new backup.");
		if (await findStack(targetHostId, source.name)) throw new ApiError(409, "exists", "A stack with this name already exists on the target host.");
		if (this.hub.snapshot(targetHostId)?.containers.some((container) => container.project === source.name))
			throw new ApiError(409, "exists", "A project with this name already runs on the target host.");
		await this.hub.request(source.hostId, "snapshot.refresh", {});
		const sourceContainers = this.hub.snapshot(source.hostId)?.containers.filter((container) => container.project === source.name);
		if (!sourceContainers || sourceContainers.length === 0) throw new ApiError(409, "missing", "The source stack has no containers to transfer.");
		const available = await this.items(source);
		this.checkDatabaseVolumes(available, sourceContainers);
		const saved = new Set(backup.items.map((item) => item.id));
		if (!saved.has("files") || available.some((item) => (item.kind === "volume" || item.kind === "bind" || item.kind === "file") && !saved.has(item.id)))
			throw new ApiError(409, "incomplete", "This backup is missing stack files, a named volume or a folder the stack uses. Make a backup of everything.");
		if (backup.items.some((item) => item.warning)) throw new ApiError(409, "incomplete", "This backup contains files that changed while being read.");
		const version = await getVersion(source.id, backup.stackVersion);
		if (!version) throw new ApiError(404, "not_found", "The stack version saved with this backup is missing.");
		if (!source.directory) throw new ApiError(409, "missing", "The source stack has no folder on its host.");
		const plan = planLocalPaths(backup.items, source.directory, version.compose, version.env, paths);
		await this.checkTargetVolumes(targetHostId, backup.items);
		await this.checkTargetPaths(targetHostId, targetHost.name, plan);
		const transferId = await createTransfer(backup.id, targetHostId, user.id);
		const key = `transfer:${transferId}`;
		const job = this.jobs.begin(key, {
			title: `Restore of ${source.name} on ${targetHost.name}`,
			href: `/hosts/${source.hostId}/stacks/${source.id}/backups/${backup.id}/transfers/${transferId}`,
			hostIds: [source.hostId, targetHostId],
		});
		const run = async () => {
			let target: Stack | null = null;
			try {
				job.append(`Checking backup access from ${targetHost.name}\n`);
				await this.backupJob(targetHostId, "backup.verify", { destination: destination.config, key: destination.key, set: backup.setPath }, job.append);
				target = await createStack({
					hostId: targetHostId,
					name: source.name,
					directory: null,
					file: source.file,
					adopted: false,
					compose: plan.compose,
					env: version.env,
					message: `Transferred from ${source.name} backup ${backup.id}`,
					userId: user.id,
					deployed: false,
				});
				await setTransferStack(transferId, target.id);
				this.deployments.lock(target.id, lockOwner ?? key);
				const files = { name: source.name, directory: null, file: source.file, compose: plan.compose, env: version.env };
				const store = { destination: destination.config, key: destination.key, set: backup.setPath, project: source.name };
				let directory: string | null;
				if (plan.local.length === 0) {
					job.append(`Preparing ${source.name} on ${targetHost.name} without starting containers\n`);
					directory = await this.stackJob(targetHostId, { ...files, action: "prepare" }, job.append);
					if (!directory) throw new Error("The target did not return its stack folder.");
					await setDirectory(target.id, directory);
				} else {
					// Compose reads these folders and files when it creates the containers, so they must be in place first.
					job.append(`Writing the stack files of ${source.name} on ${targetHost.name}\n`);
					directory = await this.stackJob(targetHostId, { ...files, action: "stage" }, job.append);
					if (!directory) throw new Error("The target did not return its stack folder.");
					await setDirectory(target.id, directory);
					for (const [id, path] of Object.entries(plan.mappings)) job.append(`${backup.items.find((item) => item.id === id)?.label ?? id} goes to ${path}\n`);
					job.append(`Restoring ${plan.local.length} folder(s) and file(s)\n`);
					await this.backupJob(targetHostId, "backup.restore", { ...store, directory, items: plan.local, mappings: plan.mappings }, job.append, job.progress);
					job.append(`Creating the containers of ${source.name} without starting them\n`);
					await this.stackJob(targetHostId, { ...files, directory, action: "create" }, job.append);
				}
				const volumes = backup.items.filter((item) => item.kind === "volume").map((item) => item.id);
				const targetItems = await this.items({ ...target, directory });
				const targetVolumes = new Set(targetItems.filter((item) => item.kind === "volume").map((item) => item.id));
				if (volumes.some((id) => !targetVolumes.has(id)) || [...targetVolumes].some((id) => !volumes.includes(id)))
					throw new Error("The named volumes on the target differ from the backup. Check them before starting the stack.");
				if (volumes.length > 0) {
					job.append(`Restoring ${volumes.length} named volume(s)\n`);
					await this.backupJob(targetHostId, "backup.restore", { ...store, directory, items: volumes }, job.append, job.progress);
				}
				await setDeployed(target.id, 1);
				await this.hub.request(targetHostId, "snapshot.refresh", {});
				job.append("Transfer complete. The target containers are stopped. Review the stack and start it when ready.\n");
				await finishTransfer(transferId, "ok", job.output());
				await audit({ userId: user.id, hostId: targetHostId, action: "backup.transfer", target: source.name, ok: true, ip: user.ip });
				job.finish(true);
			} catch (err) {
				job.append(`Transfer failed: ${(err as Error).message}\n`);
				await finishTransfer(transferId, "failed", job.output());
				await audit({
					userId: user.id,
					hostId: targetHostId,
					action: "backup.transfer",
					target: source.name,
					ok: false,
					detail: (err as Error).message,
					ip: user.ip,
				});
				job.finish(false);
			} finally {
				if (target && lockOwner === undefined) this.deployments.unlock(target.id, key);
				this.hub.publish(`host:${targetHostId}`, JSON.stringify({ type: "changed", topic: `host:${targetHostId}` }));
			}
		};
		void run();
		return transferId;
	}

	async remove(backup: Backup, user: User): Promise<void> {
		if (await backupInUse(backup.id)) throw new ApiError(409, "busy", "This backup is being transferred. Wait for the transfer to finish.");
		const stack = await getStack(backup.stackId);
		const destination = await getDestination(backup.destinationId);
		if (stack && destination && backup.status !== "running") {
			await this.hub.request(stack.hostId, "backup.delete", { destination: destination.config, set: backup.setPath }, 120_000);
		}
		await markBackupDeleted(backup.id);
		await audit({
			userId: user.id,
			hostId: stack?.hostId ?? null,
			action: "backup.delete",
			target: `${stack?.name ?? "stack"} backup ${backup.id}`,
			ip: user.ip,
		});
	}

	/** Deletes backups retention no longer keeps. Only complete backups at the plan's destination count. */
	async prune(stack: Stack, plan: Plan): Promise<number> {
		const list = await keptBackups(stack.id, plan.destinationId);
		const keep = keepSet(list, { daily: plan.keepDaily, weekly: plan.keepWeekly, monthly: plan.keepMonthly });
		let removed = 0;
		for (const b of list) {
			if (keep.has(b.id)) continue;
			await this.remove(b, { id: null, ip: null });
			removed++;
		}
		return removed;
	}

	/** Starts plans that are due. A host that is offline or busy is tried again on the next tick. */
	async tick(now = new Date()): Promise<number> {
		let started = 0;
		for (const plan of await duePlans(now)) {
			const stack = await getStack(plan.stackId);
			if (!stack) continue;
			if (!this.hub.isOnline(stack.hostId) || this.deployments.busy(stack.id)) continue;
			await setNextRun(stack.id, nextRun(plan.schedule, now));
			try {
				await this.start(stack, { destinationId: plan.destinationId, mode: plan.mode, items: plan.items, trigger: "schedule", plan }, { id: null, ip: null });
				started++;
			} catch (err) {
				logger.warn(`Scheduled backup of ${stack.name} did not start: ${(err as Error).message}`);
			}
		}
		return started;
	}
}
