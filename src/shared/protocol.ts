import type { FileList } from "./files.ts";
import type { PowerConfig, PowerState } from "./ups.ts";
import { isJobProgress, type JobProgress } from "./progress.ts";

export const PROTOCOL_VERSION = 1;

export type Runtime = "docker" | "podman";

export interface HostFacts {
	hostname: string;
	os: string;
	kernel: string;
	arch: string;
	cpus: number;
	memoryBytes: number;
	runtime: Runtime;
	runtimeVersion: string;
	apiVersion: string;
	rootless: boolean;
	agentVersion: string;
}

export interface PortBinding {
	privatePort: number;
	publicPort: number | null;
	ip: string | null;
	type: string;
}

export interface MountSummary {
	type: string;
	name: string | null;
	source: string;
	destination: string;
	rw: boolean;
}

export interface ContainerSummary {
	id: string;
	name: string;
	image: string;
	imageId: string;
	state: string;
	status: string;
	created: number;
	project: string | null;
	service: string | null;
	ports: PortBinding[];
	mounts: MountSummary[];
	labels: Record<string, string>;
	networks: string[];
}

export interface ImageSummary {
	id: string;
	tags: string[];
	digests: string[];
	size: number;
	created: number;
}

export interface VolumeSummary {
	name: string;
	driver: string;
	mountpoint: string;
	project: string | null;
}

export interface NetworkSummary {
	id: string;
	name: string;
	driver: string;
	scope: string;
}

export interface Snapshot {
	containers: ContainerSummary[];
	images: ImageSummary[];
	volumes: VolumeSummary[];
	networks: NetworkSummary[];
	takenAt: number;
}

export interface ContainerDetail {
	id: string;
	name: string;
	image: string;
	state: string;
	startedAt: string | null;
	finishedAt: string | null;
	exitCode: number | null;
	health: string | null;
	restartCount: number;
	restartPolicy: string;
	command: string;
	envNames: string[];
	ports: PortBinding[];
	mounts: MountSummary[];
	labels: Record<string, string>;
	networks: string[];
}

export interface RuntimeEvent {
	type: string;
	action: string;
	id: string;
	name: string | null;
	time: number;
}

export type ContainerAction = "start" | "stop" | "restart" | "remove";
export const CONTAINER_ACTIONS: readonly ContainerAction[] = ["start", "stop", "restart", "remove"];

export interface StackFilesParams {
	name: string;
	directory: string | null;
	file: string;
	compose: string;
	env: string;
}

export interface FirewallBackend {
	/** The nft tool is installed. */
	nft: boolean;
	version: string | null;
	/** The agent may change the firewall (it runs as root). */
	permitted: boolean;
	/** Tables of other programs, such as "ip filter" or "inet firewalld". */
	tables: string[];
}

export interface FirewallState {
	managed: boolean;
	pendingUntil: number | null;
	pendingToken: string | null;
	appliedAt: number | null;
	lastError: string | null;
	policy: import("./firewall.ts").FirewallPolicy | null;
}

export interface Listener {
	protocol: "tcp" | "udp";
	address: string;
	port: number;
	pid: number | null;
	process: string | null;
}

export type DestinationConfig =
	| { kind: "local"; path: string }
	| { kind: "s3"; endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; prefix?: string }
	| { kind: "smb"; share: string; username: string; password: string; domain?: string; version?: string; path?: string }
	| { kind: "nfs"; export: string; options?: string; path?: string };

export type BackupItemKind = "volume" | "bind" | "file" | "files" | "dump" | "sqlite";
export type DumpEngine = "postgres" | "mysql" | "mongo";

