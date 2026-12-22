import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import type { BlockDisk } from "../shared/protocol.ts";
import { basename, join } from "node:path";
import type { DiskManagement, MdArray } from "../shared/protocol.ts";
import {
	createParamsProblem,
	TAIL_RESERVE_BYTES,
	type ArrayFilesystem,
	type CreateArrayParams,
	type CreatedArray,
	type DeleteArrayParams,
	type DeletedArray,
	type CheckAction,
	type ChosenDisk,
	type MemberParams,
	type ImportParams,
	type ImportedArray,
	isArrayUuid,
	minimumReplacement,
	mountPointProblem,
} from "../shared/raid.ts";
import { arrayUse, disksOf, readBlockInfo, type BlockInfo } from "./disks.ts";
import { fstabMounts, inFstab, inMdadmConf, MARKER, mdadmConfPath, normalizeUuid, parseBlkid, parseExport, removeLines } from "./mdconf.ts";

export { fstabMounts, parseExport, removeLines };
import { readArrays } from "./storage.ts";
import { execCommand, type CommandResult, type SystemExec } from "./system.ts";

export interface RaidPaths {
	etc: string;
	dev: string;
	/** Where mount points live on this machine's filesystem: / on a host, a scratch folder in tests. */
	root: string;
	sys: string;
}

export const SYSTEM_RAID_PATHS: RaidPaths = { etc: "/etc", dev: "/dev", root: "/", sys: "/sys" };

/** Partition n of a disk: sdb2, but nvme0n1p2. */
export function partitionOf(disk: string, n: string): string {
	return /\d$/.test(disk) ? `${disk}p${n}` : `${disk}${n}`;
}

/** Commands each operation needs, with the package that brings them. */
const TOOLS: Record<string, string> = {
	mdadm: "mdadm",
	sgdisk: "gdisk",
	wipefs: "util-linux",
	blkid: "util-linux",
	udevadm: "udev",
	"mkfs.ext4": "e2fsprogs",
};

/** Packages to install before arrays can be made, for the filesystem picked. */
export function missingPackages(filesystem: ArrayFilesystem | null = null, which: (name: string) => string | null = Bun.which): string[] {
	const tools = { ...TOOLS, ...(filesystem === "xfs" ? { "mkfs.xfs": "xfsprogs" } : {}) };
	if (filesystem === "xfs") delete (tools as Record<string, string>)["mkfs.ext4"];
	return [...new Set(Object.entries(tools).flatMap(([tool, pkg]) => (which(tool) === null ? [pkg] : [])))].sort();
}

/** The first partition of a disk: nvme0n1p1 and mmcblk0p1, but sda1. */
export function firstPartition(disk: string): string {
	return /\d$/.test(disk) ? `${disk}p1` : `${disk}1`;
}

/** Labels: ext4 takes 16 characters, XFS 12. */
function label(name: string, filesystem: ArrayFilesystem): string {
	return name.slice(0, filesystem === "xfs" ? 12 : 16);
}

type Push = (text: string) => void;

/**
 * Creates and deletes Linux MD arrays. Only one operation runs at a time. Each
 * one reads the disks again before it changes anything, and never trusts the
 * controller about which disks are free.
 */
export class RaidManager {
	private busy = false;

	constructor(
		private readonly exec: SystemExec = execCommand,
		private readonly blockInfo: () => Promise<BlockInfo> = () => readBlockInfo(),
		private readonly arrays: () => Promise<MdArray[]> = () => readArrays(),
		private readonly paths: RaidPaths = SYSTEM_RAID_PATHS,
		private readonly which: (name: string) => string | null = Bun.which,
		private readonly isRoot: () => boolean = () => process.getuid?.() === 0,
		private readonly settleMs = 200,
	) {}

	get running(): boolean {
		return this.busy;
	}

	status(): DiskManagement {
		return { root: this.isRoot(), missing: missingPackages("ext4", this.which), xfs: this.which("mkfs.xfs") !== null, busy: this.busy };
	}

