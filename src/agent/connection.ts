import {
	CONTAINER_ACTIONS,
	PROTOCOL_VERSION,
	parseControllerMessage,
	type AgentMessage,
	type ContainerAction,
	type DiskUsage,
	type Methods,
	type MetricsSample,
	type StorageReport,
	type SystemReport,
} from "../shared/protocol.ts";
import type { Spindown } from "./spindown.ts";
import type { UpsMonitor } from "./ups.ts";
import type { FileBrowser } from "./files.ts";
import { powerConfigOf, type PowerState } from "../shared/ups.ts";
import { execCommand, type SystemPackages } from "./system.ts";
import type { RaidManager } from "./raid.ts";
import type { ShareManager } from "./shares.ts";
import { sharesConfig } from "../shared/shares.ts";
import { createParams, importParams, memberParams } from "../shared/raid.ts";
import { openExecConsole, type ConsoleHandle } from "./console.ts";
import { selfUpdate, type SelfUpdateInput } from "./self-update.ts";
import { consoleSize, logWindow } from "../shared/protocol.ts";
import { isContainerRef, isImageId } from "../shared/validate.ts";
import { VERSION } from "../shared/version.ts";
import { RuntimeError, type RuntimeClient } from "./docker.ts";
import type { SampleBuffer } from "./metrics.ts";
import { readListeners, readSshSessions, type Firewall } from "./firewall.ts";
import { parseRules, formatRule, MAX_SSH_ALLOW, parseSshAllow, type FirewallPolicy } from "../shared/firewall.ts";
import type { RunParams, StackAction, StackService } from "./stacks.ts";
import { checkRestorePaths, deleteBackup, listItems, restoreBackup, runBackup, testDestination, verifyBackup, type BackupRuntime } from "./backup/runner.ts";
import { backupFolder, browseSnapshot, ownerOf, pruneRepo, restoreFolder, safeRelative, verifySnapshot } from "./backup/repo.ts";
import type { BackupItem, BackupMode, DestinationConfig, Listener, SyncSourceItem, SyncTargetItem } from "../shared/protocol.ts";
import type { JobProgress } from "../shared/progress.ts";
import { closeListener, controllerCheck, internetChecks, openListener, probe } from "./net.ts";
import { chooseTransport, closeReceiver, forgetSent, openReceiver, receive, relayStream, sendItems } from "./sync.ts";
import { hostname } from "node:os";
import { join } from "node:path";
import type { AgentState } from "./state.ts";

const HEARTBEAT_MS = 15_000;
const DEAD_AFTER_MS = 45_000;
const RESNAPSHOT_MS = 60_000;
const SNAPSHOT_DEBOUNCE_MS = 500;
const LOG_FLUSH_MS = 100;
/** Agents report a job's progress at most this often. */
const PROGRESS_MS = 1000;
const MAX_LOG_STREAMS = 20;
const REPLAY_BATCH = 360;
const STREAM_ID = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_CONSOLES = 10;
/** A console nobody typed in for this long is closed. */
const CONSOLE_IDLE_MS = 30 * 60_000;
const CONSOLE_FLUSH_MS = 8;

/**
 * Deploys, backups, restores and upgrades running in this process. They outlive
 * the session that started them, so the count is kept for the whole process.
 */
let runningJobs = 0;

interface OpenConsole {
	handle: ConsoleHandle | null;
	idle: ReturnType<typeof setTimeout> | null;
	closed: boolean;
}

/** The agent runs only rules it can parse itself, so a policy is checked again here instead of trusted as sent. */
function checkPolicyShape(raw: unknown): FirewallPolicy | null {
	if (typeof raw !== "object" || raw === null) return null;
	const p = raw as Record<string, unknown>;
	if (!Array.isArray(p.rules)) return null;
	const text = (p.rules as Parameters<typeof formatRule>[0][]).map((r) => formatRule({ ...r, comment: null })).join("\n");
	const parsed = parseRules(text);
	if (parsed.errors.length > 0 || parsed.rules.length !== p.rules.length) return null;
	const ssh = Number(p.sshPort);
	if (!Number.isInteger(ssh) || ssh < 0 || ssh > 65535) return null;
	const rules = parsed.rules.map((r, i) => ({ ...r, line: Number((p.rules as { line?: number }[])[i]?.line) || r.line }));
	// A controller from before 1.2.0 sends neither, which means anyone and no limit, as it always did.
	const rawAllow = p.sshAllow ?? [];
	if (!Array.isArray(rawAllow) || rawAllow.length > MAX_SSH_ALLOW) return null;
	const allow = parseSshAllow(rawAllow.map(String).join(" "));
	if (allow.errors.length > 0 || allow.list.length !== new Set(rawAllow.map(String)).size) return null;
	const rate = Number(p.sshRate ?? 0);
	if (!Number.isInteger(rate) || rate < 0 || rate > 600) return null;
	if (ssh === 0 && (allow.list.length > 0 || rate > 0)) return null;
	return {
		rules,
		hostDefault: p.hostDefault === "drop" ? "drop" : "accept",
		containerDefault: p.containerDefault === "drop" ? "drop" : "accept",
		sshPort: ssh,
		sshAllow: allow.list,
		sshRate: rate,
	};
}