/** Something a backup can hold. Ids are stable, so a plan can remember which items it includes. */
export interface BackupItem {
	id: string;
	kind: BackupItemKind;
	label: string;
	/** Folder on the host for volumes, bind mounts and the stack files. */
	path?: string;
	/** Path inside the stack folder, for restores to a different stack folder. */
	relativePath?: string;
	/** Host resources required at restore time but deliberately not archived. */
	requirements?: string[];
	/** Explains why this item does not make a complete snapshot. */
	warning?: string;
	/** Container to run the dump in. */
	container?: string;
	engine?: DumpEngine;
}

export type BackupMode = "stop" | "live";

/** Something a direct transfer sends: a folder or file by its path, or a named volume. */
export interface SyncSourceItem {
	id: string;
	kind: "bind" | "file" | "volume";
	label: string;
	path?: string;
	volume?: string;
}

/** Where a direct transfer writes an item on the new host. */
export interface SyncTargetItem {
	id: string;
	kind: "bind" | "file" | "volume";
	path?: string;
	volume?: string;
}

/** What is at a path a transfer would restore to: nothing, an empty folder, something else, a mount point, or a path that is not allowed. */
export type PathState = "missing" | "empty" | "used" | "mount" | "unsafe";

export interface BackupResultItem {
	id: string;
	kind: BackupItemKind;
	label: string;
	path?: string;
	relativePath?: string;
	requirements?: string[];
	file: string;
	bytes: number;
	sha256: string;
	warning?: string;
}

export interface BackupResult {
	items: BackupResultItem[];
	bytes: number;
}

export interface BackupTarget {
	destination: DestinationConfig;
	key: string;
	/** Folder of this backup inside the destination. */
	set: string;
}

/** Where the incremental backups of one share live: a folder of a destination holding its pieces and snapshots. */
export interface ShareRepoTarget {
	destination: DestinationConfig;
	key: string;
	repo: string;
}

export interface ShareBackupResult {
	/** File name of the new snapshot in the repository. */
	snapshot: string;
	files: number;
	dirs: number;
	links: number;
	/** Size of every file in the snapshot. */
	bytes: number;
	/** Data that was not stored before. */
	newBytes: number;
	/** What the new data took up, compressed and encrypted. */
	stored: number;
	newChunks: number;
	/** Files that changed while they were read. */
	changed: number;
	/** Entries left out, such as sockets or another filesystem mounted inside. */
	skipped: number;
}

export interface SnapshotListEntry {
	name: string;
	type: "dir" | "file" | "link";
	size: number;
	/** Milliseconds. */
	mtime: number;
}

/** How a log window read ended. Earliest is Docker's time of the oldest kept line, sent only when the window was empty. */
export interface LogWindowResult {
	lines: number;
	/** The window holds more lines than the limit. */
	truncated: boolean;
	earliest?: string | null;
}

/** Commands the controller may ask an agent to run, with their parameters and results. */
/** One check, as the network page shows it. */
export interface NetCheck {
	/** Such as "Docker Hub". */
	name: string;
	/** What was reached, such as registry-1.docker.io. */
	target: string;
	ok: boolean;
	/** How long it took, in milliseconds. */
	ms: number | null;
	/** What came back, or why it failed. */
	detail: string;
}

export interface ProbeResult {
	ok: boolean;
	/** The address that answered. */
	url: string | null;
	/** The shortest of a few round trips, in milliseconds. */
	ms: number | null;
	/** Megabits a second sent to the other agent, in the direction transfers go. */
	mbps: number | null;
	error: string | null;
}