	private async run(push: Push, cmd: string[], options: { timeoutMs?: number; allowFail?: boolean; quiet?: boolean } = {}): Promise<CommandResult> {
		push(`$ ${cmd.join(" ")}\n`);
		const result = await this.exec(cmd, { timeoutMs: options.timeoutMs ?? 120_000 });
		if (result.output && !options.quiet) push(`${result.output}\n`);
		if (result.code !== 0 && !options.allowFail) throw new Error(`${cmd[0]} failed with exit code ${result.code}.`);
		return result;
	}

	private mdadmConf(): string {
		return mdadmConfPath(this.paths.etc);
	}

	/** Writes a config file through a temporary file, after keeping the previous version next to it. */
	private async rewrite(path: string, change: (text: string) => string, push: Push): Promise<void> {
		const before = await readFile(path, "utf8").catch((err: NodeJS.ErrnoException) => {
			if (err.code === "ENOENT") return "";
			throw err;
		});
		const after = change(before);
		if (after === before) return;
		const mode = await stat(path).then(
			(s) => s.mode & 0o777,
			() => 0o644,
		);
		if (before !== "") await writeFile(`${path}.rabbithop-backup`, before, { mode });
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(`${path}.rabbithop-new`, after, { mode });
		await rename(`${path}.rabbithop-new`, path);
		push(`Updated ${path}\n`);
	}

	private async updateInitramfs(push: Push): Promise<void> {
		const cmd = this.which("update-initramfs") ? ["update-initramfs", "-u"] : this.which("dracut") ? ["dracut", "-f"] : null;
		if (!cmd) return void push("No update-initramfs or dracut found, so the boot image was left as it is.\n");
		const result = await this.run(push, cmd, { timeoutMs: 600_000, allowFail: true });
		if (result.code !== 0) push("Updating the boot image failed. The array still works and is assembled after a reboot by udev.\n");
	}

	private async settle(push: Push): Promise<void> {
		if (this.which("udevadm")) await this.run(push, ["udevadm", "settle", "--timeout=30"], { allowFail: true });
	}

	private async waitFor(path: string): Promise<void> {
		for (let i = 0; i < 50 && !existsSync(path); i++) await Bun.sleep(this.settleMs);
		if (!existsSync(path)) throw new Error(`${path} did not appear.`);
	}

	private start(missingFor: ArrayFilesystem | null): void {
		if (!this.isRoot()) throw new Error("The agent does not run as root, so it cannot change disks.");
		const missing = missingPackages(missingFor, this.which);
		if (missing.length > 0) throw new Error(`Install ${missing.join(", ")} on this host first.`);
		if (this.busy) throw new Error("Another disk operation runs on this host.");
		this.busy = true;
	}

	/** Checks a request against the host as it is now. Throws when anything differs from what the person saw. */
	private async verifyCreate(params: CreateArrayParams): Promise<void> {
		const info = await this.blockInfo();
		const disks = disksOf(info);
		for (const chosen of params.disks) {
			const disk = disks.find((d) => d.name === chosen.name);
			if (!disk) throw new Error(`/dev/${chosen.name} is gone.`);
			if (disk.serial !== chosen.serial || disk.sizeBytes !== chosen.sizeBytes)
				throw new Error(`/dev/${chosen.name} is not the disk that was picked: its serial or size differs now. Open the page again.`);
			if (disk.status !== "free")
				throw new Error(`/dev/${chosen.name} is ${disk.status === "system" ? "a system disk" : "in use"}: ${disk.reasons.join(", ")}.`);
			if (disk.readOnly) throw new Error(`/dev/${chosen.name} is read-only.`);
			if (disk.sizeBytes <= TAIL_RESERVE_BYTES * 2) throw new Error(`/dev/${chosen.name} is too small.`);
		}
		if (existsSync(join(this.paths.dev, "md", params.name))) throw new Error(`An array named ${params.name} already exists.`);
		if ([...info.mounts.values()].some((mounts) => mounts.includes(params.mountPoint)))
			throw new Error(`Something is already mounted at ${params.mountPoint}.`);
		const fstab = await readFile(join(this.paths.etc, "fstab"), "utf8").catch(() => "");
		if (fstabMounts(fstab).includes(params.mountPoint)) throw new Error(`${params.mountPoint} is already in /etc/fstab.`);
		const folder = join(this.paths.root, params.mountPoint);
		const existing = await stat(folder).catch(() => null);
		if (existing && !existing.isDirectory()) throw new Error(`${params.mountPoint} exists and is not a folder.`);
		if (existing && (await readdir(folder)).length > 0) throw new Error(`${params.mountPoint} is not empty. Pick an empty or new folder.`);
	}

