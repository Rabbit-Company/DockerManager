import { checkSource } from "./firewall.ts";
import { mountPointProblem } from "./raid.ts";

/** What a share user may do in an SMB share. */
export type ShareAccess = "read" | "write";

export interface SmbAccess {
	user: string;
	access: ShareAccess;
}

/** A folder offered over SMB, NFS or both. Files are always written as the owner, whoever connects. */
export interface ShareConfig {
	name: string;
	path: string;
	/** The filesystem the folder must be on, so a share is never served from the system disk when an array did not mount. */
	mount: string;
	/** Linux user, from 1000 up, that owns everything written through the share. */
	owner: string;
	smb: { users: SmbAccess[] } | null;
	/** insecure lets clients connect from ports above 1023, as macOS does. */
	nfs: { clients: string[]; readOnly: boolean; insecure: boolean } | null;
	/** Offered to Macs as a Time Machine backup disk, over SMB. A size limit keeps backups from filling the array. */
	timeMachine: { maxSizeGb: number | null } | null;
	/** Files deleted over SMB go to .recycle/<user> in the share, and are removed after this many days. */
	recycle: { days: number } | null;
}

export interface ShareUserConfig {
	name: string;
	password: string;
}

/** Everything the agent sets up, sent whole each time. Digest names this exact setup, so the controller can tell when the host has another. */
export interface SharesConfig {
	shares: ShareConfig[];
	users: ShareUserConfig[];
	/** NFS versions the host's NFS server offers. The kernel server sets these for all its exports, not per share. */
	nfsVersions: NfsVersion[];
	digest: string;
}

export const NFS_VERSIONS = ["3", "4.0", "4.1", "4.2"] as const;
export type NfsVersion = (typeof NFS_VERSIONS)[number];
/** NFSv4 only: one port (2049), and locks and access checks built into the protocol. */
export const DEFAULT_NFS_VERSIONS: NfsVersion[] = ["4.0", "4.1", "4.2"];

export function isNfsVersion(value: string): value is NfsVersion {
	return (NFS_VERSIONS as readonly string[]).includes(value);
}

/** The newest version both sides speak, for mounting a share as a backup destination. */
export function newestNfsVersion(versions: NfsVersion[]): NfsVersion | null {
	return [...NFS_VERSIONS].reverse().find((v) => versions.includes(v)) ?? null;
}

/** "+3 +4 +4.1 -4.2" from /proc/fs/nfsd/versions, as the versions turned on. "4" means 4.0. */
export function parseNfsdVersions(text: string): NfsVersion[] {
	const on = new Set<string>();
	for (const word of text.trim().split(/\s+/)) {
		const m = /^\+(\d(?:\.\d)?)$/.exec(word);
		if (m) on.add(m[1] === "4" ? "4.0" : m[1]!);
	}
	return NFS_VERSIONS.filter((v) => on.has(v));
}

export interface FolderState {
	name: string;
	/** ok, missing (made on the next apply), or not-mounted (its filesystem is not there, so the share is left out). */
	state: "ok" | "missing" | "not-mounted";
	/** Who owns the folder now, when it exists. Writes through the share fail when it is not the share's owner. */
	ownedBy?: string | null;
}

export interface ShareSession {
	user: string;
	machine: string;
	share: string;
}

export interface SharesStatus {
	samba: { installed: boolean; active: boolean };
	nfs: { installed: boolean; active: boolean; versions?: NfsVersion[] | null };
	/** avahi-daemon announces Time Machine shares to Macs on the network. */
	avahi?: boolean;
	/** Digest of the setup last applied, or null when none was. */
	digest: string | null;
	/** Linux users that may own shares. */
	owners: { name: string; uid: number; group: string }[];
	folders: FolderState[];
	sessions: ShareSession[];
}

export interface AppliedShares {
	notes: string[];
	/** Shares left out because their filesystem is not mounted. */
	skipped: string[];
}

const SHARE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_SHARES = ["global", "homes", "printers", "print$", "ipc$", "netlogon", "sysvol"];

export function shareNameProblem(name: string): string | null {
	if (!SHARE_NAME.test(name)) return "Use 1 to 32 lowercase letters, digits, dashes or underscores, starting with a letter or digit.";
	if (RESERVED_SHARES.includes(name)) return `${name} is a name Samba keeps for itself.`;
	return null;
}

const USER_NAME = /^[a-z_][a-z0-9_-]{0,30}$/;
/** Accounts every Linux system has. Others below uid 1000 are refused by the agent. */
const RESERVED_USERS = [
	"root",
	"daemon",
	"bin",
	"sys",
	"sync",
	"games",
	"man",
	"lp",
	"mail",
	"news",
	"uucp",
	"proxy",
	"www-data",
	"backup",
	"list",
	"irc",
	"nobody",
	"admin",
	"guest",
];

export function shareUserProblem(name: string): string | null {
	if (!USER_NAME.test(name)) return "Use 1 to 31 lowercase letters, digits, dashes or underscores, starting with a letter or underscore.";
	if (RESERVED_USERS.includes(name)) return `${name} is a system account. Pick another name.`;
	return null;
}

export function sharePasswordProblem(password: string): string | null {
	if (password.length < 8) return "Use at least 8 characters.";
	if (password.length > 128) return "Use at most 128 characters.";
	if (/[\u0000-\u001f\u007f]/.test(password)) return "The password may not contain control characters or line breaks.";
	return null;
}

export function sharePathProblem(path: string): string | null {
	return mountPointProblem(path)?.replace("such as /srv/tank", "such as /srv/tank/media") ?? null;
}