export interface Methods {
	"container.action": { params: { id: string; action: ContainerAction; removeVolumes?: boolean }; result: { ok: true } };
	"container.inspect": { params: { id: string }; result: ContainerDetail };
	"image.remove": { params: { id: string }; result: { ok: true } };
	"logs.open": { params: { stream: string; id: string; tail: number }; result: { ok: true } };
	/** Log lines from a time window, in seconds, without following. The stream's end carries a LogWindowResult. */
	"logs.window": { params: { stream: string; id: string; since: number; until: number; limit: number }; result: { ok: true } };
	"logs.close": { params: { stream: string }; result: { ok: true } };
	/** An interactive shell in a container. Output comes as stream messages, input and size changes as stream.input and stream.resize. */
	"console.open": { params: { stream: string; id: string; cols: number; rows: number }; result: { ok: true } };
	"console.close": { params: { stream: string }; result: { ok: true } };
	/** Replaces the agent binary with the controller's build of `version`, checked against `sha256` (keyed x64 and arm64), then restarts. */
	"agent.update": { params: { version: string; sha256: Record<string, string> }; result: { version: string } };
	"snapshot.refresh": { params: Record<string, never>; result: { ok: true } };
	"stack.validate": { params: StackFilesParams; result: { ok: boolean; output: string } };
	"stack.read": { params: { project: string }; result: { directory: string; file: string; compose: string; env: string } };
	"stack.remove": { params: { name: string; directory: string | null }; result: { removed: boolean } };
	"backup.items": { params: { project: string; directory: string | null; file: string }; result: BackupItem[] };
	/** Complete inventory, unavailable on agents that only know directory bind mounts. */
	"backup.inventory": { params: { project: string; directory: string | null; file: string }; result: BackupItem[] };
	"backup.volume.check": { params: { names: string[] }; result: { existing: string[] } };
	/** Whether folders and files a transfer would restore are free on this host. */
	"backup.paths": { params: { paths: string[] }; result: { paths: { path: string; state: PathState }[] } };
	/** Whether this agent can send and receive direct transfers. */
	"net.ping": { params: Record<string, never>; result: { ok: true } };
	"net.internet": { params: Record<string, never>; result: { checks: NetCheck[] } };
	"net.controller": { params: Record<string, never>; result: { check: NetCheck } };
	"net.listen": { params: { id: string; token: string }; result: { port: number; addresses: string[] } };
	"net.unlisten": { params: { id: string }; result: { ok: true } };
	"net.probe": { params: { id: string; token: string; urls: string[] }; result: ProbeResult };
	"sync.check": { params: Record<string, never>; result: { ok: true } };
	"sync.open": {
		params: { session: string; key: string; token: string; directory: string; items: SyncTargetItem[] };
		result: { port: number; addresses: string[] };
	};
	"sync.send": {
		params: { stream: string; session: string; key: string; token: string; urls: string[]; phase: 1 | 2; items: SyncSourceItem[] };
		result: { ok: true };
	};
	/** Reads one item's data from the controller's relay and applies it. */
	"sync.pull": { params: { session: string; seq: number }; result: { item: string; bytes: number } };
	"sync.close": { params: { session: string }; result: { ok: true } };
	"sync.forget": { params: { session: string }; result: { ok: true } };
	"backup.run": {
		params: BackupTarget & { stream: string; project: string; directory: string | null; file: string; items: BackupItem[]; mode: BackupMode };
		result: { ok: true };
	};
	"backup.restore": {
		params: BackupTarget & { stream: string; project: string; directory: string | null; items: string[]; mappings?: Record<string, string> };
		result: { ok: true };
	};
	"backup.verify": { params: BackupTarget & { stream: string }; result: { ok: true } };
	"backup.delete": { params: Omit<BackupTarget, "key">; result: { ok: true } };
	"backup.test": { params: { destination: DestinationConfig }; result: { ok: true; note: string } };
	"sharebackup.run": { params: ShareRepoTarget & { stream: string; share: string; excludeRecycle: boolean }; result: ShareBackupResult };
	"sharebackup.restore": {
		params: ShareRepoTarget & { stream: string; share: string; snapshot: string; path: string; target: string };
		result: { files: number; bytes: number };
	};
	"sharebackup.verify": { params: ShareRepoTarget & { stream: string; snapshot: string; full: boolean }; result: { chunks: number } };
	"sharebackup.prune": { params: ShareRepoTarget & { stream: string; remove: string[] }; result: { snapshots: number; chunks: number; freed: number } };
	"sharebackup.browse": { params: ShareRepoTarget & { snapshot: string; path: string }; result: { entries: SnapshotListEntry[]; truncated: boolean } };
	"firewall.inspect": {
		params: { sshPort?: number };
		/** sshSessions comes from agents of 1.2.0 and newer. */
		result: { backend: FirewallBackend; state: FirewallState; listeners: Listener[]; hits: Record<string, number>; sshSessions?: string[] };
	};
	"firewall.apply": { params: { policy: import("./firewall.ts").FirewallPolicy; confirmSeconds: number }; result: { token: string; pendingUntil: number } };
	"firewall.confirm": { params: { token: string }; result: { confirmed: boolean } };
	"firewall.disable": { params: Record<string, never>; result: { ok: true } };
	"firewall.revert": { params: { token: string }; result: { reverted: boolean } };
	"system.check": { params: { refresh: boolean }; result: SystemReport };
	"system.upgrade": { params: { stream: string }; result: { ok: true } };
	"system.reboot": { params: Record<string, never>; result: { ok: true } };
	/** Partitions the disks, creates the array and its filesystem, and mounts it for good. The stream's end carries a CreatedArray. */
	"disks.create": { params: import("./raid.ts").CreateArrayParams & { stream: string }; result: { ok: true } };
	/** Unmounts, stops and wipes an array that does not hold the system. The stream's end carries a DeletedArray. */
	"disks.delete": { params: import("./raid.ts").DeleteArrayParams & { stream: string }; result: { ok: true } };
	/** Replaces, adds or removes a member of an array. Output streams; the end has no result. */
	"disks.member": { params: import("./raid.ts").MemberParams & { stream: string }; result: { ok: true } };
	/** Assembles an array if needed, mounts it and makes it permanent. The stream's end carries an ImportedArray. */
	"disks.import": { params: import("./raid.ts").ImportParams & { stream: string }; result: { ok: true } };
	/** Starts or stops a check of an array, which reads every block and counts mismatches. */
	"shares.inspect": { params: { shares: { name: string; path: string; mount: string }[] }; result: import("./shares.ts").SharesStatus };
	"files.list": { params: { share: string; path: string }; result: FileList };
	"files.read": { params: { share: string; path: string; offset: number; length: number }; result: { data: string; size: number; eof: boolean } };
	"files.write": { params: { share: string; path: string; upload: string; offset: number; data: string; done: boolean }; result: { size: number } };
	"files.abort": { params: { upload: string }; result: { ok: true } };
	"files.mkdir": { params: { share: string; path: string }; result: { ok: true } };
	"files.rename": { params: { share: string; path: string; name: string }; result: { ok: true } };
	"files.delete": { params: { share: string; path: string }; result: { recycled: boolean } };
	"ups.configure": { params: { config: PowerConfig | null }; result: { ok: true } };
	"disks.spindown": { params: { minutes: number }; result: { ok: true } };
	"smart.test": { params: { device: string; kind: "short" | "long" }; result: { ok: true } };
	"shares.owner": { params: { path: string; mount: string; owner: string }; result: { started: true } };
	"shares.apply": { params: import("./shares.ts").SharesConfig; result: import("./shares.ts").AppliedShares };
	"disks.check": { params: { device: string; action: import("./raid.ts").CheckAction }; result: { ok: true } };
	"stack.run": {
		params: StackFilesParams & {
			stream: string;
			action: "deploy" | "upgrade" | "prepare" | "stage" | "create" | "start" | "stop" | "restart" | "down" | "pull" | "run";
			healthTimeout?: number;
			/** For run: the service to run on its own. */
			service?: string;
			/** For run: seconds before the run is stopped. */
			runTimeout?: number;
			/** For deploy and upgrade: services left out, because they only run on a schedule. */
			skipServices?: string[];
		};
		result: { directory: string };
	};
}