	async create(params: CreateArrayParams, push: Push): Promise<CreatedArray> {
		const problem = createParamsProblem(params);
		if (problem) throw new Error(problem);
		this.start(params.filesystem);
		try {
			push("Checking the disks again.\n");
			await this.verifyCreate(params);
			return await this.build(params, push);
		} finally {
			this.busy = false;
		}
	}

	private async build(params: CreateArrayParams, push: Push): Promise<CreatedArray> {
		const touched: string[] = [];
		const parts = params.disks.map((d) => firstPartition(d.name));
		let created = false;
		let configured = false;
		let mounted = false;
		const reserveMiB = Math.round(TAIL_RESERVE_BYTES / 1024 / 1024);
		try {
			for (const disk of params.disks) {
				touched.push(disk.name);
				push(`\nPartitioning /dev/${disk.name}\n`);
				await this.run(push, ["wipefs", "-a", `/dev/${disk.name}`]);
				await this.run(push, ["sgdisk", "--zap-all", `/dev/${disk.name}`]);
				await this.run(push, ["sgdisk", "-n", `1:0:-${reserveMiB}M`, "-t", "1:FD00", "-c", `1:dm-${params.name}`, `/dev/${disk.name}`]);
			}
			await this.settle(push);
			for (const part of parts) {
				await this.waitFor(join(this.paths.dev, part));
				await this.run(push, ["wipefs", "-a", `/dev/${part}`]);
			}
			push(`\nCreating the array\n`);
			const device = `/dev/md/${params.name}`;
			await this.run(push, [
				"mdadm",
				"--create",
				device,
				"--run",
				`--level=${params.level.slice(4)}`,
				`--raid-devices=${parts.length}`,
				"--metadata=1.2",
				`--name=${params.name}`,
				...(params.level === "raid0" ? [] : ["--bitmap=internal"]),
				...parts.map((p) => `/dev/${p}`),
			]);
			created = true;
			await this.settle(push);
			await this.waitFor(join(this.paths.dev, "md", params.name));
			const kernel = `/dev/${basename(await realpath(join(this.paths.dev, "md", params.name)))}`;
			const md = parseExport((await this.run(push, ["mdadm", "--detail", "--export", kernel], { quiet: true })).output);
			const uuid = md.MD_UUID ?? "";
			push(`\nCreating the ${params.filesystem} filesystem\n`);
			await this.run(
				push,
				params.filesystem === "xfs"
					? ["mkfs.xfs", "-f", "-L", label(params.name, "xfs"), kernel]
					: ["mkfs.ext4", "-F", "-m", "1", "-L", label(params.name, "ext4"), kernel],
				{ timeoutMs: 3_600_000 },
			);
			const fsUuid = (await this.run(push, ["blkid", "-s", "UUID", "-o", "value", kernel], { quiet: true })).output.trim();
			if (!/^[0-9a-fA-F-]{8,}$/.test(fsUuid)) throw new Error("The new filesystem has no UUID.");
			const brief = (await this.run(push, ["mdadm", "--detail", "--brief", kernel], { quiet: true })).output.split("\n").find((l) => l.startsWith("ARRAY"));
			if (!brief) throw new Error("mdadm did not describe the new array.");
			push(`\nMaking it permanent\n`);
			await mkdir(join(this.paths.root, params.mountPoint), { recursive: true });
			configured = true;
			const note = `${MARKER} ${params.name}`;
			await this.rewrite(
				join(this.paths.etc, "fstab"),
				(text) =>
					`${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}\nUUID=${fsUuid} ${params.mountPoint} ${params.filesystem} defaults,nofail,x-systemd.device-timeout=30s 0 2\n`,
				push,
			);
			await this.rewrite(this.mdadmConf(), (text) => `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}\n${brief}\n`, push);
			if (this.which("systemctl")) await this.run(push, ["systemctl", "daemon-reload"], { allowFail: true });
			await this.run(push, ["mount", params.mountPoint]);
			mounted = true;
			await this.updateInitramfs(push);
			push(
				`\nDone. ${kernel} is mounted at ${params.mountPoint}.${params.level === "raid0" ? "" : " Its first sync runs in the background; the array can be used meanwhile."}\n`,
			);
			return { device: kernel, name: params.name, uuid, level: params.level, filesystem: params.filesystem, mountPoint: params.mountPoint };
		} catch (err) {
			push(`\n${(err as Error).message}\nUndoing the changes. The disks held nothing before.\n`);
			const undo = async (cmd: string[]) => void (await this.run(push, cmd, { allowFail: true }).catch(() => {}));
			if (mounted) await undo(["umount", params.mountPoint]);
			if (configured) {
				const drop = (line: string) => line.includes(`${MARKER} ${params.name}`);
				const mine = (text: string) => {
					const lines = text.split("\n");
					return lines.filter((line, i) => !drop(line) && !(i > 0 && drop(lines[i - 1]!))).join("\n");
				};
				await this.rewrite(join(this.paths.etc, "fstab"), mine, push).catch(() => {});
				await this.rewrite(this.mdadmConf(), mine, push).catch(() => {});
			}
			if (created) {
				await undo(["mdadm", "--stop", `/dev/md/${params.name}`]);
				for (const part of parts) await undo(["mdadm", "--zero-superblock", `/dev/${part}`]);
			}
			for (const disk of touched) {
				await undo(["wipefs", "-a", `/dev/${disk}`]);
				await undo(["sgdisk", "--zap-all", `/dev/${disk}`]);
			}
			await this.settle(push).catch(() => {});
			throw err;
		}
	}

