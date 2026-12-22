import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { BlockInfo } from "../src/agent/disks.ts";
import { CheckHistory } from "../src/agent/checks.ts";
import { inFstab, inMdadmConf, parseExamine } from "../src/agent/mdconf.ts";
import { describeArrays } from "../src/agent/storage.ts";
import { firstPartition, missingPackages, parseExport, partitionOf, RaidManager, removeLines } from "../src/agent/raid.ts";
import type { CommandResult } from "../src/agent/system.ts";
import type { MdArray } from "../src/shared/protocol.ts";
import {
	arrayNameProblem,
	createParams,
	createParamsProblem,
	diskCountProblem,
	diskOfMember,
	minimumReplacement,
	mountPointProblem,
	TAIL_RESERVE_BYTES,
	usableBytes,
	wastedBytes,
	type CreateArrayParams,
} from "../src/shared/raid.ts";

const TB = 4_000_787_030_016;

describe("rules", () => {
	test("usable space, disk counts and wasted space", () => {
		const each = TB - TAIL_RESERVE_BYTES;
		expect(usableBytes("raid1", [TB, TB])).toBe(each);
		expect(usableBytes("raid5", [TB, TB, TB, TB])).toBe(each * 3);
		expect(usableBytes("raid6", [TB, TB, TB, TB])).toBe(each * 2);
		expect(usableBytes("raid10", [TB, TB, TB, TB])).toBe(each * 2);
		expect(usableBytes("raid0", [TB, TB])).toBe(each * 2);
		expect(usableBytes("raid1", [TB, 2 * TB])).toBe(each);
		expect(wastedBytes([TB, 2 * TB, TB])).toBe(TB);
		expect(diskCountProblem("raid5", 2)).toContain("at least 3");
		expect(diskCountProblem("raid10", 5)).toContain("even");
		expect(diskCountProblem("raid6", 4)).toBeNull();
	});

	test("names and mount points", () => {
		expect(arrayNameProblem("tank")).toBeNull();
		expect(arrayNameProblem("Tank")).not.toBeNull();
		expect(arrayNameProblem("md0")).toContain("kernel");
		expect(arrayNameProblem("a b")).not.toBeNull();
		expect(mountPointProblem("/srv/tank")).toBeNull();
		expect(mountPointProblem("/var/lib/docker")).toBeNull();
		for (const bad of ["/", "/srv", "/var", "/home", "/boot", "/boot/x", "/etc/tank", "/usr/local/x", "relative", "/srv/../etc", "/srv/a b", "/srv/tank/"])
			expect(mountPointProblem(bad)).not.toBeNull();
	});

	test("untrusted parameters are coerced, then checked", () => {
		const params = createParams({
			name: "tank",
			level: "raid1",
			filesystem: "ext4",
			mountPoint: "/srv/tank",
			disks: [{ name: "sda", sizeBytes: "x" }, "junk"],
		});
		expect(params.disks).toEqual([
			{ name: "sda", serial: null, sizeBytes: -1 },
			{ name: "", serial: null, sizeBytes: -1 },
		]);
		expect(createParamsProblem(params)).toBe("Unknown disk.");
		expect(createParamsProblem({ ...params, disks: [params.disks[0]!, params.disks[0]!] })).toBe("A disk was picked twice.");
	});
});

describe("config files", () => {
	test("removes matching lines with the RabbitHop comment above them, and nothing else", () => {
		const fstab = [
			"# /etc/fstab",
			"UUID=root / ext4 defaults 0 1",
			"# RabbitHop array tank",
			"UUID=abc /srv/tank ext4 defaults,nofail 0 2",
			"# keep this comment",
			"UUID=abc-backup /mnt/other ext4 defaults 0 2",
			"",
		].join("\n");
		expect(removeLines(fstab, (line) => line.startsWith("UUID=abc "))).toBe(
			["# /etc/fstab", "UUID=root / ext4 defaults 0 1", "# keep this comment", "UUID=abc-backup /mnt/other ext4 defaults 0 2", ""].join("\n"),
		);
		expect(parseExport("MD_LEVEL=raid1\nMD_UUID=a:b:c:d\nMD_DEVNAME=tank\nnoise")).toEqual({ MD_LEVEL: "raid1", MD_UUID: "a:b:c:d", MD_DEVNAME: "tank" });
		expect(firstPartition("sda")).toBe("sda1");
		expect(firstPartition("nvme0n1")).toBe("nvme0n1p1");
	});

	test("lists packages to install", () => {
		expect(missingPackages("ext4", (name) => (name === "mdadm" ? null : `/usr/sbin/${name}`))).toEqual(["mdadm"]);
		expect(missingPackages("xfs", (name) => (name === "mkfs.xfs" || name === "sgdisk" ? null : `/usr/sbin/${name}`))).toEqual(["gdisk", "xfsprogs"]);
	});
});