export type Method = keyof Methods;

/** Rates are per second over the sample interval. CPU is in cores, so 1.5 means one and a half cores busy. */
export interface ContainerMetrics {
	id: string;
	name: string;
	cpu: number | null;
	mem: number;
	memLimit: number;
	netRx: number | null;
	netTx: number | null;
	blkRead: number | null;
	blkWrite: number | null;
	pids: number | null;
}

export interface Filesystem {
	mount: string;
	fstype: string;
	size: number;
	used: number;
	avail: number;
}

export interface HostMetrics {
	cpu: number | null;
	cpus: number;
	mem: number;
	memTotal: number;
	load1: number;
	netRx: number | null;
	netTx: number | null;
	blkRead: number | null;
	blkWrite: number | null;
	filesystems: Filesystem[];
}

export interface MetricsSample {
	/** Unix time in seconds. */
	t: number;
	interval: number;
	host: HostMetrics | null;
	containers: ContainerMetrics[];
}

/** Sizes from the engine's disk usage report, read about once an hour because it can be slow. */
export interface DiskUsage {
	takenAt: number;
	images: number;
	imagesReclaimable: number;
	containers: Record<string, number>;
	volumes: Record<string, number>;
	buildCache: number;
}

/** The idle times a host can spin its hard drives down after. 0 leaves the drives as they are. */
export const SPINDOWN_MINUTES = [0, 10, 20, 30, 60, 120] as const;