	async delete(params: DeleteArrayParams, push: Push): Promise<DeletedArray> {
		if (!/^md\d{1,4}$/.test(params.device)) throw new Error("Unknown array.");
		this.start(null);
		try {
			push("Checking the array again.\n");
			const array = (await this.arrays()).find((a) => a.device === `/dev/${params.device}`);
			if (!array) throw new Error(`/dev/${params.device} is gone.`);
			const seen = [...params.members].sort().join(",");
			if ([...array.members].sort().join(",") !== seen)
				throw new Error(`/dev/${params.device} is not the array that was picked: its members differ now. Open the page again.`);
			const use = arrayUse(await this.blockInfo(), params.device);
			if (!use) throw new Error(`No disk holds /dev/${params.device}.`);
			if (use.system) throw new Error(`/dev/${params.device} holds the running system, so it cannot be deleted here.`);
			if (use.layers.length > 0) throw new Error(`/dev/${params.device} has ${use.layers.join(", ")} on top. Remove those first.`);
			const kernel = `/dev/${params.device}`;
			const md = parseExport((await this.run(push, ["mdadm", "--detail", "--export", kernel], { quiet: true, allowFail: true })).output);
			const fsUuid = (await this.run(push, ["blkid", "-s", "UUID", "-o", "value", kernel], { quiet: true, allowFail: true })).output.trim();
			for (const mount of [...new Set(use.mounts)].sort((a, b) => b.length - a.length)) {
				const result = await this.run(push, ["umount", mount], { allowFail: true });
				if (result.code !== 0) throw new Error(`${mount} is in use. Stop the containers and programs that use it, then try again.`);
			}
			const fsLabel = (await this.run(push, ["blkid", "-s", "LABEL", "-o", "value", kernel], { quiet: true, allowFail: true })).output.trim();
			const sources = new Set([
				kernel,
				...(md.MD_DEVNAME ? [`/dev/md/${md.MD_DEVNAME}`] : []),
				...(fsUuid ? [`UUID=${fsUuid}`, `/dev/disk/by-uuid/${fsUuid}`] : []),
				...(fsLabel ? [`LABEL=${fsLabel}`, `/dev/disk/by-label/${fsLabel}`] : []),
			]);
			const mounts = new Set(use.mounts);
			/** Lines naming the array or a place it was mounted at. Left behind, a line without nofail would stop the next boot. */
			const ours = (line: string) => {
				const [source = "", mount = ""] = line.trim().split(/\s+/);
				return sources.has(source) || mounts.has(mount);
			};
			await this.rewrite(join(this.paths.etc, "fstab"), (text) => removeLines(text, ours), push);
			await this.run(push, ["mdadm", "--stop", kernel]);
			for (const member of use.members) {
				await this.run(push, ["mdadm", "--zero-superblock", `/dev/${member.device}`], { allowFail: true });
				await this.run(push, ["wipefs", "-a", `/dev/${member.device}`], { allowFail: true });
				if (member.soleUse && member.device !== member.disk) {
					await this.run(push, ["sgdisk", "--zap-all", `/dev/${member.disk}`], { allowFail: true });
					await this.run(push, ["wipefs", "-a", `/dev/${member.disk}`], { allowFail: true });
				}
			}
			const uuid = md.MD_UUID ? normalizeUuid(md.MD_UUID) : null;
			if (uuid) {
				await this.rewrite(
					this.mdadmConf(),
					(text) => removeLines(text, (line) => line.startsWith("ARRAY") && [...line.matchAll(/UUID=(\S+)/g)].some((m) => normalizeUuid(m[1]!) === uuid)),
					push,
				);
			}
			await this.updateInitramfs(push);
			await this.settle(push);
			push(`\nDone. ${kernel} is gone and its disks are free.\n`);
			return { device: kernel, uuid: md.MD_UUID ?? null };
		} finally {
			this.busy = false;
		}
	}