const disk = (name: string, serial: string, extra: Record<string, unknown> = {}) => ({
	name,
	kname: name,
	type: "disk",
	size: TB,
	serial,
	tran: "sata",
	...extra,
});

/** A host with a system NVMe disk and SATA disks, every command recorded. Commands that change disks only touch files in a scratch folder. */
class FakeHost {
	readonly dir = mkdtempSync(join(tmpdir(), "dm-raid-"));
	readonly paths = { etc: join(this.dir, "etc"), dev: join(this.dir, "dev"), root: join(this.dir, "root"), sys: join(this.dir, "sys") };
	readonly commands: string[] = [];
	readonly failing = new Map<string, CommandResult>();
	root = true;
	lsblk: unknown[] = [
		disk("nvme0n1", "SYS", { tran: "nvme", children: [{ name: "nvme0n1p1", kname: "nvme0n1p1", type: "part", size: 1, fstype: "ext4" }] }),
		disk("sda", "WD-A"),
		disk("sdb", "WD-B"),
		disk("sdc", "WD-C", { fstype: "ext4" }),
	];
	mounts = new Map<string, string[]>([["nvme0n1p1", ["/"]]]);
	arrays: MdArray[] = [];
	/** What mdadm --assemble brings up. */
	assembled: MdArray[] = [];

	constructor() {
		for (const dir of [this.paths.etc, join(this.paths.etc, "mdadm"), this.paths.dev, this.paths.root, join(this.paths.sys, "block", "md127", "md")])
			mkdirSync(dir, { recursive: true });
		writeFileSync(join(this.paths.etc, "fstab"), "UUID=root / ext4 defaults 0 1\n");
	}

	info = async (): Promise<BlockInfo> => ({ lsblk: JSON.stringify({ blockdevices: this.lsblk }), mounts: this.mounts, swaps: new Set(), byId: new Map() });

	exec = async (cmd: string[]): Promise<CommandResult> => {
		const line = cmd.join(" ");
		this.commands.push(line);
		for (const [prefix, result] of this.failing) if (line.startsWith(prefix)) return result;
		if (cmd[0] === "sgdisk" && cmd[1] === "-n") writeFileSync(join(this.paths.dev, firstPartition(basename(cmd.at(-1)!))), "");
		if (cmd[0] === "sgdisk" && cmd[1]?.startsWith("--replicate=")) writeFileSync(join(this.paths.dev, firstPartition(basename(cmd[1].split("=")[1]!))), "");
		if (cmd[0] === "mdadm" && cmd[1] === "--create") {
			mkdirSync(join(this.paths.dev, "md"), { recursive: true });
			writeFileSync(join(this.paths.dev, "md127"), "");
			symlinkSync("../md127", join(this.paths.dev, "md", basename(cmd[2]!)));
		}
		if (line.startsWith("mdadm --detail --export")) return { code: 0, output: "MD_LEVEL=raid1\nMD_UUID=aaaa1111:bbbb2222:cccc3333:dddd4444\nMD_DEVNAME=tank" };
		if (line.startsWith("mdadm --detail --brief"))
			return { code: 0, output: "ARRAY /dev/md/tank metadata=1.2 UUID=aaaa1111:bbbb2222:cccc3333:dddd4444 name=nas:tank" };
		if (line.startsWith("blkid -s UUID")) return { code: 0, output: "f1e2d3c4-0000-1111-2222-333344445555" };
		if (line.startsWith("blkid -s LABEL")) return { code: 0, output: "tank" };
		if (line.startsWith("blkid -o export")) return { code: 0, output: "DEVNAME=/dev/md127\nUUID=f1e2d3c4-0000-1111-2222-333344445555\nTYPE=ext4" };
		if (line.startsWith("mdadm --assemble")) this.arrays = this.assembled;
		return { code: 0, output: "" };
	};

	manager(): RaidManager {
		return new RaidManager(
			this.exec,
			this.info,
			async () => this.arrays,
			this.paths,
			(name) => `/usr/sbin/${name}`,
			() => this.root,
			1,
		);
	}