/** The destination, key and repository folder of a share backup request. */
function repoTarget(params: Record<string, unknown>): { destination: DestinationConfig; key: string; repo: string } {
	const repo = typeof params.repo === "string" ? params.repo : "";
	if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(repo) || repo.split("/").some((part) => part === "." || part === ".."))
		throw new Error("Bad repository folder.");
	if (typeof params.destination !== "object" || params.destination === null) throw new Error("Missing destination.");
	return { destination: params.destination as DestinationConfig, key: String(params.key ?? ""), repo };
}

function streamId(value: unknown): string {
	if (typeof value !== "string" || !STREAM_ID.test(value)) throw new Error("Bad stream id.");
	return value;
}

function stackFiles(params: Record<string, unknown>) {
	return {
		name: String(params.name ?? ""),
		directory: typeof params.directory === "string" ? params.directory : null,
		file: String(params.file ?? "compose.yaml"),
		compose: String(params.compose ?? ""),
		env: String(params.env ?? ""),
	};
}

export interface MetricsSource {
	buffer: SampleBuffer;
	lastDisk(): DiskUsage | null;
}

export interface Logger {
	info(message: string): void;
	warn(message: string): void;
	error(message: string): void;
}

export function backoff(attempt: number): number {
	const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
	return Math.round(base / 2 + Math.random() * (base / 2));
}

export function agentSocketUrl(controller: string, hostId: number): string {
	const url = new URL(`/api/agent/ws?host=${hostId}`, controller);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	return url.toString();
}

/** One session with the controller. Ends when the socket closes, the caller reconnects. */
export class AgentSession {
	private ws: WebSocket | null = null;
	private readonly logs = new Map<string, AbortController>();
	private readonly consoles = new Map<string, OpenConsole>();
	private events: AbortController | null = null;
	private timers: ReturnType<typeof setInterval>[] = [];
	private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
	private lastPong = Date.now();
	private ready = false;

	/** Opens a shell in a container. Replaceable for tests. */
	openConsole: typeof openExecConsole = openExecConsole;
	/** Replaces this binary. Replaceable for tests. */
	selfUpdate: (input: SelfUpdateInput) => Promise<{ version: string }> = (input) => selfUpdate(input);
	consoleIdleMs = CONSOLE_IDLE_MS;
	/** Where open SSH sessions come from, so the page can warn before rules cut off new ones from there. */
	sshSessions: (port: number) => Promise<string[]> = (port) => readSshSessions(port);
	private readonly repoJobs = new Set<string>();

	constructor(
		private readonly state: AgentState,
		private readonly runtime: RuntimeClient,
		private readonly log: Logger,
		private readonly metrics: MetricsSource | null = null,
		private readonly stacks: StackService | null = null,
		private readonly firewall: Firewall | null = null,
		private readonly listeners: () => Promise<Listener[]> = () => readListeners(),
		private readonly lastStorage: () => StorageReport | null = () => null,
		private readonly system: SystemPackages | null = null,
		private readonly raid: RaidManager | null = null,
		private readonly refreshStorage: () => void = () => {},
		private readonly shares: ShareManager | null = null,
		private readonly spindown: Spindown | null = null,
		private readonly ups: UpsMonitor | null = null,
		private readonly files: FileBrowser | null = null,
	) {}

	/**
	 * Runs one job on a share's backup folder at a time. The controller has its own lock, but it lets go when the agent
	 * drops off while the job goes on here; a deletion started then must not remove pieces a running backup still adds.
	 */
	private repoJob(repo: string, stream: string, task: (push: (text: string) => void, progress: (progress: JobProgress) => void) => Promise<unknown>): void {
		if (this.repoJobs.has(repo)) throw new Error("A backup, restore or check of this share is still running on the host. Try again when it ends.");
		this.repoJobs.add(repo);
		this.pipe(stream, task, () => this.repoJobs.delete(repo));
	}

	/** The folder of a share this host serves, while its filesystem is mounted. Backups never read other folders. */
	private async sharedFolder(path: unknown): Promise<string> {
		const share = typeof path === "string" ? await this.requireShares().servedFolder(path) : null;
		if (!share) throw new Error("This folder is not shared here, or its filesystem is not mounted.");
		return share.path;
	}

	private requireFiles(): FileBrowser {
		if (!this.files) throw new Error("This agent does not browse files.");
		return this.files;
	}

	offerUps(ups: PowerState | null): void {
		if (this.ready) this.send({ type: "ups", ups });
	}

	private requireShares(): ShareManager {
		if (!this.shares) throw new Error("This agent does not manage shares.");
		return this.shares;
	}

	/** Tells the controller when the firewall changed on its own, such as a revert. */
	firewallEvent(event: "reverted" | "restored" | "error", detail: string): void {
		this.send({ type: "firewall", event, detail });
	}