	/** The array as the person saw it: the same device with the same members. */
	private async sameArray(device: string, members: string[]): Promise<MdArray> {
		if (!/^md\d{1,4}$/.test(device)) throw new Error("Unknown array.");
		const array = (await this.arrays()).find((a) => a.device === `/dev/${device}`);
		if (!array) throw new Error(`/dev/${device} is gone.`);
		if ([...array.members].sort().join(",") !== [...members].sort().join(","))
			throw new Error(`/dev/${device} is not the array that was picked: its members differ now. Open the page again.`);
		return array;
	}

	/** A free disk that is still the one that was picked. */
	private freeDisk(info: BlockInfo, chosen: ChosenDisk | null | undefined): BlockDisk {
		if (!chosen || !/^[a-z][a-z0-9]{1,31}$/.test(chosen.name)) throw new Error("Pick a disk.");
		const disk = disksOf(info).find((d) => d.name === chosen.name);
		if (!disk) throw new Error(`/dev/${chosen.name} is gone.`);
		if (disk.serial !== chosen.serial || disk.sizeBytes !== chosen.sizeBytes)
			throw new Error(`/dev/${chosen.name} is not the disk that was picked: its serial or size differs now. Open the page again.`);
		if (disk.status !== "free") throw new Error(`/dev/${chosen.name} is ${disk.status === "system" ? "a system disk" : "in use"}: ${disk.reasons.join(", ")}.`);
		if (disk.readOnly) throw new Error(`/dev/${chosen.name} is read-only.`);
		return disk;
	}