	read(path: string): string {
		return readFileSync(join(this.paths.etc, path), "utf8");
	}

	/** Commands that change a disk, to prove a refused request changed nothing. */
	changes(): string[] {
		return this.commands.filter((c) => /^(wipefs|sgdisk|mdadm (--(create|stop|zero)|\/dev\/)|mkfs|mount|umount)/.test(c));
	}
}

const hosts: FakeHost[] = [];
afterEach(() => {
	for (const host of hosts.splice(0)) rmSync(host.dir, { recursive: true, force: true });
});
function fakeHost(): FakeHost {
	const host = new FakeHost();
	hosts.push(host);
	return host;
}

const request = (extra: Partial<CreateArrayParams> = {}): CreateArrayParams => ({
	name: "tank",
	level: "raid1",
	filesystem: "ext4",
	mountPoint: "/srv/tank",
	disks: [
		{ name: "sda", serial: "WD-A", sizeBytes: TB },
		{ name: "sdb", serial: "WD-B", sizeBytes: TB },
	],
	...extra,
});

describe("create", () => {
	test("partitions, creates, formats and mounts the array for good", async () => {
		const host = fakeHost();
		let output = "";
		const made = await host.manager().create(request(), (text) => (output += text));
		expect(made).toEqual({
			device: "/dev/md127",
			name: "tank",
			uuid: "aaaa1111:bbbb2222:cccc3333:dddd4444",
			level: "raid1",
			filesystem: "ext4",
			mountPoint: "/srv/tank",
		});
		expect(host.changes()).toEqual([
			"wipefs -a /dev/sda",
			"sgdisk --zap-all /dev/sda",
			"sgdisk -n 1:0:-100M -t 1:FD00 -c 1:dm-tank /dev/sda",
			"wipefs -a /dev/sdb",
			"sgdisk --zap-all /dev/sdb",
			"sgdisk -n 1:0:-100M -t 1:FD00 -c 1:dm-tank /dev/sdb",
			"wipefs -a /dev/sda1",
			"wipefs -a /dev/sdb1",
			"mdadm --create /dev/md/tank --run --level=1 --raid-devices=2 --metadata=1.2 --name=tank --bitmap=internal /dev/sda1 /dev/sdb1",
			"mkfs.ext4 -F -m 1 -L tank /dev/md127",
			"mount /srv/tank",
		]);
		expect(host.commands).toContain("update-initramfs -u");
		expect(host.read("fstab")).toBe(
			"UUID=root / ext4 defaults 0 1\n# RabbitHop array tank\nUUID=f1e2d3c4-0000-1111-2222-333344445555 /srv/tank ext4 defaults,nofail,x-systemd.device-timeout=30s 0 2\n",
		);
		expect(host.read("fstab.rabbithop-backup")).toBe("UUID=root / ext4 defaults 0 1\n");
		expect(host.read("mdadm/mdadm.conf")).toBe(
			"# RabbitHop array tank\nARRAY /dev/md/tank metadata=1.2 UUID=aaaa1111:bbbb2222:cccc3333:dddd4444 name=nas:tank\n",
		);
		expect(existsSync(join(host.paths.root, "srv", "tank"))).toBe(true);
		expect(output).toContain("Done. /dev/md127 is mounted at /srv/tank.");
	});

	test("RAID 0 gets no bitmap and XFS its own command", async () => {
		const host = fakeHost();
		await host.manager().create(request({ level: "raid0", filesystem: "xfs", name: "scratch", mountPoint: "/srv/scratch" }), () => {});
		expect(host.changes()).toContain("mdadm --create /dev/md/scratch --run --level=0 --raid-devices=2 --metadata=1.2 --name=scratch /dev/sda1 /dev/sdb1");
		expect(host.changes()).toContain("mkfs.xfs -f -L scratch /dev/md127");
	});

	test("refuses system disks, disks in use, a swapped disk, a full folder and a taken name, before changing anything", async () => {
		const cases: [string, (host: FakeHost) => CreateArrayParams][] = [
			["/dev/nvme0n1 is a system disk: holds /.", () => request({ disks: [{ name: "nvme0n1", serial: "SYS", sizeBytes: TB }, request().disks[0]!] })],
			["/dev/sdc is in use: ext4 filesystem.", () => request({ disks: [{ name: "sdc", serial: "WD-C", sizeBytes: TB }, request().disks[0]!] })],
			["/dev/sdb is not the disk that was picked", () => request({ disks: [request().disks[0]!, { name: "sdb", serial: "OTHER", sizeBytes: TB }] })],
			["/dev/sdz is gone.", () => request({ disks: [request().disks[0]!, { name: "sdz", serial: null, sizeBytes: TB }] })],
			[
				"/srv/tank is not empty.",
				(host) => {
					mkdirSync(join(host.paths.root, "srv", "tank"), { recursive: true });
					writeFileSync(join(host.paths.root, "srv", "tank", "data"), "x");
					return request();
				},
			],
			[
				"An array named tank already exists.",
				(host) => {
					mkdirSync(join(host.paths.dev, "md"), { recursive: true });
					writeFileSync(join(host.paths.dev, "md", "tank"), "");
					return request();
				},
			],
			[
				"Something is already mounted at /srv/tank.",
				(host) => {
					host.mounts.set("sdc", ["/srv/tank"]);
					return request();
				},
			],
			["Pick a folder of its own", () => request({ mountPoint: "/etc" })],
		];
		for (const [message, make] of cases) {
			const host = fakeHost();
			const params = make(host);
			await expect(host.manager().create(params, () => {})).rejects.toThrow(message);
			expect(host.changes()).toEqual([]);
		}
		const notRoot = fakeHost();
		notRoot.root = false;
		await expect(notRoot.manager().create(request(), () => {})).rejects.toThrow("does not run as root");
	});

	test("undoes everything when a step fails, because the disks were empty before", async () => {
		const host = fakeHost();
		host.failing.set("mkfs.ext4", { code: 1, output: "mkfs.ext4: no space" });
		let output = "";
		await expect(host.manager().create(request(), (text) => (output += text))).rejects.toThrow("mkfs.ext4 failed");
		const changes = host.changes();
		expect(changes.slice(changes.indexOf("mkfs.ext4 -F -m 1 -L tank /dev/md127") + 1)).toEqual([
			"mdadm --stop /dev/md/tank",
			"mdadm --zero-superblock /dev/sda1",
			"mdadm --zero-superblock /dev/sdb1",
			"wipefs -a /dev/sda",
			"sgdisk --zap-all /dev/sda",
			"wipefs -a /dev/sdb",
			"sgdisk --zap-all /dev/sdb",
		]);
		expect(host.read("fstab")).toBe("UUID=root / ext4 defaults 0 1\n");
		expect(output).toContain("Undoing the changes");
	});

	test("one operation at a time", async () => {
		const host = fakeHost();
		const manager = host.manager();
		const first = manager.create(request(), () => {});
		expect(manager.status().busy).toBe(true);
		await expect(manager.create(request({ name: "other", mountPoint: "/srv/other" }), () => {})).rejects.toThrow("Another disk operation");
		await first;
		expect(manager.status().busy).toBe(false);
	});
});