	private requireFirewall(): Firewall {
		if (!this.firewall) throw new Error("This agent does not manage a firewall.");
		return this.firewall;
	}

	/** Sends a sample at once when connected. Returns false so the caller keeps it for later. */
	offerSample(sample: MetricsSample): boolean {
		if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) return false;
		this.send({ type: "metrics", samples: [sample] });
		return true;
	}

	offerDisk(disk: DiskUsage): void {
		if (this.ready) this.send({ type: "disk", disk });
	}

	offerStorage(storage: StorageReport): void {
		if (this.ready) this.send({ type: "storage", storage });
	}

	offerSystem(system: SystemReport): void {
		if (this.ready) this.send({ type: "system", system });
	}

	private requireSystem(): SystemPackages {
		if (!this.system) throw new Error("This agent does not manage system packages.");
		return this.system;
	}

	run(): Promise<void> {
		return new Promise((resolve) => {
			const ws = new WebSocket(agentSocketUrl(this.state.controller, this.state.hostId), {
				headers: { Authorization: `Bearer ${this.state.hostId}.${this.state.secret}`, "User-Agent": `rabbithop-agent/${VERSION}` },
			} as unknown as string[]);
			this.ws = ws;
			ws.addEventListener("open", () => void this.opened());
			ws.addEventListener("message", (event) => void this.received(String(event.data)));
			ws.addEventListener("error", () => {});
			ws.addEventListener("close", (event) => {
				this.cleanup();
				if (event.code === 4001) this.log.error("The controller refused this agent. Enroll it again with a new join token.");
				resolve();
			});
		});
	}

	private send(message: AgentMessage): void {
		if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
	}

	private async opened(): Promise<void> {
		this.log.info(`Connected to ${this.state.controller}`);
		this.lastPong = Date.now();
		try {
			this.send({ type: "hello", protocol: PROTOCOL_VERSION, facts: await this.runtime.facts(VERSION) });
			await this.sendSnapshot();
			if (this.metrics) {
				const replay = this.metrics.buffer.drain();
				for (let i = 0; i < replay.length; i += REPLAY_BATCH) this.send({ type: "metrics", samples: replay.slice(i, i + REPLAY_BATCH) });
				if (replay.length > 0) this.log.info(`Sent ${replay.length} samples collected while disconnected`);
				const disk = this.metrics.lastDisk();
				if (disk) this.send({ type: "disk", disk });
			}
			const storage = this.lastStorage();
			if (storage) this.send({ type: "storage", storage });
			if (this.system?.last) this.send({ type: "system", system: this.system.last });
			if (this.ups) this.send({ type: "ups", ups: this.ups.last });
			this.ready = true;
		} catch (err) {
			this.log.error(`Could not read the container runtime: ${(err as Error).message}`);
			this.ws?.close(1011, "runtime unavailable");
			return;
		}
		this.timers.push(
			setInterval(() => {
				if (Date.now() - this.lastPong > DEAD_AFTER_MS) {
					this.log.warn("No answer from the controller, reconnecting");
					this.ws?.close(4000, "heartbeat timeout");
					return;
				}
				this.send({ type: "ping" });
			}, HEARTBEAT_MS),
			setInterval(() => void this.sendSnapshot(), RESNAPSHOT_MS),
		);
		void this.followEvents();
	}

	private async followEvents(): Promise<void> {
		while (this.ws?.readyState === WebSocket.OPEN) {
			this.events = new AbortController();
			try {
				await this.runtime.events(this.events.signal, (event) => {
					this.send({ type: "event", event });
					this.scheduleSnapshot();
				});
			} catch (err) {
				if (this.events.signal.aborted) return;
				this.log.warn(`Event stream ended: ${(err as Error).message}`);
			}
			if (this.events.signal.aborted) return;
			await Bun.sleep(2000);
		}
	}

	private scheduleSnapshot(): void {
		if (this.snapshotTimer) return;
		this.snapshotTimer = setTimeout(() => {
			this.snapshotTimer = null;
			void this.sendSnapshot();
		}, SNAPSHOT_DEBOUNCE_MS);
	}

	private async sendSnapshot(): Promise<void> {
		try {
			this.send({ type: "snapshot", snapshot: await this.runtime.snapshot() });
		} catch (err) {
			this.log.warn(`Snapshot failed: ${(err as Error).message}`);
		}
	}

	private async received(raw: string): Promise<void> {
		const message = parseControllerMessage(raw);
		if (message === null) return;
		if (message.type === "pong") {
			this.lastPong = Date.now();
			return;
		}
		if (message.type === "stream.input") {
			const open = this.consoles.get(message.stream);
			if (!open?.handle) return;
			open.handle.write(message.data);
			this.touchConsole(message.stream);
			return;
		}
		if (message.type === "stream.resize") {
			void this.consoles.get(message.stream)?.handle?.resize(message.cols, message.rows);
			return;
		}
		if (message.type !== "req") return;
		try {
			const result = await this.handle(message.method, message.params);
			this.send({ type: "res", id: message.id, ok: true, result });
		} catch (err) {
			this.send({ type: "res", id: message.id, ok: false, error: (err as Error).message });
		}
	}

	async handle(method: string, raw: unknown): Promise<unknown> {
		const params = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
		const ref = (value: unknown): string => {
			if (typeof value !== "string" || !isContainerRef(value)) throw new Error("Unknown container.");
			return value;
		};
		switch (method) {
			case "container.action": {
				const action = params.action as ContainerAction;
				if (!CONTAINER_ACTIONS.includes(action)) throw new Error("Unknown action.");
				await this.runtime.action(ref(params.id), action, params.removeVolumes === true);
				this.scheduleSnapshot();
				return { ok: true } satisfies Methods["container.action"]["result"];
			}
			case "container.inspect":
				return await this.runtime.inspect(ref(params.id));
			case "image.remove":
				if (typeof params.id !== "string" || !isImageId(params.id)) throw new Error("Choose an image by its full ID.");
				await this.runtime.removeImage(params.id);
				this.scheduleSnapshot();
				return { ok: true } satisfies Methods["image.remove"]["result"];
			case "logs.open":
				return this.openLogs(String(params.stream ?? ""), ref(params.id), Number(params.tail ?? 200));
			case "logs.window":
				if (!logWindow(params.since, params.until, params.limit)) throw new Error("The log window is not valid.");
				return this.openLogWindow(String(params.stream ?? ""), ref(params.id), params.since as number, params.until as number, params.limit as number);
			case "logs.close":
				this.logs.get(String(params.stream ?? ""))?.abort();
				return { ok: true };
			case "console.open": {
				const size = consoleSize(params.cols, params.rows);
				if (!size) throw new Error("Bad terminal size.");
				await this.startConsole(streamId(params.stream), ref(params.id), size);
				return { ok: true };
			}
			case "console.close":
				this.closeConsole(String(params.stream ?? ""), null);
				return { ok: true };
			case "agent.update": {
				if (runningJobs > 0 || (await this.system?.upgrading()))
					throw new Error("A deploy, backup, restore or system upgrade runs on this host. Update the agent when it is done.");
				const sha256 = typeof params.sha256 === "object" && params.sha256 !== null ? (params.sha256 as Record<string, string>) : {};
				const result = await this.selfUpdate({ controller: this.state.controller, version: String(params.version ?? ""), sha256 });
				this.log.info(`Updated to ${result.version}, restarting`);
				return result;
			}
			case "snapshot.refresh":
				await this.sendSnapshot();
				return { ok: true };
			case "stack.validate":
				return this.requireStacks().validate(stackFiles(params));
			case "stack.read":
				return this.requireStacks().read(String(params.project ?? ""));
			case "stack.remove":
				return this.requireStacks().remove(typeof params.directory === "string" ? params.directory : null, String(params.name ?? ""));
			case "backup.items":
			case "backup.inventory": {
				return listItems(
					this.backupRuntime(),
					String(params.project ?? ""),
					typeof params.directory === "string" ? params.directory : null,
					String(params.file ?? "compose.yaml"),
				);
			}
			case "backup.volume.check": {
				const names = params.names;
				if (!Array.isArray(names) || names.length > 500 || names.some((name) => typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(name)))
					throw new Error("Bad volume names.");
				const existing: string[] = [];
				for (const name of names as string[]) {
					try {
						await this.runtime.volumeMountpoint(name);
						existing.push(name);
					} catch (err) {
						if (!(err instanceof RuntimeError) || err.status !== 404) throw err;
					}
				}
				return { existing } satisfies Methods["backup.volume.check"]["result"];
			}
			case "backup.paths": {
				const paths = params.paths;
				if (!Array.isArray(paths) || paths.length > 500 || paths.some((path) => typeof path !== "string" || path.length > 4096)) throw new Error("Bad paths.");
				return { paths: await checkRestorePaths(paths as string[]) } satisfies Methods["backup.paths"]["result"];
			}
			case "net.ping":
				return { ok: true } satisfies Methods["net.ping"]["result"];
			case "net.internet":
				return { checks: await internetChecks() } satisfies Methods["net.internet"]["result"];
			case "net.controller":
				return { check: await controllerCheck(this.state.controller) } satisfies Methods["net.controller"]["result"];
			case "net.listen":
				return openListener(String(params.id ?? ""), String(params.token ?? "")) satisfies Methods["net.listen"]["result"];
			case "net.unlisten":
				closeListener(String(params.id ?? ""));
				return { ok: true } satisfies Methods["net.unlisten"]["result"];
			case "net.probe":
				return (await probe(
					String(params.id ?? ""),
					(Array.isArray(params.urls) ? params.urls : []).map(String),
					String(params.token ?? ""),
				)) satisfies Methods["net.probe"]["result"];
			case "sync.check":
				return { ok: true } satisfies Methods["sync.check"]["result"];
			case "sync.open":
				return (await openReceiver(this.backupRuntime(), {
					session: String(params.session ?? ""),
					key: String(params.key ?? ""),
					token: String(params.token ?? ""),
					directory: String(params.directory ?? ""),
					items: (Array.isArray(params.items) ? params.items : []) as SyncTargetItem[],
				})) satisfies Methods["sync.open"]["result"];
			case "sync.send": {
				const stream = streamId(params.stream);
				const runtime = this.backupRuntime();
				const session = String(params.session ?? "");
				const token = String(params.token ?? "");
				const urls = (Array.isArray(params.urls) ? params.urls : [])
					.map(String)
					.filter((url) => /^http:\/\/[0-9.]{7,15}:\d{1,5}$/.test(url))
					.slice(0, 32);
				const input = {
					session,
					key: String(params.key ?? ""),
					phase: (params.phase === 2 ? 2 : 1) as 1 | 2,
					items: (Array.isArray(params.items) ? params.items : []) as SyncSourceItem[],
				};
				const link = { controller: this.state.controller, hostId: this.state.hostId, secret: this.state.secret };
				this.pipe(stream, async (push, progress) => sendItems(runtime, await chooseTransport(urls, session, token, link), input, push, progress));
				return { ok: true };
			}
			case "sync.pull": {
				const session = String(params.session ?? "");
				const seq = Number(params.seq);
				if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("Bad part.");
				const link = { controller: this.state.controller, hostId: this.state.hostId, secret: this.state.secret };
				const result = await receive(this.backupRuntime(), session, relayStream(link, session, seq));
				this.scheduleSnapshot();
				return result satisfies Methods["sync.pull"]["result"];
			}
			case "sync.close":
				closeReceiver(String(params.session ?? ""));
				this.scheduleSnapshot();
				return { ok: true };
			case "sync.forget":
				forgetSent(String(params.session ?? ""));
				return { ok: true };
			case "backup.run": {
				const stream = streamId(params.stream);
				const runtime = this.backupRuntime();
				const input = {
					destination: params.destination as DestinationConfig,
					key: String(params.key ?? ""),
					set: String(params.set ?? ""),
					project: String(params.project ?? ""),
					directory: typeof params.directory === "string" ? params.directory : null,
					file: typeof params.file === "string" ? params.file : "compose.yaml",
					items: (Array.isArray(params.items) ? params.items : []) as BackupItem[],
					mode: (params.mode === "live" ? "live" : "stop") as BackupMode,
					host: hostname(),
				};
				this.pipe(stream, (push, progress) => runBackup(runtime, input, push, undefined, progress));
				return { ok: true };
			}
			case "backup.restore": {
				const stream = streamId(params.stream);
				const runtime = this.backupRuntime();
				const input = {
					destination: params.destination as DestinationConfig,
					key: String(params.key ?? ""),
					set: String(params.set ?? ""),
					project: String(params.project ?? ""),
					directory: typeof params.directory === "string" ? params.directory : null,
					items: (Array.isArray(params.items) ? params.items : []).map(String),
					mappings:
						typeof params.mappings === "object" && params.mappings !== null && !Array.isArray(params.mappings)
							? (params.mappings as Record<string, string>)
							: {},
				};
				this.pipe(stream, async (push, progress) => {
					await restoreBackup(runtime, input, push, undefined, progress);
					this.scheduleSnapshot();
				});
				return { ok: true };
			}
			case "backup.verify": {
				const stream = streamId(params.stream);
				const input = { destination: params.destination as DestinationConfig, key: String(params.key ?? ""), set: String(params.set ?? "") };
				this.pipe(stream, (push, progress) => verifyBackup(input, push, undefined, progress));
				return { ok: true };
			}
			case "backup.delete":
				await deleteBackup({ destination: params.destination as DestinationConfig, set: String(params.set ?? "") });
				return { ok: true };
			case "backup.test":
				return { ok: true, note: await testDestination(params.destination as DestinationConfig) };
			case "sharebackup.run": {
				const stream = streamId(params.stream);
				const target = repoTarget(params);
				const root = await this.sharedFolder(params.share);
				const input = { ...target, root, share: String(params.share), host: hostname(), excludeRecycle: params.excludeRecycle !== false };
				this.repoJob(target.repo, stream, (push, progress) => backupFolder(input, push, undefined, undefined, progress));
				return { ok: true };
			}
			case "sharebackup.restore": {
				const stream = streamId(params.stream);
				const target = repoTarget(params);
				// A folder name is made inside the share, an absolute path anywhere on the host. Only the first needs the share:
				// the second is how files come back when the share's disk is gone.
				const raw = String(params.target ?? "");
				if (!raw.startsWith("/") && (!safeRelative(raw) || raw.includes("/"))) throw new Error("Name the restore folder without slashes.");
				const root = raw.startsWith("/") ? await this.sharedFolder(params.share).catch(() => null) : await this.sharedFolder(params.share);
				const folder = raw.startsWith("/") ? raw : join(root!, raw);
				// A folder made inside the share belongs to the share's owner, like everything else in it.
				const inside = root !== null && (folder === root || folder.startsWith(`${root}/`));
				const input = {
					...target,
					snapshot: String(params.snapshot ?? ""),
					path: String(params.path ?? ""),
					target: folder,
					owner: inside ? await ownerOf(root) : undefined,
				};
				this.repoJob(target.repo, stream, (push) => restoreFolder(input, push));
				return { ok: true };
			}
			case "sharebackup.verify": {
				const stream = streamId(params.stream);
				const input = { ...repoTarget(params), snapshot: String(params.snapshot ?? ""), full: params.full === true };
				this.repoJob(input.repo, stream, (push) => verifySnapshot(input, push));
				return { ok: true };
			}
			case "sharebackup.prune": {
				const stream = streamId(params.stream);
				const remove = Array.isArray(params.remove) ? params.remove.map(String).slice(0, 10_000) : [];
				const input = { ...repoTarget(params), remove };
				this.repoJob(input.repo, stream, (push) => pruneRepo(input, push));
				return { ok: true };
			}
			case "sharebackup.browse":
				return browseSnapshot({ ...repoTarget(params), snapshot: String(params.snapshot ?? ""), path: String(params.path ?? "") });
			case "firewall.inspect": {
				const firewall = this.requireFirewall();
				const port = Number(params.sshPort ?? 22);
				const [backend, listeners, hits, sshSessions] = await Promise.all([
					firewall.backend(),
					this.listeners(),
					firewall.hits(),
					Number.isInteger(port) && port > 0 && port <= 65535 ? this.sshSessions(port) : Promise.resolve([]),
				]);
				return { backend, state: firewall.status(), listeners, hits, sshSessions };
			}
			case "firewall.apply": {
				const check = checkPolicyShape(params.policy);
				if (!check) throw new Error("The firewall policy could not be read.");
				return this.requireFirewall().apply(check, Number(params.confirmSeconds ?? 90));
			}
			case "firewall.confirm":
				return { confirmed: await this.requireFirewall().confirm(String(params.token ?? "")) };
			case "firewall.revert":
				return { reverted: await this.requireFirewall().revert(String(params.token ?? "")) };
			case "firewall.disable":
				await this.requireFirewall().disable();
				return { ok: true };
			case "system.check": {
				const report = await this.requireSystem().check(params.refresh === true);
				this.send({ type: "system", system: report });
				return report;
			}
			case "system.upgrade": {
				const stream = streamId(params.stream);
				const system = this.requireSystem();
				if (await system.upgrading()) throw new Error("An upgrade already runs on this host.");
				this.pipe(
					stream,
					(push) => system.upgrade(push),
					() => {
						if (system.last) this.send({ type: "system", system: system.last });
					},
				);
				return { ok: true };
			}
			case "system.reboot":
				await this.requireSystem().reboot();
				return { ok: true };
			case "disks.create": {
				const stream = streamId(params.stream);
				const raid = this.requireRaid();
				if (raid.running) throw new Error("Another disk operation runs on this host.");
				const request = createParams(params);
				this.pipe(
					stream,
					(push) => raid.create(request, push),
					() => this.refreshStorage(),
				);
				return { ok: true };
			}
			case "disks.member": {
				const stream = streamId(params.stream);
				const raid = this.requireRaid();
				if (raid.running) throw new Error("Another disk operation runs on this host.");
				const request = memberParams(params);
				this.pipe(
					stream,
					(push) => raid.member(request, push),
					() => this.refreshStorage(),
				);
				return { ok: true };
			}
			case "disks.import": {
				const stream = streamId(params.stream);
				const raid = this.requireRaid();
				if (raid.running) throw new Error("Another disk operation runs on this host.");
				const request = importParams(params);
				this.pipe(
					stream,
					(push) => raid.import(request, push),
					() => this.refreshStorage(),
				);
				return { ok: true };
			}
			case "shares.inspect": {
				const list = Array.isArray(params.shares) ? params.shares : [];
				return this.requireShares().inspect(
					list.slice(0, 200).map((s: any) => ({ name: String(s?.name ?? ""), path: String(s?.path ?? ""), mount: String(s?.mount ?? "/") })),
				);
			}
			case "files.list":
				return await this.requireFiles().list(String(params.share), String(params.path ?? ""));
			case "files.read":
				return await this.requireFiles().read(String(params.share), String(params.path), Number(params.offset), Number(params.length));
			case "files.write":
				return await this.requireFiles().write(
					String(params.share),
					String(params.path),
					String(params.upload),
					Number(params.offset),
					String(params.data ?? ""),
					params.done === true,
				);
			case "files.abort":
				await this.requireFiles().abort(String(params.upload));
				return { ok: true };
			case "files.mkdir":
				await this.requireFiles().mkdir(String(params.share), String(params.path));
				return { ok: true };
			case "files.rename":
				await this.requireFiles().rename(String(params.share), String(params.path), String(params.name));
				return { ok: true };
			case "files.delete":
				return await this.requireFiles().delete(String(params.share), String(params.path));
			case "ups.configure": {
				if (!this.ups) throw new Error("This agent does not watch a UPS.");
				const config = params.config === null ? null : powerConfigOf(params.config);
				if (params.config !== null && config === null) throw new Error("That UPS setting is not valid.");
				await this.ups.configure(config);
				return { ok: true };
			}
			case "disks.spindown": {
				if (!this.spindown) throw new Error("This agent does not spin drives down.");
				await this.spindown.set(Number(params.minutes));
				const report = this.lastStorage();
				if (report) await this.spindown.apply(report.ata ?? [], this.log.warn);
				return { ok: true };
			}
			case "smart.test": {
				const device = String(params.device ?? "");
				const kind = params.kind === "long" ? "long" : "short";
				if (!/^\/dev\/(sd[a-z]+|nvme\d+)$/.test(device)) throw new Error("Not a drive this agent tests.");
				const result = await execCommand(["smartctl", "-t", kind, device], { timeoutMs: 60_000 });
				// smartctl sets bit 2 of its exit code when a command failed; the rest are health notes.
				if (result.code & 0b111) throw new Error(`smartctl could not start the test: ${result.output.trim().split("\n").slice(-2).join(" ")}`);
				this.refreshStorage();
				return { ok: true };
			}
			case "shares.owner":
				return this.requireShares().giveToOwner(
					{ path: String(params.path ?? ""), mount: String(params.mount ?? "/"), owner: String(params.owner ?? "") },
					(line) => this.log.info(line),
				);
			case "shares.apply":
				return this.requireShares().apply(sharesConfig(params));
			case "disks.check": {
				const action = params.action === "idle" ? "idle" : "check";
				await this.requireRaid().check(String(params.device ?? ""), action);
				this.refreshStorage();
				return { ok: true };
			}
			case "disks.delete": {
				const stream = streamId(params.stream);
				const raid = this.requireRaid();
				if (raid.running) throw new Error("Another disk operation runs on this host.");
				const request = { device: String(params.device ?? ""), members: Array.isArray(params.members) ? params.members.map(String).slice(0, 64) : [] };
				this.pipe(
					stream,
					(push) => raid.delete(request, push),
					() => this.refreshStorage(),
				);
				return { ok: true };
			}
			case "stack.run":
				return this.runStack(String(params.stream ?? ""), {
					...stackFiles(params),
					action: String(params.action ?? "") as StackAction,
					healthTimeout: typeof params.healthTimeout === "number" ? params.healthTimeout : undefined,
					service: typeof params.service === "string" ? params.service : undefined,
					runTimeout: typeof params.runTimeout === "number" ? params.runTimeout : undefined,
					skipServices: Array.isArray(params.skipServices) ? params.skipServices.map(String).slice(0, 100) : undefined,
				});
			default:
				throw new Error(`Unknown method ${method}.`);
		}
	}

	private backupRuntime(): BackupRuntime {
		const runtime = this.runtime;
		const stacks = this.stacks;
		return {
			socket: runtime.socket,
			projectMounts: (project) => runtime.projectMounts(project),
			volumeMountpoint: (name, create) => runtime.volumeMountpoint(name, create),
			action: (id, action) => runtime.action(id, action),
			cli: async () => {
				if (!stacks) return runtime.runtime === "podman" ? "podman" : "docker";
				const tool = await stacks.compose();
				return tool.command[0] === "podman" ? "podman" : "docker";
			},
		};
	}

	private requireRaid(): RaidManager {
		if (!this.raid) throw new Error("This agent does not manage disks.");
		return this.raid;
	}

	private requireStacks(): StackService {
		if (!this.stacks) throw new Error("This agent does not manage stacks.");
		return this.stacks;
	}

	/** Sends a task's output in batches, then a stream.end with its error if it failed. */
	private pipe(
		stream: string,
		task: (push: (text: string) => void, progress: (progress: JobProgress) => void) => Promise<unknown>,
		onDone?: () => void,
		job = true,
	): void {
		if (job) runningJobs++;
		let pending = "";
		let lastProgress = 0;
		let heldProgress: JobProgress | null = null;
		let progressTimer: ReturnType<typeof setTimeout> | null = null;
		const sendProgress = () => {
			progressTimer = null;
			if (!heldProgress) return;
			lastProgress = Date.now();
			this.send({ type: "stream.progress", stream, progress: heldProgress });
			heldProgress = null;
		};
		// At most one report a second; the latest one wins. One after a quiet second goes at once, so a job that ends
		// sooner than a timer still reports where it started.
		const progress = (value: JobProgress) => {
			heldProgress = value;
			if (progressTimer) return;
			const wait = PROGRESS_MS - (Date.now() - lastProgress);
			if (wait <= 0) sendProgress();
			else progressTimer = setTimeout(sendProgress, wait);
		};
		const flush = () => {
			if (pending.length === 0) return;
			this.send({ type: "stream", stream, data: pending });
			pending = "";
		};
		const timer = setInterval(flush, LOG_FLUSH_MS);
		task((text) => {
			pending += text;
			if (pending.length > 64_000) flush();
		}, progress)
			.then(
				(result) => (result === undefined ? {} : { result }),
				(err: Error) => ({ error: err.message }),
			)
			.then((end) => {
				if (job) runningJobs--;
				clearInterval(timer);
				if (progressTimer) clearTimeout(progressTimer);
				flush();
				onDone?.();
				this.send({ type: "stream.end", stream, ...end });
			});
	}

	private openLogs(stream: string, id: string, tail: number): { ok: true } {
		if (!STREAM_ID.test(stream)) throw new Error("Bad stream id.");
		if (this.logs.size >= MAX_LOG_STREAMS) throw new Error("Too many open log streams on this host.");
		const controller = new AbortController();
		this.logs.set(stream, controller);
		const lines = Math.max(0, Math.min(5000, Math.floor(tail) || 0));
		this.pipe(
			stream,
			(push) => this.runtime.followLogs(id, lines, controller.signal, push),
			() => this.logs.delete(stream),
			false,
		);
		return { ok: true };
	}

	private openLogWindow(stream: string, id: string, since: number, until: number, limit: number): { ok: true } {
		if (!STREAM_ID.test(stream)) throw new Error("Bad stream id.");
		if (this.logs.size >= MAX_LOG_STREAMS) throw new Error("Too many open log streams on this host.");
		const controller = new AbortController();
		this.logs.set(stream, controller);
		this.pipe(
			stream,
			(push) => this.runtime.windowLogs(id, since, until, limit, controller.signal, push),
			() => this.logs.delete(stream),
			false,
		);
		return { ok: true };
	}

	private async startConsole(stream: string, container: string, size: { cols: number; rows: number }): Promise<void> {
		if (this.consoles.has(stream)) throw new Error("This console is already open.");
		if (this.consoles.size >= MAX_CONSOLES) throw new Error(`At most ${MAX_CONSOLES} consoles can be open on one host.`);
		const open: OpenConsole = { handle: null, idle: null, closed: false };
		this.consoles.set(stream, open);
		let pending = "";
		let timer: ReturnType<typeof setTimeout> | null = null;
		const flush = () => {
			timer = null;
			if (pending.length === 0) return;
			this.send({ type: "stream", stream, data: pending });
			pending = "";
		};
		try {
			open.handle = await this.openConsole(
				this.runtime,
				container,
				size,
				(text) => {
					pending += text;
					if (pending.length > 32_000) {
						if (timer) clearTimeout(timer);
						flush();
					} else if (!timer) timer = setTimeout(flush, CONSOLE_FLUSH_MS);
				},
				(error) => {
					if (timer) clearTimeout(timer);
					flush();
					this.endConsole(stream, error);
				},
			);
		} catch (err) {
			this.consoles.delete(stream);
			throw err;
		}
		if (open.closed) open.handle.close();
		else this.touchConsole(stream);
	}

	private touchConsole(stream: string): void {
		const open = this.consoles.get(stream);
		if (!open) return;
		if (open.idle) clearTimeout(open.idle);
		open.idle = setTimeout(() => this.closeConsole(stream, "The console was closed after 30 minutes without input."), this.consoleIdleMs);
	}

	/** Ends the shell. The end message follows when its connection is closed. */
	private closeConsole(stream: string, reason: string | null): void {
		const open = this.consoles.get(stream);
		if (!open || open.closed) return;
		open.closed = true;
		if (open.idle) clearTimeout(open.idle);
		if (reason) this.send({ type: "stream", stream, data: `\r\n[${reason}]\r\n` });
		open.handle?.close();
	}

	private endConsole(stream: string, error: string | null): void {
		const open = this.consoles.get(stream);
		if (!open) return;
		if (open.idle) clearTimeout(open.idle);
		this.consoles.delete(stream);
		this.send({ type: "stream.end", stream, ...(error ? { error } : {}) });
	}

	/** Starts a compose run. It keeps going if the connection drops, only its output is lost then. */
	private async runStack(stream: string, params: RunParams): Promise<{ directory: string }> {
		if (!STREAM_ID.test(stream)) throw new Error("Bad stream id.");
		const stacks = this.requireStacks();
		const prepared = await stacks.prepare(params);
		this.pipe(stream, async (push) => {
			await stacks.run(params, prepared, push);
			this.scheduleSnapshot();
		});
		return { directory: prepared.dir };
	}

	private cleanup(): void {
		this.ready = false;
		for (const timer of this.timers) clearInterval(timer);
		this.timers = [];
		if (this.snapshotTimer) clearTimeout(this.snapshotTimer);
		this.snapshotTimer = null;
		this.events?.abort();
		for (const controller of this.logs.values()) controller.abort();
		this.logs.clear();
		for (const [stream, open] of this.consoles) {
			if (open.idle) clearTimeout(open.idle);
			open.closed = true;
			open.handle?.close();
			this.consoles.delete(stream);
		}
		this.ws = null;
	}

	close(): void {
		this.ws?.close(1000, "agent stopping");
	}
}