	/**
	 * Gives a free disk the layout of a working member's disk and returns the device to add: the
	 * matching partition, or the whole disk when the members are whole disks.
	 */
	private async prepareLike(push: Push, info: BlockInfo, array: MdArray, disk: BlockDisk): Promise<string> {
		const md = array.device.slice(5);
		const use = arrayUse(info, md);
		const working = new Set((array.memberStates ?? []).filter((m) => m.state.includes("in_sync")).map((m) => m.name));
		const source =
			use?.members.find((m) => working.has(m.device)) ??
			use?.members.find((m) => !(array.memberStates ?? []).some((s) => s.name === m.device && s.state.includes("faulty")));
		if (!source) throw new Error("No working member to copy the layout from.");
		const sourceDisk = disksOf(info).find((d) => d.name === source.disk);
		const whole = source.device === source.disk;
		if (sourceDisk && disk.sizeBytes < minimumReplacement(sourceDisk.sizeBytes, whole))
			throw new Error(`/dev/${disk.name} is smaller than /dev/${source.disk}, so it cannot hold a member of ${array.device}.`);
		if (whole) {
			await this.run(push, ["wipefs", "-a", `/dev/${disk.name}`]);
			return disk.name;
		}
		if (!source.soleUse)
			throw new Error(
				`/dev/${source.disk} also holds partitions of other arrays or the system, so its layout is not copied from here. Partition /dev/${disk.name} by hand, then add it with mdadm.`,
			);
		const number = source.device.slice(source.disk.length).replace(/^p/, "");
		push(`\nPartitioning /dev/${disk.name} like /dev/${source.disk}\n`);
		await this.run(push, ["wipefs", "-a", `/dev/${disk.name}`]);
		await this.run(push, ["sgdisk", "--zap-all", `/dev/${disk.name}`]);
		await this.run(push, ["sgdisk", `--replicate=/dev/${disk.name}`, `/dev/${source.disk}`]);
		await this.run(push, ["sgdisk", "-G", `/dev/${disk.name}`]);
		await this.settle(push);
		const part = partitionOf(disk.name, number);
		await this.waitFor(join(this.paths.dev, part));
		await this.run(push, ["wipefs", "-a", `/dev/${part}`]);
		return part;
	}

