/** Linux MD RAID levels RabbitHop creates, with what each needs and gives. */
export type RaidLevel = "raid0" | "raid1" | "raid5" | "raid6" | "raid10";
export type ArrayFilesystem = "ext4" | "xfs";

export interface LevelInfo {
	level: RaidLevel;
	label: string;
	minDisks: number;
	/** Plain words on how many disks may fail. */
	survives: string;
	summary: string;
}

export const LEVELS: readonly LevelInfo[] = [
	{ level: "raid1", label: "RAID 1", minDisks: 2, survives: "all disks but one", summary: "Every disk holds a full copy. The space of one disk." },
	{ level: "raid5", label: "RAID 5", minDisks: 3, survives: "1 disk", summary: "Parity spread over all disks. The space of all disks but one." },
	{ level: "raid6", label: "RAID 6", minDisks: 4, survives: "any 2 disks", summary: "Double parity. The space of all disks but two." },
	{ level: "raid10", label: "RAID 10", minDisks: 4, survives: "1 disk of each mirrored pair", summary: "Striped mirror pairs. Half the space, fast writes." },
	{
		level: "raid0",
		label: "RAID 0",
		minDisks: 2,
		survives: "no disk: one failure loses everything",
		summary: "Striped, no redundancy. The space of all disks.",
	},
];

export const FILESYSTEMS: readonly ArrayFilesystem[] = ["ext4", "xfs"];

/** Space left unpartitioned at the end of each disk, so a slightly smaller replacement disk still fits. */
export const TAIL_RESERVE_BYTES = 100 * 1024 * 1024;

export function levelInfo(level: string): LevelInfo | null {
	return LEVELS.find((l) => l.level === level) ?? null;
}

/** Disk count the level accepts: its minimum, and an even count for RAID 10. Returns the problem, or null. */
export function diskCountProblem(level: RaidLevel, count: number): string | null {
	const info = levelInfo(level)!;
	if (count < info.minDisks) return `${info.label} needs at least ${info.minDisks} disks.`;
	if (level === "raid10" && count % 2 !== 0) return "RAID 10 needs an even number of disks.";
	return null;
}

/** Usable bytes before the filesystem, from the disk sizes. Every disk counts as the smallest one. */
export function usableBytes(level: RaidLevel, sizes: number[]): number {
	if (sizes.length === 0) return 0;
	const each = Math.max(0, Math.min(...sizes) - TAIL_RESERVE_BYTES);
	const n = sizes.length;
	switch (level) {
		case "raid0":
			return each * n;
		case "raid1":
			return each;
		case "raid5":
			return each * (n - 1);
		case "raid6":
			return each * (n - 2);
		case "raid10":
			return each * Math.floor(n / 2);
	}
}