/** An NFS client: an address, a network in CIDR notation or a host name. */
export function nfsClient(value: string): string | null {
	const trimmed = value.trim();
	if (trimmed === "") return null;
	const source = checkSource(trimmed);
	if (source) return source;
	if (/^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)*$/.test(trimmed)) return trimmed.toLowerCase();
	return null;
}

/** The longest mount point that holds a path, out of the filesystems a host reports. */
export function mountOf(path: string, mounts: string[]): string | null {
	let best: string | null = null;
	for (const mount of mounts) {
		const inside = mount === "/" || path === mount || path.startsWith(`${mount}/`);
		if (inside && (best === null || mount.length > best.length)) best = mount;
	}
	return best;
}

export function shareProblem(share: ShareConfig, users: string[]): string | null {
	const problem = shareNameProblem(share.name) ?? sharePathProblem(share.path) ?? shareUserProblem(share.owner);
	if (problem) return problem;
	if (share.mount !== "/" && !/^(\/[A-Za-z0-9._-]+)+$/.test(share.mount)) return "The share's filesystem is not a plain path.";
	if (!(share.mount === "/" || share.path === share.mount || share.path.startsWith(`${share.mount}/`))) return `${share.path} is not on ${share.mount}.`;
	if (!share.smb && !share.nfs) return "Offer the share over SMB, NFS or both.";
	if (share.smb) {
		if (share.smb.users.length === 0) return "Give at least one user access over SMB.";
		const seen = new Set<string>();
		for (const a of share.smb.users) {
			if (!users.includes(a.user)) return `There is no share user ${a.user}.`;
			if (a.access !== "read" && a.access !== "write") return "Access is read or write.";
			if (seen.has(a.user)) return `${a.user} is listed twice.`;
			seen.add(a.user);
		}
	}
	if (share.timeMachine) {
		if (!share.smb) return "Time Machine needs the share on SMB.";
		const max = share.timeMachine.maxSizeGb;
		if (max !== null && (!Number.isSafeInteger(max) || max < 1 || max > 1_000_000)) return "The Time Machine size limit is a whole number of GB, from 1 up.";
	}
	if (share.recycle) {
		if (!share.smb) return "The recycle bin needs the share on SMB.";
		if (!Number.isSafeInteger(share.recycle.days) || share.recycle.days < 1 || share.recycle.days > 365) return "Keep deleted files for 1 to 365 days.";
	}
	if (share.nfs) {
		if (share.nfs.clients.length === 0) return "List at least one NFS client.";
		if (share.nfs.clients.length > 64) return "List at most 64 NFS clients.";
		for (const c of share.nfs.clients) if (nfsClient(c) !== c) return `${c} is not an address, network or host name.`;
	}
	return null;
}

/** Checks a whole setup, as the agent does before it changes anything. */
export function sharesConfigProblem(config: SharesConfig): string | null {
	if (!/^[0-9a-f]{64}$/.test(config.digest)) return "The setup has no digest.";
	if (config.shares.length > 200 || config.users.length > 200) return "Too many shares or users.";
	if (config.nfsVersions.length === 0 || !config.nfsVersions.every(isNfsVersion)) return "Turn on at least one NFS version.";
	const names = new Set<string>();
	for (const u of config.users) {
		const problem = shareUserProblem(u.name) ?? sharePasswordProblem(u.password);
		if (problem) return `${u.name}: ${problem}`;
		if (names.has(u.name)) return `${u.name} is listed twice.`;
		names.add(u.name);
	}
	const shares = new Set<string>();
	const paths = new Set<string>();
	for (const s of config.shares) {
		const problem = shareProblem(s, [...names]);
		if (problem) return `${s.name}: ${problem}`;
		if (names.has(s.owner)) return `${s.name}: a share user cannot own a share. Pick a regular Linux user.`;
		if (shares.has(s.name)) return `Two shares are called ${s.name}.`;
		if (s.nfs && paths.has(s.path)) return `${s.path} is exported over NFS twice.`;
		shares.add(s.name);
		if (s.nfs) paths.add(s.path);
	}
	return null;
}

/** Reads a setup sent over the wire, keeping only the known fields. */
export function sharesConfig(raw: unknown): SharesConfig {
	const v = (raw ?? {}) as Record<string, unknown>;
	const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
	const text = (x: unknown) => (typeof x === "string" ? x : "");
	const config: SharesConfig = {
		digest: text(v.digest),
		nfsVersions: Array.isArray(v.nfsVersions) ? NFS_VERSIONS.filter((n) => (v.nfsVersions as unknown[]).includes(n)) : [...DEFAULT_NFS_VERSIONS],
		users: list(v.users).map((u: any) => ({ name: text(u?.name), password: text(u?.password) })),
		shares: list(v.shares).map((s: any) => ({
			name: text(s?.name),
			path: text(s?.path),
			mount: text(s?.mount),
			owner: text(s?.owner),
			smb: s?.smb ? { users: list(s.smb.users).map((a: any) => ({ user: text(a?.user), access: a?.access === "write" ? "write" : "read" })) } : null,
			timeMachine: s?.timeMachine ? { maxSizeGb: typeof s.timeMachine.maxSizeGb === "number" ? s.timeMachine.maxSizeGb : null } : null,
			recycle: s?.recycle ? { days: typeof s.recycle.days === "number" ? s.recycle.days : 0 } : null,
			nfs: s?.nfs ? { clients: list(s.nfs.clients).map(text), readOnly: s.nfs.readOnly !== false, insecure: s.nfs.insecure === true } : null,
		})),
	};
	const problem = sharesConfigProblem(config);
	if (problem) throw new Error(problem);
	return config;
}

/** The SMB address of a share for clients, such as \\nas\media and smb://nas/media. */
export function smbAddress(server: string, share: string): { windows: string; url: string } {
	return { windows: `\\\\${server}\\${share}`, url: `smb://${server}/${share}` };
}