	async member(params: MemberParams, push: Push): Promise<void> {
		if (!["replace", "add", "remove"].includes(params.action)) throw new Error("Unknown change.");
		this.start(null);
		let prepared: string | null = null;
		let added = false;
		try {
			push("Checking the array and disks again.\n");
			const array = await this.sameArray(params.device, params.members);
			if (array.level === "raid0" || array.level === "linear") throw new Error(`${array.level} has no redundancy, so its members cannot be changed.`);
			const kernel = array.device;
			const state = (name: string) => (array.memberStates ?? []).find((m) => m.name === name)?.state ?? "";
			const member = params.member ?? "";
			if (params.action !== "add" && !array.members.includes(member)) throw new Error(`${member || "That member"} is not part of ${kernel}.`);
			const info = await this.blockInfo();

			if (params.action === "remove") {
				const s = state(member);
				if (!s.includes("faulty") && !s.includes("spare"))
					throw new Error(`${member} is a working member. Only a faulty or spare member can be removed; replace a working one instead.`);
				await this.run(push, ["mdadm", kernel, "--remove", `/dev/${member}`]);
				if (existsSync(join(this.paths.dev, member))) {
					await this.run(push, ["mdadm", "--zero-superblock", `/dev/${member}`], { allowFail: true });
					await this.run(push, ["wipefs", "-a", `/dev/${member}`], { allowFail: true });
					const own = arrayUse(info, params.device)?.members.find((m) => m.device === member);
					if (own?.soleUse && own.device !== own.disk) {
						await this.run(push, ["sgdisk", "--zap-all", `/dev/${own.disk}`], { allowFail: true });
						await this.run(push, ["wipefs", "-a", `/dev/${own.disk}`], { allowFail: true });
					}
				}
				await this.settle(push);
				push(`\nDone. ${member} is out of ${kernel}.\n`);
				return;
			}

			const disk = this.freeDisk(info, params.disk);
			prepared = await this.prepareLike(push, info, array, disk);
			const degraded = (array.degraded ?? 0) > 0;
			if (params.action === "add") {
				await this.run(push, ["mdadm", kernel, "--add", `/dev/${prepared}`]);
				added = true;
				push(
					degraded
						? `\nDone. ${prepared} joined ${kernel} and the rebuild started. Its progress shows on the Storage tab.\n`
						: `\nDone. ${prepared} waits as a spare. When a member fails, ${kernel} rebuilds onto it on its own.\n`,
				);
				return;
			}
			if (state(member).includes("in_sync")) {
				await this.run(push, ["mdadm", kernel, "--add", `/dev/${prepared}`]);
				added = true;
				await this.run(push, ["mdadm", kernel, "--replace", `/dev/${member}`, "--with", `/dev/${prepared}`]);
				push(
					`\nDone. ${prepared} is being filled while ${member} keeps working, so ${kernel} stays redundant. When it finishes, ${member} is marked faulty: remove it then.\n`,
				);
				return;
			}
			if (array.members.includes(member)) await this.run(push, ["mdadm", kernel, "--remove", `/dev/${member}`]);
			await this.run(push, ["mdadm", kernel, "--add", `/dev/${prepared}`]);
			added = true;
			push(`\nDone. ${prepared} took the place of ${member} and the rebuild started. Its progress shows on the Storage tab.\n`);
		} catch (err) {
			if (prepared && !added && params.disk) {
				push(`\n${(err as Error).message}\nWiping /dev/${params.disk.name} again, because it held nothing before.\n`);
				await this.run(push, ["wipefs", "-a", `/dev/${params.disk.name}`], { allowFail: true }).catch(() => {});
				await this.run(push, ["sgdisk", "--zap-all", `/dev/${params.disk.name}`], { allowFail: true }).catch(() => {});
			}
			throw err;
		} finally {
			this.busy = false;
		}
	}

	/** Starts a check, which reads every block and counts mismatches, or stops a running one. Never touches a rebuild. */
	async check(device: string, action: CheckAction): Promise<void> {
		if (!this.isRoot()) throw new Error("The agent does not run as root, so it cannot start checks.");
		if (!/^md\d{1,4}$/.test(device)) throw new Error("Unknown array.");
		const array = (await this.arrays()).find((a) => a.device === `/dev/${device}`);
		if (!array) throw new Error(`/dev/${device} is gone.`);
		if (array.level === "raid0" || array.level === "linear") throw new Error(`${array.level} has no redundancy to check.`);
		if (action === "check" && array.syncAction !== "idle") throw new Error(`/dev/${device} is busy: ${array.syncAction}.`);
		if (action === "idle" && array.syncAction !== "check") throw new Error(`No check runs on /dev/${device}.`);
		await writeFile(join(this.paths.sys, "block", device, "md", "sync_action"), action);
	}