/** A drive's built-in self-test: the newest finished one, and how far one running now is. */
export interface SelfTestState {
	last: { kind: "short" | "long" | "other"; result: "passed" | "failed" | "aborted"; powerOnHours: number | null } | null;
	/** Percent done of a test that runs now, or null. */
	running: number | null;
}

export interface NvmeDrive {
	device: string;
	model: string | null;
	serial: string | null;
	capacityBytes: number | null;
	passed: boolean | null;
	criticalWarning: number | null;
	temperatureC: number | null;
	sparePercent: number | null;
	spareThresholdPercent: number | null;
	usedPercent: number | null;
	mediaErrors: number | null;
	errorLogEntries: number | null;
	powerOnHours: number | null;
	dataWrittenBytes: number | null;
	/** Missing from agents that do not read the self-test log. */
	selfTest?: SelfTestState | null;
	error: string | null;
}

/** A SATA or SAS drive, read with smartctl. */
export interface AtaDrive {
	device: string;
	model: string | null;
	serial: string | null;
	capacityBytes: number | null;
	/** From the reported rotation rate. Null when the drive does not say. */
	kind: "hdd" | "ssd" | null;
	transport: "sata" | "sas" | null;
	/** "unsupported" for virtual disks and USB bridges that do not pass SMART through: not a fault. */
	smart: "ok" | "unsupported" | "error";
	/** The drive was spun down, so it was left alone and the values are from the last reading while it was awake. */
	asleep: boolean;
	passed: boolean | null;
	temperatureC: number | null;
	powerOnHours: number | null;
	reallocated: number | null;
	pending: number | null;
	uncorrectable: number | null;
	/** Rated endurance used, from the device statistics of SSDs that report it. */
	usedPercent: number | null;
	selfTest?: SelfTestState | null;
	error: string | null;
}

/** A whole disk on the host and whether anything uses it. */
export interface BlockDisk {
	name: string;
	path: string;
	/** A stable /dev/disk/by-id path. /dev/sdX names can change between boots. */
	byId: string | null;
	sizeBytes: number;
	model: string | null;
	serial: string | null;
	transport: string | null;
	rotational: boolean;
	removable: boolean;
	readOnly: boolean;
	/** "system" holds the running system, "in-use" holds anything else, "free" holds nothing. */
	status: "system" | "in-use" | "free";
	/** Why it is not free, such as "holds /" or "member of md0". */
	reasons: string[];
}