/** Space lost because the disks differ in size, which mdadm cannot use. */
export function wastedBytes(sizes: number[]): number {
	if (sizes.length === 0) return 0;
	const smallest = Math.min(...sizes);
	return sizes.reduce((sum, size) => sum + (size - smallest), 0);
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export function arrayNameProblem(name: string): string | null {
	if (!NAME.test(name)) return "Use 1 to 24 lowercase letters, digits, dashes or underscores, starting with a letter or digit.";
	if (/^md\d*$/.test(name)) return "Pick a name other than md followed by digits, which the kernel uses.";
	return null;
}

/** Places the running system needs. An array may not be mounted on them or below them. */
const SYSTEM_TREES = ["/bin", "/boot", "/dev", "/efi", "/etc", "/lib", "/lib32", "/lib64", "/libx32", "/proc", "/run", "/sbin", "/sys", "/tmp", "/usr"];
const SYSTEM_EXACT = ["/", "/home", "/mnt", "/media", "/opt", "/root", "/srv", "/var", "/var/lib", "/var/log", "/var/cache", "/var/tmp"];

export function mountPointProblem(path: string): string | null {
	if (!/^(\/[A-Za-z0-9._-]+)+$/.test(path)) return "Use an absolute path of letters, digits, dots, dashes and underscores, such as /srv/tank.";
	if (path.split("/").some((part) => part === "." || part === "..")) return "The path may not contain . or .. parts.";
	if (path.length > 200) return "The path is too long.";
	if (SYSTEM_EXACT.includes(path) || SYSTEM_TREES.some((tree) => path === tree || path.startsWith(`${tree}/`)))
		return `${path} belongs to the system. Pick a folder of its own, such as /srv/tank.`;
	return null;
}

export function defaultMountPoint(name: string): string {
	return `/srv/${name}`;
}

/** A disk as the person saw it when they chose it. The agent refuses to go on when the disk behind the name is another one now. */
export interface ChosenDisk {
	name: string;
	serial: string | null;
	sizeBytes: number;
}

export interface CreateArrayParams {
	name: string;
	level: RaidLevel;
	filesystem: ArrayFilesystem;
	mountPoint: string;
	disks: ChosenDisk[];
}

export interface DeleteArrayParams {
	/** Kernel name, such as md2. */
	device: string;
	/** Member devices as the person saw them, so an array renumbered since is never the one deleted. */
	members: string[];
}

/** What the agent made, for the controller to remember. */
export interface CreatedArray {
	device: string;
	name: string;
	/** The array's UUID as mdadm prints it. */
	uuid: string;
	level: RaidLevel;
	filesystem: ArrayFilesystem;
	mountPoint: string;
}

export interface DeletedArray {
	device: string;
	uuid: string | null;
}

/** Checks everything that does not need the host. Returns the first problem, or null. */
export function createParamsProblem(params: CreateArrayParams): string | null {
	if (!levelInfo(params.level)) return "Pick a RAID level.";
	if (!FILESYSTEMS.includes(params.filesystem)) return "Pick ext4 or XFS.";
	const name = arrayNameProblem(params.name);
	if (name) return name;
	const mount = mountPointProblem(params.mountPoint);
	if (mount) return mount;
	if (new Set(params.disks.map((d) => d.name)).size !== params.disks.length) return "A disk was picked twice.";
	if (params.disks.some((d) => !/^[a-z][a-z0-9]{1,31}$/.test(d.name))) return "Unknown disk.";
	if (params.disks.length > 32) return "Pick at most 32 disks.";
	return diskCountProblem(params.level, params.disks.length);
}

/** Coerces untrusted parameters into the shape createParamsProblem checks. */
export function createParams(raw: Record<string, unknown>): CreateArrayParams {
	const disks = Array.isArray(raw.disks) ? raw.disks.slice(0, 64) : [];
	return {
		name: String(raw.name ?? ""),
		level: String(raw.level ?? "") as RaidLevel,
		filesystem: String(raw.filesystem ?? "") as ArrayFilesystem,
		mountPoint: String(raw.mountPoint ?? ""),
		disks: disks.map((d) => {
			const disk = (typeof d === "object" && d !== null ? d : {}) as Record<string, unknown>;
			const size = Number(disk.sizeBytes);
			return { name: String(disk.name ?? ""), serial: typeof disk.serial === "string" ? disk.serial : null, sizeBytes: Number.isSafeInteger(size) ? size : -1 };
		}),
	};
}

/**
 * Changes to the members of a running array:
 * - replace: puts a free disk in place of a member. A working member keeps working until the new disk is filled.
 * - add: adds a free disk. It rebuilds a degraded array at once, or waits as a spare.
 * - remove: takes a faulty or spare member out and wipes its RAID signature.
 */
export type MemberAction = "replace" | "add" | "remove";

export interface MemberParams {
	device: string;
	/** Members as the person saw them, as for a delete. */
	members: string[];
	action: MemberAction;
	/** For replace and remove: the member, such as sdc1. */
	member?: string | null;
	/** For replace and add: the free disk to use. */
	disk?: ChosenDisk | null;
}

export type CheckAction = "check" | "idle";

/** The disk a member partition such as sdc1 or nvme0n1p2 lives on, among known disk names. */
export function diskOfMember(member: string, disks: string[]): string | null {
	return (
		disks.filter((disk) => member === disk || (member.startsWith(disk) && /^p?\d+$/.test(member.slice(disk.length)))).sort((a, b) => b.length - a.length)[0] ??
		null
	);
}

/**
 * The smallest disk that can stand in for a member on the given disk. A copied partition table ends
 * TAIL_RESERVE_BYTES before the end of the disk, so a disk that much smaller still fits; a whole-disk
 * member needs a disk at least as large.
 */
export function minimumReplacement(sourceDiskBytes: number, wholeDisk: boolean): number {
	return wholeDisk ? sourceDiskBytes : sourceDiskBytes - TAIL_RESERVE_BYTES + 2 * 1024 * 1024;
}

function chosenDisk(value: unknown): ChosenDisk | null {
	if (typeof value !== "object" || value === null) return null;
	const disk = value as Record<string, unknown>;
	const size = Number(disk.sizeBytes);
	return { name: String(disk.name ?? ""), serial: typeof disk.serial === "string" ? disk.serial : null, sizeBytes: Number.isSafeInteger(size) ? size : -1 };
}

/** Coerces untrusted parameters of a member change. */
export function memberParams(raw: Record<string, unknown>): MemberParams {
	return {
		device: String(raw.device ?? ""),
		members: Array.isArray(raw.members) ? raw.members.map(String).slice(0, 64) : [],
		action: String(raw.action ?? "") as MemberAction,
		member: typeof raw.member === "string" ? raw.member : null,
		disk: chosenDisk(raw.disk),
	};
}

/** Brings an existing array into use: assembled, mounted and listed in fstab and mdadm.conf. */
export interface ImportParams {
	/** The array's UUID as mdadm prints it. */
	uuid: string;
	/** Where to mount it. Ignored when it is mounted already. */
	mountPoint: string;
}

/** An array that was imported. Its level and filesystem are whatever it already had. */
export interface ImportedArray {
	device: string;
	name: string;
	uuid: string;
	level: string;
	filesystem: string;
	mountPoint: string;
}

export function importParams(raw: Record<string, unknown>): ImportParams {
	return { uuid: String(raw.uuid ?? ""), mountPoint: String(raw.mountPoint ?? "") };
}

/** UUIDs mdadm prints: four groups of eight hex digits joined by colons. */
export function isArrayUuid(value: string): boolean {
	return /^[0-9a-f]{8}(:[0-9a-f]{8}){3}$/i.test(value);
}
