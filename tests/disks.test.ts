import { expect, test } from "bun:test";
import { mountsByKernelName, parseDisks, pickById, swapKernelNames } from "../src/agent/disks.ts";

const part = (name: string, extra: Record<string, unknown> = {}) => ({ name, kname: name, type: "part", size: 1000, ...extra });

/** Two NVMe drives mirrored by the Debian installer, a mix of SATA disks, a USB stick and devices that are not disks. */
const lsblk = JSON.stringify({
	blockdevices: [
		{ name: "loop0", kname: "loop0", type: "loop", size: 1000, fstype: "squashfs" },
		{ name: "zram0", kname: "zram0", type: "disk", size: 1000, fstype: "swap" },
		{ name: "sr0", kname: "sr0", type: "rom", size: 1000 },
		...["nvme0n1", "nvme1n1"].map((disk) => ({
			name: disk,
			kname: disk,
			type: "disk",
			size: "1000204886016",
			model: "Samsung SSD 9100 PRO 1TB",
			serial: `S${disk}`,
			tran: "nvme",
			rota: "0",
			rm: "0",
			ro: "0",
			children: [
				part(`${disk}p1`, { fstype: "vfat" }),
				part(`${disk}p2`, { fstype: "linux_raid_member", children: [{ name: "md0", kname: "md0", type: "raid1", size: 900, fstype: "ext4" }] }),
				part(`${disk}p3`, {
					fstype: "linux_raid_member",
					children: [
						{
							name: "md1",
							kname: "md1",
							type: "raid1",
							size: 900,
							fstype: "LVM2_member",
							children: [
								{ name: "vg-root", kname: "dm-0", type: "lvm", size: 800, fstype: "ext4" },
								{ name: "vg-swap", kname: "dm-1", type: "lvm", size: 100, fstype: "swap" },
							],
						},
					],
				}),
			],
		})),
		{ name: "sda", kname: "sda", type: "disk", size: 4000787030016, model: "WDC WD40EFRX", serial: "WD-1", tran: "sata", rota: true, rm: false, ro: false },
		{
			name: "sdb",
			kname: "sdb",
			type: "disk",
			size: 4000787030016,
			model: "WDC WD40EFRX",
			serial: "WD-2",
			tran: "sata",
			rota: true,
			fstype: "linux_raid_member",
		},
		{ name: "sdc", kname: "sdc", type: "disk", size: 2000398934016, tran: "sata", rota: true, children: [part("sdc1", { fstype: "ext4" })] },
		{ name: "sdd", kname: "sdd", type: "disk", size: 2000398934016, tran: "sata", rota: true, children: [part("sdd1")] },
		{ name: "sde", kname: "sde", type: "disk", size: 2000398934016, tran: "sata", fstype: "zfs_member" },
		{ name: "sdf", kname: "sdf", type: "disk", size: 32000000000, tran: "usb", rota: false, rm: true },
		{ name: "sdg", kname: "sdg", type: "disk", size: 0, tran: "usb", rm: true },
	],
});

const mounts = new Map([
	["nvme0n1p1", ["/boot/efi"]],
	["md0", ["/boot"]],
	["dm-0", ["/"]],
	["sdc1", ["/srv/media"]],
]);
const byId = new Map([["sda", "/dev/disk/by-id/ata-WDC_WD40EFRX_WD-1"]]);

test("sorts disks into system, in use and free, through arrays, LVM and partitions", () => {
	const disks = parseDisks(lsblk, mounts, new Set(["dm-1"]), byId);
	const status = Object.fromEntries(disks.map((d) => [d.name, [d.status, ...d.reasons]]));
	expect(Object.keys(status)).toEqual(["nvme0n1", "nvme1n1", "sda", "sdb", "sdc", "sdd", "sde", "sdf"]);
	expect(status.nvme0n1).toEqual([
		"system",
		"holds /boot/efi",
		"holds /boot",
		"member of md0",
		"member of md1",
		"holds /",
		"LVM volume vg-root",
		"swap",
		"LVM volume vg-swap",
	]);
	expect(status.nvme1n1![0]).toBe("system");
	expect(status.nvme1n1).toContain("vfat filesystem");
	expect(status.sda).toEqual(["free"]);
	expect(status.sdb).toEqual(["in-use", "RAID member, array not running"]);
	expect(status.sdc).toEqual(["in-use", "mounted at /srv/media"]);
	expect(status.sdd).toEqual(["in-use", "has partitions"]);
	expect(status.sde).toEqual(["in-use", "ZFS pool member"]);
	expect(status.sdf).toEqual(["free"]);
	const sda = disks.find((d) => d.name === "sda")!;
	expect(sda).toMatchObject({ path: "/dev/sda", byId: "/dev/disk/by-id/ata-WDC_WD40EFRX_WD-1", sizeBytes: 4000787030016, rotational: true, removable: false });
	expect(disks.find((d) => d.name === "nvme0n1")).toMatchObject({ sizeBytes: 1000204886016, rotational: false, transport: "nvme" });
	expect(disks.find((d) => d.name === "sdf")).toMatchObject({ removable: true, transport: "usb" });
});

test("finds the kernel name behind mount sources and swap", async () => {
	const resolve = async (path: string) => ({ "/dev/mapper/vg-root": "/dev/dm-0", "/dev/mapper/vg-swap": "/dev/dm-1" })[path] ?? path;
	const found = await mountsByKernelName(
		[
			"/dev/mapper/vg-root / ext4 rw 0 0",
			"/dev/md0 /boot ext4 rw 0 0",
			"/dev/sdc1 /srv/my\\040media ext4 rw 0 0",
			"proc /proc proc rw 0 0",
			"/dev/md0 /mnt/again ext4 rw 0 0",
		].join("\n"),
		resolve,
	);
	expect([...found]).toEqual([
		["dm-0", ["/"]],
		["md0", ["/boot", "/mnt/again"]],
		["sdc1", ["/srv/my media"]],
	]);
	const swaps = await swapKernelNames(
		"Filename\tType\tSize\tUsed\tPriority\n/dev/mapper/vg-swap partition 100 0 -2\n/swapfile file 100 0 -3\n/dev/zram0 partition 100 0 100\n",
		resolve,
	);
	expect([...swaps]).toEqual(["dm-1", "zram0"]);
});

test("picks a readable by-id name for each whole disk", () => {
	const picked = pickById([
		{ id: "nvme-eui.0025385", target: "nvme0n1" },
		{ id: "nvme-Samsung_SSD_9100_PRO_1TB_S7YD_1", target: "nvme0n1" },
		{ id: "nvme-Samsung_SSD_9100_PRO_1TB_S7YD", target: "nvme0n1" },
		{ id: "nvme-Samsung_SSD_9100_PRO_1TB_S7YD-part1", target: "nvme0n1p1" },
		{ id: "wwn-0x50014ee", target: "sda" },
		{ id: "ata-WDC_WD40EFRX_WD-1", target: "sda" },
		{ id: "wwn-0x50014ff", target: "sdb" },
	]);
	expect([...picked]).toEqual([
		["nvme0n1", "/dev/disk/by-id/nvme-Samsung_SSD_9100_PRO_1TB_S7YD"],
		["sda", "/dev/disk/by-id/ata-WDC_WD40EFRX_WD-1"],
	]);
});