export interface MdMember {
	name: string;
	/** From the kernel, such as "in_sync", "faulty", "spare" or "in_sync,write_mostly". */
	state: string;
	slot: number | null;
}

export interface MdArray {
	device: string;
	level: string;
	state: string;
	raidDisks: number | null;
	degraded: number | null;
	syncAction: string;
	members: string[];
	/** Fields below come from agents 0.12.0 and later. */
	/** The name from /dev/md/<name>, when the array has one. */
	name?: string | null;
	sizeBytes?: number | null;
	memberStates?: MdMember[];
	/** Share of the running resync, rebuild or check that is done, from 0 to 1. */
	progress?: number | null;
	speedBytes?: number | null;
	secondsLeft?: number | null;
	/** Blocks that did not match in the last check. */
	mismatches?: number | null;
	/** Where the array, or anything on it, is mounted. */
	mounts?: string[];
	/** It holds /, /boot, swap or another place the running system needs. */
	system?: boolean;
	/** LVM, encryption and other layers on top of it. */
	layers?: string[];
	/** The last check the agent saw finish. */
	lastCheck?: { at: number; mismatches: number | null } | null;
	/** The array's own UUID, as mdadm prints it. */
	uuid?: string | null;
	/** The filesystem on the array, such as ext4, or null when it holds none. */
	filesystem?: string | null;
	/** Whether the array comes back after a reboot: listed in mdadm.conf and mounted from /etc/fstab. */
	persistent?: { mdadmConf: boolean; fstab: boolean } | null;
}

/** An array whose members are on this host's disks but which is not running, as after a reinstall. */
export interface DormantArray {
	uuid: string;
	name: string | null;
	level: string | null;
	devices: string[];
}

export type PackageManager = "apt" | "dnf" | "yum" | "zypper" | "pacman" | "apk";

export interface PackageUpdate {
	name: string;
	/** Installed version, when the package manager says. */
	current: string | null;
	available: string;
	repo: string | null;
	/** Comes from a security repository. Only apt tells. */
	security: boolean;
}

/** Operating system packages that can be upgraded on a host. */
export interface SystemReport {
	checkedAt: number;
	manager: PackageManager | null;
	packages: PackageUpdate[];
	/** Null when the host gives no way to tell. */
	rebootRequired: boolean | null;
	/** The agent runs as root, so it may upgrade and reboot. */
	permitted: boolean;
	/** An upgrade runs on the host right now, possibly started before the agent restarted. */
	upgrading: boolean;
	error: string | null;
}

export interface StorageReport {
	takenAt: number;
	smartctl: "ok" | "missing" | "error";
	drives: NvmeDrive[];
	arrays: MdArray[];
	/** Agents 0.12.0 and later. */
	ata?: AtaDrive[];
	disks?: BlockDisk[];
	inventoryError?: string | null;
	/** Whether this agent can create and delete arrays. Agents 0.12.0 and later. */
	management?: DiskManagement;
	/** Arrays found on the disks that are not running. */
	dormant?: DormantArray[];
}

export interface DiskManagement {
	root: boolean;
	/** Packages to install first, for ext4. */
	missing: string[];
	/** XFS needs xfsprogs on top. */
	xfs: boolean;
	/** A create or delete runs right now. */
	busy: boolean;
}

export type AgentMessage =
	| { type: "hello"; protocol: number; facts: HostFacts }
	| { type: "snapshot"; snapshot: Snapshot }
	| { type: "event"; event: RuntimeEvent }
	| { type: "res"; id: number; ok: true; result: unknown }
	| { type: "res"; id: number; ok: false; error: string }
	| { type: "stream"; stream: string; data: string }
	| { type: "stream.end"; stream: string; error?: string; result?: unknown }
	| { type: "stream.progress"; stream: string; progress: JobProgress }
	| { type: "metrics"; samples: MetricsSample[] }
	| { type: "disk"; disk: DiskUsage }
	| { type: "storage"; storage: StorageReport }
	| { type: "system"; system: SystemReport }
	| { type: "ups"; ups: PowerState | null }
	| { type: "firewall"; event: "reverted" | "restored" | "error"; detail: string }
	| { type: "ping" };

