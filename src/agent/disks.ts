import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BlockDisk } from "../shared/protocol.ts";
import { execCommand, type SystemExec } from "./system.ts";

/** Columns that lsblk 2.33 (Debian 10) and later all know. Mount points come from /proc instead, which also sees every mount. */
const LSBLK = ["lsblk", "-J", "-b", "-o", "NAME,KNAME,TYPE,SIZE,MODEL,SERIAL,TRAN,ROTA,RM,RO,FSTYPE"];

/** Mount points the running system needs. A disk below one of them is never free, whatever else it holds. */
const SYSTEM_MOUNTS = new Set(["/", "/boot", "/boot/efi", "/efi", "/usr", "/var"]);
const SKIP_DISK = /^(zram|ram|loop|nbd)\d/;

interface Node {
	name: string;
	kname: string;
	type: string;
	size: number;
	model: string | null;
	serial: string | null;
	tran: string | null;
	rota: boolean;
	rm: boolean;
	ro: boolean;
	fstype: string | null;
	children: Node[];
}

/** lsblk prints numbers and flags as strings in older versions and as JSON values in newer ones. */
function flag(value: unknown): boolean {
	return value === true || value === "1" || value === 1;
}

function text(value: unknown): string | null {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function node(raw: unknown): Node | null {
	if (typeof raw !== "object" || raw === null) return null;
	const r = raw as Record<string, unknown>;
	const name = text(r.name);
	if (!name) return null;
	const size = typeof r.size === "number" ? r.size : Number(r.size);
	return {
		name,
		kname: text(r.kname) ?? name,
		type: text(r.type) ?? "",
		size: Number.isSafeInteger(size) && size >= 0 ? size : 0,
		model: text(r.model),
		serial: text(r.serial),
		tran: text(r.tran),
		rota: flag(r.rota),
		rm: flag(r.rm),
		ro: flag(r.ro),
		fstype: text(r.fstype),
		children: Array.isArray(r.children) ? r.children.map(node).filter((n): n is Node => n !== null) : [],
	};
}

/** Kernel device names, such as "md1" or "dm-0", and where each is mounted, from /proc/mounts. */
export async function mountsByKernelName(procMounts: string, resolve: (path: string) => Promise<string> = realpath): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	for (const line of procMounts.split("\n")) {
		const [source, rawMount] = line.split(" ");
		if (!source?.startsWith("/dev/") || !rawMount) continue;
		const name = basename(await resolve(source).catch(() => source));
		const mount = rawMount.replace(/\\040/g, " ");
		out.set(name, [...(out.get(name) ?? []), mount]);
	}
	return out;
}

/** Kernel device names used as swap, from /proc/swaps. Swap files live on a mounted filesystem and are covered by it. */
export async function swapKernelNames(procSwaps: string, resolve: (path: string) => Promise<string> = realpath): Promise<Set<string>> {
	const out = new Set<string>();
	for (const line of procSwaps.split("\n").slice(1)) {
		const [source, type] = line.split(/\s+/);
		if (source?.startsWith("/dev/") && type === "partition") out.add(basename(await resolve(source).catch(() => source)));
	}
	return out;
}

const ID_PREFERENCE = ["nvme-", "ata-", "scsi-", "usb-", "virtio-", "mmc-"];

/** The most readable stable name of each whole disk in /dev/disk/by-id, keyed by kernel name. */
export function pickById(links: { id: string; target: string }[]): Map<string, string> {
	const best = new Map<string, string>();
	const rank = (id: string) => {
		const i = ID_PREFERENCE.findIndex((prefix) => id.startsWith(prefix));
		return i === -1 ? ID_PREFERENCE.length : i;
	};
	for (const { id, target } of links) {
		if (/-part\d+$/.test(id) || /^nvme-(eui|nvme)\./.test(id) || id.startsWith("wwn-")) continue;
		const known = best.get(target);
		if (!known || rank(id) < rank(known) || (rank(id) === rank(known) && id.length < known.length)) best.set(target, id);
	}
	return new Map([...best].map(([target, id]) => [target, `/dev/disk/by-id/${id}`]));
}

const SIGNATURE: Record<string, string> = {
	linux_raid_member: "RAID member, array not running",
	LVM2_member: "LVM member",
	zfs_member: "ZFS pool member",
	crypto_LUKS: "encrypted volume, locked",
	ceph_bluestore: "Ceph disk",
	bcache: "bcache disk",
};

function describe(disk: Node, mounts: Map<string, string[]>, swaps: Set<string>): { system: boolean; reasons: string[] } {
	const reasons: string[] = [];
	let system = false;
	const visit = (n: Node, depth: number) => {
		for (const mount of mounts.get(n.kname) ?? []) {
			if (SYSTEM_MOUNTS.has(mount)) {
				system = true;
				reasons.push(`holds ${mount}`);
			} else reasons.push(`mounted at ${mount}`);
		}
		if (swaps.has(n.kname)) {
			system = true;
			reasons.push("swap");
		}
		if (n.type.startsWith("raid") || n.type === "md") reasons.push(`member of ${n.name}`);
		else if (n.type === "lvm") reasons.push(`LVM volume ${n.name}`);
		else if (n.type === "crypt") reasons.push(`encrypted volume ${n.name}`);
		else if (n.type === "mpath") reasons.push(`multipath ${n.name}`);
		const below = n.children.filter((c) => c.type !== "part" || depth === 0);
		if (n.fstype && below.length === 0 && !(mounts.get(n.kname) ?? []).length && !swaps.has(n.kname))
			reasons.push(SIGNATURE[n.fstype] ?? (n.fstype === "swap" ? "swap, not in use" : `${n.fstype} filesystem`));
		for (const child of n.children) visit(child, depth + 1);
	};
	visit(disk, 0);
	if (reasons.length === 0 && disk.children.some((c) => c.type === "part")) reasons.push("has partitions");
	return { system, reasons: [...new Set(reasons)] };
}