describe("delete", () => {
	const array: MdArray = {
		device: "/dev/md127",
		level: "raid1",
		state: "clean",
		raidDisks: 2,
		degraded: 0,
		syncAction: "idle",
		members: ["sda1", "sdb1"],
		name: "tank",
	};
	const md = { name: "md127", kname: "md127", type: "raid1", size: TB, fstype: "ext4" };
	const withArray = (host: FakeHost, mount = "/srv/tank") => {
		host.lsblk = [
			host.lsblk[0],
			disk("sda", "WD-A", { children: [{ name: "sda1", kname: "sda1", type: "part", size: TB, children: [md] }] }),
			disk("sdb", "WD-B", {
				children: [
					{ name: "sdb1", kname: "sdb1", type: "part", size: TB, children: [md] },
					{ name: "sdb2", kname: "sdb2", type: "part", size: 1 },
				],
			}),
		];
		host.mounts.set("md127", [mount]);
		host.arrays = [array];
		writeFileSync(
			join(host.paths.etc, "fstab"),
			"UUID=root / ext4 defaults 0 1\n# RabbitHop array tank\nUUID=f1e2d3c4-0000-1111-2222-333344445555 /srv/tank ext4 defaults,nofail 0 2\nLABEL=tank /srv/tank ext4 defaults 0 2\n",
		);
		writeFileSync(
			join(host.paths.etc, "mdadm", "mdadm.conf"),
			"HOMEHOST <system>\nARRAY /dev/md/0 metadata=1.2 UUID=11111111:22222222:33333333:44444444\n# RabbitHop array tank\nARRAY /dev/md/tank metadata=1.2 UUID=aaaa1111:bbbb2222:cccc3333:dddd4444 name=nas:tank\n",
		);
	};

	test("unmounts, stops and wipes the array and frees its disks", async () => {
		const host = fakeHost();
		withArray(host);
		const result = await host.manager().delete({ device: "md127", members: ["sdb1", "sda1"] }, () => {});
		expect(result).toEqual({ device: "/dev/md127", uuid: "aaaa1111:bbbb2222:cccc3333:dddd4444" });
		expect(host.changes()).toEqual([
			"umount /srv/tank",
			"mdadm --stop /dev/md127",
			"mdadm --zero-superblock /dev/sda1",
			"wipefs -a /dev/sda1",
			"sgdisk --zap-all /dev/sda",
			"wipefs -a /dev/sda",
			"mdadm --zero-superblock /dev/sdb1",
			"wipefs -a /dev/sdb1",
		]);
		expect(host.read("fstab")).toBe("UUID=root / ext4 defaults 0 1\n");
		expect(host.read("mdadm/mdadm.conf")).toBe("HOMEHOST <system>\nARRAY /dev/md/0 metadata=1.2 UUID=11111111:22222222:33333333:44444444\n");
	});

	test("refuses the system's array, a changed array and a busy mount", async () => {
		const system = fakeHost();
		withArray(system, "/");
		await expect(system.manager().delete({ device: "md127", members: ["sda1", "sdb1"] }, () => {})).rejects.toThrow("holds the running system");
		expect(system.changes()).toEqual([]);

		const changed = fakeHost();
		withArray(changed);
		await expect(changed.manager().delete({ device: "md127", members: ["sda1", "sdc1"] }, () => {})).rejects.toThrow("members differ");
		expect(changed.changes()).toEqual([]);

		const busy = fakeHost();
		withArray(busy);
		busy.failing.set("umount", { code: 32, output: "umount: /srv/tank: target is busy." });
		await expect(busy.manager().delete({ device: "md127", members: ["sda1", "sdb1"] }, () => {})).rejects.toThrow("/srv/tank is in use");
		expect(busy.changes()).toEqual(["umount /srv/tank"]);
		expect(busy.read("fstab")).toContain("/srv/tank");
	});
});