export type ControllerMessage =
	| { type: "req"; id: number; method: Method; params: unknown }
	| { type: "pong" }
	| { type: "welcome"; hostId: number }
	| { type: "stream.input"; stream: string; data: string }
	| { type: "stream.resize"; stream: string; cols: number; rows: number };

/** Terminal sizes are kept to what a screen can show, so a bad value cannot make the shell allocate much. */
export const MAX_CONSOLE_COLS = 500;
export const MAX_CONSOLE_ROWS = 200;
export const MAX_CONSOLE_INPUT = 64 * 1024;

export function consoleSize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
	const c = Number(cols);
	const r = Number(rows);
	if (!Number.isInteger(c) || !Number.isInteger(r) || c < 1 || r < 1 || c > MAX_CONSOLE_COLS || r > MAX_CONSOLE_ROWS) return null;
	return { cols: c, rows: r };
}

const AGENT_TYPES = new Set([
	"hello",
	"snapshot",
	"event",
	"res",
	"stream",
	"stream.end",
	"stream.progress",
	"metrics",
	"disk",
	"storage",
	"system",
	"ups",
	"firewall",
	"ping",
]);
const CONTROLLER_TYPES = new Set(["req", "pong", "welcome", "stream.input", "stream.resize"]);

function parse(raw: string | Buffer, types: Set<string>): Record<string, unknown> | null {
	let value: unknown;
	try {
		value = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const type = (value as Record<string, unknown>).type;
	if (typeof type !== "string" || !types.has(type)) return null;
	return value as Record<string, unknown>;
}

/** Checks the shape of the envelope. Payload fields are trusted only as far as the agent itself is trusted. */
export function parseAgentMessage(raw: string | Buffer): AgentMessage | null {
	const message = parse(raw, AGENT_TYPES);
	if (message === null) return null;
	switch (message.type) {
		case "hello":
			if (typeof message.protocol !== "number" || typeof message.facts !== "object" || message.facts === null) return null;
			break;
		case "snapshot":
			if (typeof message.snapshot !== "object" || message.snapshot === null) return null;
			if (!Array.isArray((message.snapshot as Snapshot).containers)) return null;
			break;
		case "event":
			if (typeof message.event !== "object" || message.event === null) return null;
			break;
		case "res":
			if (typeof message.id !== "number" || typeof message.ok !== "boolean") return null;
			if (message.ok === false && typeof message.error !== "string") return null;
			break;
		case "stream":
			if (typeof message.stream !== "string" || typeof message.data !== "string") return null;
			break;
		case "stream.end":
			if (typeof message.stream !== "string") return null;
			break;
		case "stream.progress":
			if (typeof message.stream !== "string" || !isJobProgress(message.progress)) return null;
			break;
		case "metrics":
			if (!Array.isArray(message.samples) || message.samples.length > 2000) return null;
			if (!message.samples.every((s) => typeof s === "object" && s !== null && typeof s.t === "number" && Array.isArray(s.containers))) return null;
			break;
		case "disk":
			if (typeof message.disk !== "object" || message.disk === null) return null;
			break;
		case "storage":
			if (typeof message.storage !== "object" || message.storage === null) return null;
			if (!Array.isArray((message.storage as StorageReport).drives) || !Array.isArray((message.storage as StorageReport).arrays)) return null;
			for (const key of ["ata", "disks"] as const) {
				const list = (message.storage as StorageReport)[key];
				if (list !== undefined && (!Array.isArray(list) || list.length > 1000)) return null;
			}
			break;
		case "ups":
			if (typeof message.ups !== "object") return null;
			if (message.ups !== null && typeof (message.ups as PowerState).label !== "string") return null;
			break;
		case "system":
			if (typeof message.system !== "object" || message.system === null) return null;
			if (!Array.isArray((message.system as SystemReport).packages) || (message.system as SystemReport).packages.length > 20_000) return null;
			break;
	}
	return message as unknown as AgentMessage;
}

export function parseControllerMessage(raw: string | Buffer): ControllerMessage | null {
	const message = parse(raw, CONTROLLER_TYPES);
	if (message === null) return null;
	if (message.type === "req" && (typeof message.id !== "number" || typeof message.method !== "string")) return null;
	if (message.type === "welcome" && typeof message.hostId !== "number") return null;
	if (message.type === "stream.input" && (typeof message.stream !== "string" || typeof message.data !== "string" || message.data.length > MAX_CONSOLE_INPUT))
		return null;
	if (message.type === "stream.resize" && (typeof message.stream !== "string" || consoleSize(message.cols, message.rows) === null)) return null;
	return message as unknown as ControllerMessage;
}

/** Messages a signed in browser sends over /ws. */
export type BrowserMessage =
	| { type: "auth"; csrf: string }
	| { type: "watch"; topics: string[] }
	| { type: "logs.open"; host: number; container: string; tail: number }
	| { type: "logs.window"; host: number; container: string; since: number; until: number; limit: number }
	| { type: "logs.close"; stream: string }
	| { type: "console.open"; host: number; container: string; cols: number; rows: number }
	| { type: "console.input"; stream: string; data: string }
	| { type: "console.resize"; stream: string; cols: number; rows: number }
	| { type: "console.close"; stream: string };

/** The longest log window one request reads, so a year long zoom does not stream gigabytes. */
export const MAX_LOG_WINDOW = 400 * 86_400;
export const MAX_LOG_WINDOW_LINES = 5000;

/** A window of whole seconds, since before until, and a line limit the agent accepts. */
export function logWindow(since: unknown, until: unknown, limit: unknown): boolean {
	return (
		Number.isInteger(since) &&
		Number.isInteger(until) &&
		Number.isInteger(limit) &&
		(since as number) > 0 &&
		(until as number) > (since as number) &&
		(until as number) - (since as number) <= MAX_LOG_WINDOW &&
		(limit as number) >= 1 &&
		(limit as number) <= MAX_LOG_WINDOW_LINES
	);
}

export function parseBrowserMessage(raw: string | Buffer): BrowserMessage | null {
	const message = parse(
		raw,
		new Set(["auth", "watch", "logs.open", "logs.window", "logs.close", "console.open", "console.input", "console.resize", "console.close"]),
	);
	if (message === null) return null;
	if (message.type === "auth") {
		if (typeof message.csrf !== "string" || !/^[A-Za-z0-9_-]{20,128}$/.test(message.csrf)) return null;
	} else if (message.type === "watch") {
		if (!Array.isArray(message.topics) || message.topics.length > 500 || !message.topics.every((t) => typeof t === "string" && t.length <= 100)) return null;
	} else if (message.type === "logs.open") {
		if (typeof message.host !== "number" || typeof message.container !== "string" || typeof message.tail !== "number") return null;
	} else if (message.type === "logs.window") {
		if (typeof message.host !== "number" || typeof message.container !== "string" || !logWindow(message.since, message.until, message.limit)) return null;
	} else if (message.type === "console.open") {
		if (typeof message.host !== "number" || typeof message.container !== "string" || consoleSize(message.cols, message.rows) === null) return null;
	} else if (message.type === "console.input") {
		if (typeof message.stream !== "string" || typeof message.data !== "string" || message.data.length > MAX_CONSOLE_INPUT) return null;
	} else if (message.type === "console.resize") {
		if (typeof message.stream !== "string" || consoleSize(message.cols, message.rows) === null) return null;
	} else if (typeof message.stream !== "string") return null;
	return message as unknown as BrowserMessage;
}