/** Whole disks from `lsblk -J`, each with what uses it. Pure, so the rules can be tested without disks. */
export function parseDisks(lsblkJson: string, mounts: Map<string, string[]>, swaps: Set<string>, byId: Map<string, string>): BlockDisk[] {
	const data = JSON.parse(lsblkJson) as { blockdevices?: unknown[] };
	const out: BlockDisk[] = [];
	for (const disk of (data.blockdevices ?? []).map(node)) {
		if (!disk || disk.type !== "disk" || SKIP_DISK.test(disk.kname) || disk.size === 0) continue;
		const { system, reasons } = describe(disk, mounts, swaps);
		out.push({
			name: disk.kname,
			path: `/dev/${disk.kname}`,
			byId: byId.get(disk.kname) ?? null,
			sizeBytes: disk.size,
			model: disk.model,
			serial: disk.serial,
			transport: disk.tran,
			rotational: disk.rota,
			removable: disk.rm,
			readOnly: disk.ro,
			status: system ? "system" : reasons.length > 0 ? "in-use" : "free",
			reasons,
		});
	}
	return out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

async function byIdLinks(dir: string): Promise<{ id: string; target: string }[]> {
	const out: { id: string; target: string }[] = [];
	for (const id of await readdir(dir).catch(() => [] as string[])) {
		const target = await realpath(join(dir, id)).catch(() => null);
		if (target) out.push({ id, target: basename(target) });
	}
	return out;
}

export interface BlockInfo {
	lsblk: string;
	mounts: Map<string, string[]>;
	swaps: Set<string>;
	byId: Map<string, string>;
}

/** Everything the disk rules look at, read fresh. Reads only: nothing on any disk changes. */
export async function readBlockInfo(exec: SystemExec = execCommand, proc = "/proc", dev = "/dev"): Promise<BlockInfo> {
	const result = await exec(LSBLK, { timeoutMs: 15_000 });
	if (result.code === 127) throw new Error("lsblk is missing. Install util-linux on this host.");
	if (result.code !== 0) throw new Error(`lsblk failed: ${result.output.slice(0, 200)}`);
	const [mounts, swaps] = await Promise.all([readFile(join(proc, "mounts"), "utf8").catch(() => ""), readFile(join(proc, "swaps"), "utf8").catch(() => "")]);
	return {
		lsblk: result.output.slice(result.output.indexOf("{"), result.output.lastIndexOf("}") + 1),
		mounts: await mountsByKernelName(mounts),
		swaps: await swapKernelNames(swaps),
		byId: pickById(await byIdLinks(join(dev, "disk", "by-id"))),
	};
}

export function disksOf(info: BlockInfo): BlockDisk[] {
	return parseDisks(info.lsblk, info.mounts, info.swaps, info.byId);
}

/** Every whole disk on this host. Reads only: nothing on any disk changes. */
export async function readDisks(exec: SystemExec = execCommand, proc = "/proc", dev = "/dev"): Promise<BlockDisk[]> {
	return disksOf(await readBlockInfo(exec, proc, dev));
}

export interface ArrayMember {
	/** The member device, such as sda1, or sda when the whole disk is the member. */
	device: string;
	disk: string;
	/** The disk holds nothing but this one member, so it can be wiped whole when the array goes. */
	soleUse: boolean;
}

export interface ArrayUse {
	system: boolean;
	mounts: string[];
	/** LVM, encryption and other layers on top of the array, which RabbitHop does not take apart. */
	layers: string[];
	members: ArrayMember[];
}

/** What an array holds and which disks it lives on, for deciding whether it may be deleted. Null when no disk holds it. */
export function arrayUse(info: BlockInfo, md: string): ArrayUse | null {
	const data = JSON.parse(info.lsblk) as { blockdevices?: unknown[] };
	const members: ArrayMember[] = [];
	let found: Node | null = null;
	for (const disk of (data.blockdevices ?? []).map(node)) {
		if (!disk || disk.type !== "disk") continue;
		const holders = [disk, ...disk.children.filter((c) => c.type === "part")];
		for (const holder of holders) {
			const array = holder.children.find((c) => c.kname === md);
			if (!array) continue;
			found = array;
			const parts = disk.children.filter((c) => c.type === "part");
			members.push({ device: holder.kname, disk: disk.kname, soleUse: holder === disk ? true : parts.length === 1 });
		}
	}
	if (!found) return null;
	const mounts: string[] = [];
	const layers: string[] = [];
	let system = false;
	const visit = (n: Node) => {
		for (const mount of info.mounts.get(n.kname) ?? []) {
			mounts.push(mount);
			if (SYSTEM_MOUNTS.has(mount)) system = true;
		}
		if (info.swaps.has(n.kname)) system = true;
		if (n !== found) layers.push(`${n.type} ${n.name}`);
		n.children.forEach(visit);
	};
	visit(found);
	return { system, mounts, layers, members: members.sort((a, b) => a.device.localeCompare(b.device, undefined, { numeric: true })) };
}