	/**
	 * Brings an existing array into use, as after a reinstall: assembles it when it is not running,
	 * mounts it unless it is mounted already, and adds what is missing to fstab and mdadm.conf.
	 * Nothing on the array changes.
	 */
	async import(params: ImportParams, push: Push): Promise<ImportedArray> {
		if (!isArrayUuid(params.uuid)) throw new Error("Unknown array.");
		this.start(null);
		try {
			const want = normalizeUuid(params.uuid);
			const find = async () => {
				for (const array of await this.arrays()) {
					const md = parseExport((await this.run(push, ["mdadm", "--detail", "--export", array.device], { quiet: true, allowFail: true })).output);
					if (md.MD_UUID && normalizeUuid(md.MD_UUID) === want) return { array, md };
				}
				return null;
			};
			let found = await find();
			if (!found) {
				push("\nAssembling the array\n");
				await this.run(push, ["mdadm", "--assemble", "--scan", `--uuid=${params.uuid}`]);
				await this.settle(push);
				found = await find();
				if (!found) throw new Error("mdadm assembled nothing with that UUID.");
			}
			const { array, md } = found;
			const kernel = array.device;
			const use = arrayUse(await this.blockInfo(), kernel.slice(5));
			if (use?.system) throw new Error(`${kernel} holds the running system, which is set up already.`);
			if (use && use.layers.length > 0) throw new Error(`${kernel} has ${use.layers.join(", ")} on top, which RabbitHop does not mount.`);
			const fs = parseBlkid((await this.run(push, ["blkid", "-o", "export", kernel], { quiet: true, allowFail: true })).output);
			if (!fs.TYPE || !fs.UUID) throw new Error(`${kernel} holds no filesystem RabbitHop can mount.`);
			if (!["ext2", "ext3", "ext4", "xfs", "btrfs", "f2fs"].includes(fs.TYPE)) throw new Error(`${kernel} holds ${fs.TYPE}, which RabbitHop does not mount.`);
			const mountedAt = use?.mounts[0] ?? null;
			const mountPoint = mountedAt ?? params.mountPoint;
			const fstabPath = join(this.paths.etc, "fstab");
			const fstab = await readFile(fstabPath, "utf8").catch(() => "");
			const sources = new Set([kernel, `UUID=${fs.UUID}`, `/dev/disk/by-uuid/${fs.UUID}`, ...(md.MD_DEVNAME ? [`/dev/md/${md.MD_DEVNAME}`] : [])]);
			const listed = inFstab(fstab, sources);
			if (!mountedAt) {
				const problem = mountPointProblem(mountPoint);
				if (problem) throw new Error(problem);
				if (!listed && fstabMounts(fstab).includes(mountPoint)) throw new Error(`${mountPoint} is already in /etc/fstab for something else.`);
				const folder = join(this.paths.root, mountPoint);
				const existing = await stat(folder).catch(() => null);
				if (existing && !existing.isDirectory()) throw new Error(`${mountPoint} exists and is not a folder.`);
				if (existing && (await readdir(folder)).length > 0) throw new Error(`${mountPoint} is not empty. Pick an empty or new folder.`);
			}
			const name = md.MD_DEVNAME ?? kernel.slice(5);
			const note = `${MARKER} ${name}`;
			let changed = false;
			if (!listed) {
				push("\nAdding it to /etc/fstab\n");
				await this.rewrite(
					fstabPath,
					(text) =>
						`${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}\nUUID=${fs.UUID} ${mountPoint} ${fs.TYPE} defaults,nofail,x-systemd.device-timeout=30s 0 2\n`,
					push,
				);
			}
			const conf = await readFile(this.mdadmConf(), "utf8").catch(() => "");
			if (!inMdadmConf(conf, md.MD_UUID!)) {
				const brief = (await this.run(push, ["mdadm", "--detail", "--brief", kernel], { quiet: true })).output.split("\n").find((l) => l.startsWith("ARRAY"));
				if (!brief) throw new Error("mdadm did not describe the array.");
				await this.rewrite(this.mdadmConf(), (text) => `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}\n${brief}\n`, push);
				changed = true;
			}
			if (this.which("systemctl")) await this.run(push, ["systemctl", "daemon-reload"], { allowFail: true });
			if (!mountedAt) {
				await mkdir(join(this.paths.root, mountPoint), { recursive: true });
				await this.run(push, ["mount", mountPoint]);
			}
			if (changed) await this.updateInitramfs(push);
			push(`\nDone. ${kernel} is mounted at ${mountPoint} and comes back after a reboot.\n`);
			return { device: kernel, name, uuid: md.MD_UUID!, level: md.MD_LEVEL ?? array.level, filesystem: fs.TYPE, mountPoint };
		} finally {
			this.busy = false;
		}
	}
}