describe("members", () => {
	const md = { name: "md127", kname: "md127", type: "raid1", size: TB, fstype: "ext4" };
	const member = (diskName: string, serial: string) =>
		disk(diskName, serial, { children: [{ name: `${diskName}1`, kname: `${diskName}1`, type: "part", size: TB, children: [md] }] });
	const array = (states: [string, string, number | null][], degraded = 0): MdArray => ({
		device: "/dev/md127",
		level: "raid1",
		state: "clean",
		raidDisks: 2,
		degraded,
		syncAction: "idle",
		members: states.map(([name]) => name),
		name: "tank",
		memberStates: states.map(([name, state, slot]) => ({ name, state, slot })),
	});
	const setup = (states: [string, string, number | null][], degraded = 0) => {
		const host = fakeHost();
		host.lsblk = [host.lsblk[0], member("sda", "WD-A"), member("sdb", "WD-B"), disk("sdc", "WD-C"), disk("sdd", "WD-D", { size: TB / 2 })];
		host.arrays = [array(states, degraded)];
		for (const [name] of states) writeFileSync(join(host.paths.dev, name), "");
		return host;
	};
	const newDisk = { name: "sdc", serial: "WD-C", sizeBytes: TB };

	test("replaces a working member while it keeps working", async () => {
		const host = setup([
			["sda1", "in_sync", 0],
			["sdb1", "in_sync", 1],
		]);
		let output = "";
		await host.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "replace", member: "sdb1", disk: newDisk }, (t) => (output += t));
		expect(host.changes()).toEqual([
			"wipefs -a /dev/sdc",
			"sgdisk --zap-all /dev/sdc",
			"sgdisk --replicate=/dev/sdc /dev/sda",
			"sgdisk -G /dev/sdc",
			"wipefs -a /dev/sdc1",
			"mdadm /dev/md127 --add /dev/sdc1",
			"mdadm /dev/md127 --replace /dev/sdb1 --with /dev/sdc1",
		]);
		expect(output).toContain("stays redundant");
	});

	test("takes a faulty member out and rebuilds onto the new disk", async () => {
		const host = setup(
			[
				["sda1", "in_sync", 0],
				["sdb1", "faulty", 1],
			],
			1,
		);
		await host.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "replace", member: "sdb1", disk: newDisk }, () => {});
		expect(host.changes().slice(-2)).toEqual(["mdadm /dev/md127 --remove /dev/sdb1", "mdadm /dev/md127 --add /dev/sdc1"]);
		expect(host.changes()).toContain("sgdisk --replicate=/dev/sdc /dev/sda");
	});

	test("adds a spare, and removes a faulty member and frees its disk", async () => {
		const add = setup([
			["sda1", "in_sync", 0],
			["sdb1", "in_sync", 1],
		]);
		let output = "";
		await add.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "add", disk: newDisk }, (t) => (output += t));
		expect(add.changes().at(-1)).toBe("mdadm /dev/md127 --add /dev/sdc1");
		expect(output).toContain("waits as a spare");

		const remove = setup([
			["sda1", "in_sync", 0],
			["sdb1", "faulty", 1],
		]);
		await remove.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "remove", member: "sdb1" }, () => {});
		expect(remove.changes()).toEqual([
			"mdadm /dev/md127 --remove /dev/sdb1",
			"mdadm --zero-superblock /dev/sdb1",
			"wipefs -a /dev/sdb1",
			"sgdisk --zap-all /dev/sdb",
			"wipefs -a /dev/sdb",
		]);
	});

	test("refuses to remove a working member, a disk too small, RAID 0 and a source disk shared with others", async () => {
		const states: [string, string, number | null][] = [
			["sda1", "in_sync", 0],
			["sdb1", "in_sync", 1],
		];
		const working = setup(states);
		await expect(working.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "remove", member: "sdb1" }, () => {})).rejects.toThrow(
			"working member",
		);
		expect(working.changes()).toEqual([]);

		const small = setup(states);
		await expect(
			small.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "add", disk: { name: "sdd", serial: "WD-D", sizeBytes: TB / 2 } }, () => {}),
		).rejects.toThrow("smaller than /dev/sda");
		expect(small.changes()).toEqual([]);

		const striped = setup(states);
		striped.arrays = [{ ...striped.arrays[0]!, level: "raid0" }];
		await expect(striped.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "add", disk: newDisk }, () => {})).rejects.toThrow(
			"no redundancy",
		);

		const shared = setup(states);
		shared.lsblk = [
			shared.lsblk[0],
			disk("sda", "WD-A", {
				children: [
					{ name: "sda1", kname: "sda1", type: "part", size: TB, children: [md] },
					{ name: "sda2", kname: "sda2", type: "part", size: 1 },
				],
			}),
			disk("sdb", "WD-B", {
				children: [
					{ name: "sdb1", kname: "sdb1", type: "part", size: TB, children: [md] },
					{ name: "sdb2", kname: "sdb2", type: "part", size: 1 },
				],
			}),
			disk("sdc", "WD-C"),
		];
		await expect(shared.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "add", disk: newDisk }, () => {})).rejects.toThrow(
			"also holds partitions",
		);
		expect(shared.changes()).toEqual([]);
	});

	test("wipes the new disk again when it could not join", async () => {
		const host = setup([
			["sda1", "in_sync", 0],
			["sdb1", "in_sync", 1],
		]);
		host.failing.set("mdadm /dev/md127 --add", { code: 1, output: "mdadm: add new device failed" });
		await expect(host.manager().member({ device: "md127", members: ["sda1", "sdb1"], action: "add", disk: newDisk }, () => {})).rejects.toThrow("mdadm failed");
		expect(host.changes().slice(-2)).toEqual(["wipefs -a /dev/sdc", "sgdisk --zap-all /dev/sdc"]);
	});

	test("starts and stops checks, never a rebuild", async () => {
		const host = setup([
			["sda1", "in_sync", 0],
			["sdb1", "in_sync", 1],
		]);
		const file = join(host.paths.sys, "block", "md127", "md", "sync_action");
		await host.manager().check("md127", "check");
		expect(readFileSync(file, "utf8")).toBe("check");
		await expect(host.manager().check("md127", "idle")).rejects.toThrow("No check runs");
		host.arrays = [{ ...host.arrays[0]!, syncAction: "recover" }];
		await expect(host.manager().check("md127", "check")).rejects.toThrow("busy: recover");
		await expect(host.manager().check("md127", "idle")).rejects.toThrow("No check runs");
		host.arrays = [{ ...host.arrays[0]!, syncAction: "check" }];
		await host.manager().check("md127", "idle");
		expect(readFileSync(file, "utf8")).toBe("idle");
	});

	test("helpers for members", () => {
		expect(diskOfMember("sdb1", ["sda", "sdb", "sdb1x"])).toBe("sdb");
		expect(diskOfMember("nvme0n1p2", ["nvme0n1", "nvme1n1"])).toBe("nvme0n1");
		expect(diskOfMember("sdc", ["sdc"])).toBe("sdc");
		expect(diskOfMember("sdz1", ["sda"])).toBeNull();
		expect(partitionOf("nvme0n1", "3")).toBe("nvme0n1p3");
		expect(partitionOf("sdb", "2")).toBe("sdb2");
		expect(minimumReplacement(TB, true)).toBe(TB);
		expect(minimumReplacement(TB, false)).toBeLessThan(TB);
	});
});

describe("check history", () => {
	test("notes a finished check, whoever started it, and keeps it across restarts", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dm-checks-"));
		try {
			const file = join(dir, "raid-checks.json");
			let now = 1000;
			const base: MdArray = { device: "/dev/md127", level: "raid1", state: "clean", raidDisks: 2, degraded: 0, syncAction: "check", members: [], name: "tank" };
			const history = new CheckHistory(file, () => now);
			const running = [{ ...base }];
			await history.observe([], running);
			expect(running[0]!.lastCheck).toBeNull();
			now = 5000;
			const done = [{ ...base, syncAction: "idle", mismatches: 0 }];
			await history.observe(running, done);
			expect(done[0]!.lastCheck).toEqual({ at: 5000, mismatches: 0 });
			const later = [{ ...base, device: "/dev/md126", syncAction: "idle" }];
			await new CheckHistory(file).observe([], later);
			expect(later[0]!.lastCheck).toEqual({ at: 5000, mismatches: 0 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("import", () => {
	const UUID = "aaaa1111:bbbb2222:cccc3333:dddd4444";
	const running: MdArray = {
		device: "/dev/md127",
		level: "raid1",
		state: "clean",
		raidDisks: 2,
		degraded: 0,
		syncAction: "idle",
		members: ["sda1", "sdb1"],
		name: "tank",
	};
	const md = { name: "md127", kname: "md127", type: "raid1", size: TB, fstype: "ext4" };
	const withMembers = (host: FakeHost) => {
		host.lsblk = [
			host.lsblk[0],
			disk("sda", "WD-A", { children: [{ name: "sda1", kname: "sda1", type: "part", size: TB, children: [md] }] }),
			disk("sdb", "WD-B", { children: [{ name: "sdb1", kname: "sdb1", type: "part", size: TB, children: [md] }] }),
		];
	};

	test("assembles an array that is not running, mounts it and makes it permanent", async () => {
		const host = fakeHost();
		withMembers(host);
		host.assembled = [running];
		const imported = await host.manager().import({ uuid: UUID, mountPoint: "/srv/tank" }, () => {});
		expect(imported).toEqual({ device: "/dev/md127", name: "tank", uuid: UUID, level: "raid1", filesystem: "ext4", mountPoint: "/srv/tank" });
		expect(host.changes()).toEqual(["mount /srv/tank"]);
		expect(host.commands).toContain(`mdadm --assemble --scan --uuid=${UUID}`);
		expect(host.read("fstab")).toContain("UUID=f1e2d3c4-0000-1111-2222-333344445555 /srv/tank ext4 defaults,nofail");
		expect(host.read("mdadm/mdadm.conf")).toContain(`ARRAY /dev/md/tank metadata=1.2 UUID=${UUID}`);
	});

	test("keeps a mounted array where it is and only adds what is missing", async () => {
		const host = fakeHost();
		withMembers(host);
		host.arrays = [running];
		host.mounts.set("md127", ["/data"]);
		writeFileSync(join(host.paths.etc, "mdadm", "mdadm.conf"), `ARRAY /dev/md/tank metadata=1.2 UUID=${UUID}\n`);
		const imported = await host.manager().import({ uuid: UUID, mountPoint: "/srv/ignored" }, () => {});
		expect(imported.mountPoint).toBe("/data");
		expect(host.changes()).toEqual([]);
		expect(host.read("fstab")).toContain("UUID=f1e2d3c4-0000-1111-2222-333344445555 /data ext4");
		expect(host.read("mdadm/mdadm.conf")).toBe(`ARRAY /dev/md/tank metadata=1.2 UUID=${UUID}\n`);
		expect(host.commands).not.toContain("update-initramfs -u");
	});

	test("refuses the system's array, an array without a filesystem and a full folder", async () => {
		const system = fakeHost();
		withMembers(system);
		system.arrays = [running];
		system.mounts.set("md127", ["/"]);
		await expect(system.manager().import({ uuid: UUID, mountPoint: "/srv/tank" }, () => {})).rejects.toThrow("running system");

		const empty = fakeHost();
		withMembers(empty);
		empty.arrays = [running];
		empty.failing.set("blkid -o export", { code: 2, output: "" });
		await expect(empty.manager().import({ uuid: UUID, mountPoint: "/srv/tank" }, () => {})).rejects.toThrow("no filesystem");

		const full = fakeHost();
		withMembers(full);
		full.arrays = [running];
		mkdirSync(join(full.paths.root, "srv", "tank"), { recursive: true });
		writeFileSync(join(full.paths.root, "srv", "tank", "x"), "");
		await expect(full.manager().import({ uuid: UUID, mountPoint: "/srv/tank" }, () => {})).rejects.toThrow("not empty");
		for (const host of [system, empty, full]) expect(host.changes()).toEqual([]);
		await expect(
			fakeHost()
				.manager()
				.import({ uuid: "nope", mountPoint: "/srv/tank" }, () => {}),
		).rejects.toThrow("Unknown array");
	});

	test("reads examine output and finds arrays in the config files", () => {
		const examined = parseExamine(
			`ARRAY /dev/md/tank  level=raid1 metadata=1.2 num-devices=2 UUID=${UUID} name=nas:tank\n   devices=/dev/sdb1,/dev/sdc1\nARRAY /dev/md/0 level=raid1 UUID=11111111:22222222:33333333:44444444\n`,
		);
		expect(examined).toEqual([
			{ uuid: UUID, name: "tank", level: "raid1", devices: ["sdb1", "sdc1"] },
			{ uuid: "11111111:22222222:33333333:44444444", name: null, level: "raid1", devices: [] },
		]);
		expect(inMdadmConf(`# c\nARRAY /dev/md/tank UUID=${UUID.toUpperCase()}\n`, UUID)).toBe(true);
		expect(inMdadmConf(`# ARRAY /dev/md/tank UUID=${UUID}\n`, UUID)).toBe(false);
		expect(inFstab("# UUID=x /a ext4\nUUID=y /b ext4 defaults 0 2\n", new Set(["UUID=y"]))).toBe(true);
		expect(inFstab("# UUID=x /a ext4\n", new Set(["UUID=x"]))).toBe(false);
	});

	test("tells which arrays would not come back after a reboot, and finds arrays that are not running", async () => {
		const host = fakeHost();
		writeFileSync(join(host.paths.etc, "fstab"), "UUID=f1e2d3c4-0000-1111-2222-333344445555 /srv/tank ext4 defaults 0 2\n");
		const arrays: MdArray[] = [{ ...running }];
		const exec = async (cmd: string[]) => {
			const line = cmd.join(" ");
			if (line.startsWith("mdadm --examine"))
				return { code: 0, output: `ARRAY /dev/md/old level=raid5 UUID=99999999:88888888:77777777:66666666 name=nas:old\n   devices=/dev/sdc1` };
			return host.exec(cmd);
		};
		const dormant = await describeArrays(exec, host.paths.etc)(arrays, [
			{
				name: "sdc",
				path: "/dev/sdc",
				byId: null,
				sizeBytes: TB,
				model: null,
				serial: null,
				transport: "sata",
				rotational: true,
				removable: false,
				readOnly: false,
				status: "in-use",
				reasons: ["RAID member, array not running"],
			},
		]);
		expect(arrays[0]).toMatchObject({ uuid: UUID, filesystem: "ext4", persistent: { mdadmConf: false, fstab: true } });
		expect(dormant).toEqual([{ uuid: "99999999:88888888:77777777:66666666", name: "old", level: "raid5", devices: ["sdc1"] }]);
		const quiet = await describeArrays(async (cmd) => {
			if (cmd.join(" ").startsWith("mdadm --examine")) throw new Error("not expected");
			return host.exec(cmd);
		}, host.paths.etc)([{ ...running }], []);
		expect(quiet).toEqual([]);
	});
});
