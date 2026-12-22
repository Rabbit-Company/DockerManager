import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGroups, parsePasswd, parseSmbstatus, renderExports, renderSmb, ShareManager, withInclude, type Owner } from "../src/agent/shares.ts";
import { blockedPorts, shareInput } from "../src/controller/routes/web/shares.ts";
import { connectGuide } from "../src/controller/ssr/pages/shares.ts";
import type { StoredFirewall } from "../src/controller/db/firewall.ts";
import {
	mountOf,
	newestNfsVersion,
	nfsClient,
	parseNfsdVersions,
	shareNameProblem,
	sharesConfig,
	shareUserProblem,
	type ShareConfig,
	type SharesConfig,
} from "../src/shared/shares.ts";

const DIGEST = "a".repeat(64);
const owners = new Map<string, Owner>([["ziga", { name: "ziga", uid: 1000, gid: 1000, group: "ziga" }]]);
const media: ShareConfig = {
	name: "media",
	path: "/srv/tank/media",
	mount: "/srv/tank",
	owner: "ziga",
	smb: {
		users: [
			{ user: "alice", access: "write" },
			{ user: "tv", access: "read" },
		],
	},
	nfs: { clients: ["192.168.1.0/24", "kodi.lan"], readOnly: true, insecure: false },
	timeMachine: null,
	recycle: null,
};

describe("share rules", () => {
	test("checks names, users and NFS clients", () => {
		expect(shareNameProblem("media")).toBeNull();
		expect(shareNameProblem("Media")).not.toBeNull();
		expect(shareNameProblem("homes")).toContain("Samba keeps");
		expect(shareUserProblem("alice")).toBeNull();
		expect(shareUserProblem("root")).toContain("system account");
		expect(shareUserProblem("a b")).not.toBeNull();
		expect(nfsClient(" 192.168.1.0/24 ")).toBe("192.168.1.0/24");
		expect(nfsClient("Kodi.LAN")).toBe("kodi.lan");
		expect(nfsClient("*")).toBeNull();
		expect(nfsClient("10.0.0.1(rw)")).toBeNull();
	});

	test("finds the filesystem a folder is on", () => {
		expect(mountOf("/srv/tank/media", ["/", "/srv/tank", "/srv"])).toBe("/srv/tank");
		expect(mountOf("/srv/tankx", ["/", "/srv/tank"])).toBe("/");
		expect(mountOf("/srv/tank", ["/srv/tank"])).toBe("/srv/tank");
	});

	test("reads a setup from the wire and refuses a broken one", () => {
		const raw = {
			digest: DIGEST,
			users: [
				{ name: "alice", password: "correct horse" },
				{ name: "tv", password: "longenough" },
			],
			shares: [media],
			extra: 1,
		};
		expect(sharesConfig(raw)).toEqual({ digest: DIGEST, nfsVersions: ["4.0", "4.1", "4.2"], users: raw.users, shares: [media] });
		expect(sharesConfig({ ...raw, nfsVersions: ["3", "9"] }).nfsVersions).toEqual(["3"]);
		expect(() => sharesConfig({ ...raw, nfsVersions: [] })).toThrow("at least one NFS version");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, path: "/etc/samba" }] })).toThrow("belongs to the system");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, path: "/srv/other" }] })).toThrow("is not on /srv/tank");
		expect(() => sharesConfig({ ...raw, users: [{ name: "alice", password: "short" }] })).toThrow("at least 8");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, owner: "alice" }] })).toThrow("cannot own");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, smb: { users: [{ user: "bob", access: "read" }] } }] })).toThrow("no share user bob");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, nfs: { clients: ["*"], readOnly: false } }] })).toThrow("not an address");
		expect(() => sharesConfig({ ...raw, digest: "x" })).toThrow("digest");
	});

	test("turns the form into a share", () => {
		const form = {
			name: "media",
			path: "/srv/tank/media",
			owner: "ziga",
			smb: true,
			access: { alice: "write" as const, tv: "" as const },
			nfs: true,
			clients: "192.168.1.0/24\nkodi.lan, 192.168.1.0/24",
			readOnly: false,
			insecure: false,
			timeMachine: false,
			maxSizeGb: "",
			recycle: false,
			recycleDays: "30",
		};
		const ok = shareInput(form, ["alice", "tv"], ["/srv/tank"], ["ziga"]);
		expect(ok).toEqual({
			input: {
				name: "media",
				path: "/srv/tank/media",
				mount: "/srv/tank",
				owner: "ziga",
				smb: [{ user: "alice", access: "write" }],
				nfs: { clients: ["192.168.1.0/24", "kodi.lan"], readOnly: false, insecure: false },
				timeMachine: null,
				recycle: null,
			},
		});
		expect(shareInput({ ...form, owner: "nobody2" }, ["alice"], [], ["ziga"])).toEqual({ problem: "nobody2 is not a regular user on this host." });
		expect(shareInput({ ...form, clients: "10.0.0.0/33" }, ["alice"], [], null)).toEqual({ problem: "10.0.0.0/33 is not an address, network or host name." });
		expect(shareInput({ ...form, smb: false, nfs: false }, ["alice"], [], null)).toEqual({ problem: "Offer the share over SMB, NFS or both." });
		expect(shareInput({ ...form, access: {} }, ["alice"], [], null)).toEqual({ problem: "Give at least one user access over SMB." });
	});

	test("warns when the host firewall drops SMB or NFS", () => {
		const fw = (rules: string, hostDefault: "accept" | "drop", status: StoredFirewall["status"] = "active") =>
			({
				hostId: 1,
				rules,
				hostDefault,
				containerDefault: "accept",
				sshPort: 22,
				status,
				detail: null,
				pendingToken: null,
				pendingUntil: null,
				updatedAt: "",
			}) as StoredFirewall;
		expect(blockedPorts(null, true, true)).toEqual([]);
		expect(blockedPorts(fw("", "accept"), true, true)).toEqual([]);
		expect(blockedPorts(fw("", "drop"), true, true)).toEqual(["445 for SMB", "2049 for NFS"]);
		expect(blockedPorts(fw("allow tcp 445 from 192.168.1.0/24 to host", "drop"), true, true)).toEqual(["2049 for NFS"]);
		expect(blockedPorts(fw("deny tcp 445 to host", "accept"), true, false)).toEqual(["445 for SMB"]);
		expect(blockedPorts(fw("", "drop", "off"), true, true)).toEqual([]);
		expect(blockedPorts(fw("allow tcp 2049 to host", "drop"), false, true, true)).toEqual(["111 for NFSv3"]);
	});
});

describe("share files", () => {
	test("writes Samba shares that act as the owner", () => {
		const text = renderSmb([media, { ...media, name: "nfsonly", smb: null }], owners);
		expect(text).toContain(
			"[media]\n\tpath = /srv/tank/media\n\tvalid users = alice tv\n\tread only = yes\n\twrite list = alice\n\tforce user = ziga\n\tforce group = ziga\n",
		);
		expect(text).not.toContain("[nfsonly]");
	});

	test("writes NFS exports that map every client to the owner", () => {
		expect(renderExports([media], owners)).toContain(
			"/srv/tank/media 192.168.1.0/24(ro,sync,no_subtree_check,all_squash,anonuid=1000,anongid=1000,mp=/srv/tank) kodi.lan(ro,sync,no_subtree_check,all_squash,anonuid=1000,anongid=1000,mp=/srv/tank)\n",
		);
		expect(renderExports([{ ...media, path: "/srv/media", mount: "/" }], owners)).not.toContain("mp=");
		expect(renderExports([{ ...media, nfs: { ...media.nfs!, insecure: true } }], owners)).toContain("(ro,sync,no_subtree_check,insecure,all_squash,");
	});

	test("sets up Time Machine and the recycle bin with Samba's modules", () => {
		const text = renderSmb([{ ...media, timeMachine: { maxSizeGb: 500 }, recycle: { days: 30 } }], owners);
		expect(text).toContain("\tvfs objects = catia fruit streams_xattr recycle\n");
		expect(text).toContain("\tfruit:time machine = yes\n");
		expect(text).toContain("\tfruit:time machine max size = 500G\n");
		expect(text).toContain("\trecycle:repository = .recycle/%U\n");
		expect(renderSmb([{ ...media, recycle: { days: 7 } }], owners)).toContain("\tvfs objects = recycle\n");
		expect(renderSmb([media], owners)).not.toContain("vfs objects");
		const raw = {
			digest: DIGEST,
			users: [
				{ name: "alice", password: "correct horse" },
				{ name: "tv", password: "longenough" },
			],
		};
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, smb: null, timeMachine: { maxSizeGb: null } }] })).toThrow("Time Machine needs the share on SMB");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, recycle: { days: 0 } }] })).toThrow("1 to 365 days");
		expect(() => sharesConfig({ ...raw, shares: [{ ...media, timeMachine: { maxSizeGb: 0 } }] })).toThrow("size limit");
	});

	test("refuses connections while the array is not mounted", () => {
		expect(renderSmb([media], owners, "/bin/mountpoint")).toContain("\troot preexec = /bin/mountpoint -q /srv/tank\n\troot preexec close = yes\n");
		expect(renderSmb([{ ...media, path: "/srv/media", mount: "/" }], owners)).not.toContain("root preexec");
	});

	test("reads the NFS versions the server runs", () => {
		expect(parseNfsdVersions("-2 +3 +4 +4.1 +4.2\n")).toEqual(["3", "4.0", "4.1", "4.2"]);
		expect(parseNfsdVersions("-2 -3 +4 -4.1 +4.2")).toEqual(["4.0", "4.2"]);
		expect(newestNfsVersion(["3", "4.1"])).toBe("4.1");
		expect(newestNfsVersion([])).toBeNull();
	});

	test("adds the include to smb.conf once", () => {
		const once = withInclude("[global]\n\tworkgroup = WORKGROUP\n", "/etc/samba/rabbithop.conf");
		expect(once).toEndWith("\n# RabbitHop shares\ninclude = /etc/samba/rabbithop.conf\n");
		expect(withInclude(once, "/etc/samba/rabbithop.conf")).toBe(once);
	});

	test("reads accounts and connections", () => {
		expect(parsePasswd("ziga:x:1000:1000:Ziga,,,:/home/ziga:/bin/bash\nbroken\n")).toEqual([{ name: "ziga", uid: 1000, gid: 1000, shell: "/bin/bash" }]);
		expect(parseGroups("ziga:x:1000:\nusers:x:100:ziga\n").get(100)).toBe("users");
		const status = JSON.stringify({
			sessions: { "3043": { session_id: "3043", username: "alice", remote_machine: "192.168.1.20" } },
			tcons: { a: { service: "media", session_id: "3043", machine: "192.168.1.20" }, b: { service: "IPC$", session_id: "3043", machine: "192.168.1.20" } },
		});
		expect(parseSmbstatus(status)).toEqual([{ user: "alice", machine: "192.168.1.20", share: "media" }]);
		expect(parseSmbstatus("smbstatus: unknown option -j")).toEqual([]);
	});
});

class FakeHost {
	commands: string[] = [];
	inputs = new Map<string, string>();
	passwd = "ziga:x:1000:1000::/home/ziga:/bin/bash\nwww-data:x:33:33::/var/www:/usr/sbin/nologin\nsshd:x:105:65534::/run/sshd:/usr/sbin/nologin\n";
	mounted = new Set(["/srv/tank"]);
	active = new Set<string>();
	testparmFails = false;
	tools = new Set(["smbd", "smbpasswd", "exportfs", "rpc.nfsd", "nfsconf"]);
	nfsconf = new Map<string, string>();
	paths = { etc: mkdtempSync(join(tmpdir(), "dm-shares-etc-")), root: mkdtempSync(join(tmpdir(), "dm-shares-root-")) };

	constructor() {
		mkdirSync(join(this.paths.etc, "samba"), { recursive: true });
		writeFileSync(join(this.paths.etc, "samba", "smb.conf"), "[global]\n\tworkgroup = WORKGROUP\n");
	}

	exec = async (cmd: string[], options?: { input?: string }) => {
		const line = cmd.join(" ");
		this.commands.push(line);
		if (options?.input !== undefined) this.inputs.set(line, options.input);
		if (line === "getent passwd") return { code: 0, output: this.passwd };
		if (line === "getent group") return { code: 0, output: "ziga:x:1000:\nwww-data:x:33:\n" };
		if (line.startsWith("findmnt")) {
			const mount = cmd.at(-1)!;
			return this.mounted.has(mount) ? { code: 0, output: mount } : { code: 1, output: "" };
		}
		if (line.startsWith("systemctl is-active")) return { code: this.active.has(cmd.at(-1)!) ? 0 : 3, output: "" };
		if (line.startsWith("useradd")) {
			this.passwd += `${cmd.at(-1)}:x:998:998::/nonexistent:/usr/sbin/nologin\n`;
			return { code: 0, output: "" };
		}
		if (cmd[0] === "nfsconf" && cmd.includes("--get")) return { code: this.nfsconf.has(cmd.at(-1)!) ? 0 : 1, output: this.nfsconf.get(cmd.at(-1)!) ?? "" };
		if (cmd[0] === "nfsconf" && cmd.includes("--set")) {
			this.nfsconf.set(cmd.at(-2)!, cmd.at(-1)!);
			return { code: 0, output: "" };
		}
		if (line.startsWith("testparm")) return { code: this.testparmFails ? 1 : 0, output: this.testparmFails ? "Error loading services." : "" };
		return { code: 0, output: "" };
	};

	manager() {
		return new ShareManager(this.exec, this.paths, (name) => (this.tools.has(name) ? `/usr/sbin/${name}` : null));
	}
	read(file: string) {
		return readFileSync(join(this.paths.etc, file), "utf8");
	}
}

const config = (extra: Partial<SharesConfig> = {}): SharesConfig => ({
	digest: DIGEST,
	nfsVersions: ["4.0", "4.1", "4.2"],
	users: [
		{ name: "alice", password: "correct horse" },
		{ name: "tv", password: "longenough" },
	],
	shares: [media],
	...extra,
});

describe("share manager", () => {
	test("makes the folder, the users and both configs, and starts the services", async () => {
		const host = new FakeHost();
		const result = await host.manager().apply(config());
		expect(result.skipped).toEqual([]);
		expect(existsSync(join(host.paths.root, "srv/tank/media"))).toBe(true);
		expect(host.commands).toContain("chown 1000:1000 /srv/tank/media");
		expect(host.commands).toContain("useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --comment RabbitHop share user alice");
		expect(host.inputs.get("smbpasswd -s -a alice")).toBe("correct horse\ncorrect horse\n");
		expect(result.notes.join("\n")).not.toContain("correct horse");
		expect(host.read("samba/rabbithop.conf")).toContain("[media]");
		expect(host.read("samba/smb.conf")).toContain(`include = ${join(host.paths.etc, "samba", "rabbithop.conf")}`);
		expect(host.read("exports.d/rabbithop.exports")).toContain("/srv/tank/media 192.168.1.0/24(ro,");
		expect(host.commands).toContain("systemctl enable --now smbd");
		expect(host.commands).toContain("systemctl enable --now nfs-server");
		expect(host.commands).toContain("exportfs -ra");
		const status = await host.manager().inspect([{ name: "media", path: "/srv/tank/media", mount: "/srv/tank" }]);
		expect(status.digest).toBe(DIGEST);
		expect(status.owners).toEqual([{ name: "ziga", uid: 1000, group: "ziga" }]);
		expect(status.folders).toEqual([{ name: "media", state: "ok", ownedBy: expect.any(String) }]);
	});

	test("sets the NFS versions only when they change, and restarts the server for them", async () => {
		const host = new FakeHost();
		host.active.add("nfs-server");
		await host.manager().apply(config({ nfsVersions: ["4.1", "4.2"] }));
		expect(Object.fromEntries(host.nfsconf)).toEqual({ vers3: "n", vers4: "y", "vers4.0": "n", "vers4.1": "y", "vers4.2": "y" });
		expect(host.commands.filter((c) => c === "systemctl restart nfs-server")).toHaveLength(1);
		await host.manager().apply(config({ nfsVersions: ["4.1", "4.2"] }));
		expect(host.commands.filter((c) => c === "systemctl restart nfs-server")).toHaveLength(1);
		const untouched = new FakeHost();
		await untouched.manager().apply(config({ shares: [{ ...media, nfs: null }] }));
		expect(untouched.nfsconf.size).toBe(0);
	});

	test("gives a share's folder to its owner without following links, and refuses anything else", async () => {
		const host = new FakeHost();
		mkdirSync(join(host.paths.root, "srv/tank/media"), { recursive: true });
		const manager = host.manager();
		const lines: string[] = [];
		expect(await manager.giveToOwner({ path: "/srv/tank/media", mount: "/srv/tank", owner: "ziga" }, (l) => lines.push(l))).toEqual({ started: true });
		expect(host.commands).toContain("chown -R -P -h 1000:1000 /srv/tank/media");
		await Bun.sleep(5);
		expect(lines).toEqual(["Gave /srv/tank/media to ziga."]);
		expect(manager.chowning.size).toBe(0);
		await expect(manager.giveToOwner({ path: "/etc", mount: "/", owner: "ziga" })).rejects.toThrow("belongs to the system");
		await expect(manager.giveToOwner({ path: "/srv/tank/media", mount: "/srv/tank", owner: "sshd" })).rejects.toThrow("cannot own shares");
		await expect(manager.giveToOwner({ path: "/srv/tank/other", mount: "/srv/tank", owner: "ziga" })).rejects.toThrow("does not exist");
		await expect(manager.giveToOwner({ path: "/srv/other", mount: "/srv/tank", owner: "ziga" })).rejects.toThrow("is not on /srv/tank");
		manager.chowning.add("/srv/tank/media");
		await expect(manager.giveToOwner({ path: "/srv/tank/media", mount: "/srv/tank", owner: "ziga" })).rejects.toThrow("already");
		host.mounted.clear();
		manager.chowning.clear();
		await expect(manager.giveToOwner({ path: "/srv/tank/media", mount: "/srv/tank", owner: "ziga" })).rejects.toThrow("not mounted");
		expect(host.commands.filter((c) => c.startsWith("chown -R"))).toHaveLength(1);
	});

	test("empties old files from recycle bins, and leaves bins it cannot trust alone", async () => {
		const host = new FakeHost();
		await host.manager().apply(
			config({
				shares: [
					{ ...media, recycle: { days: 30 } },
					{ ...media, name: "linked", path: "/srv/tank/linked", nfs: null, recycle: { days: 7 } },
				],
			}),
		);
		mkdirSync(join(host.paths.root, "srv/tank/media/.recycle/alice"), { recursive: true });
		symlinkSync("/etc", join(host.paths.root, "srv/tank/linked/.recycle"));
		host.commands = [];
		expect(await host.manager().emptyRecycleBins()).toBe(1);
		expect(host.commands).toContain("find /srv/tank/media/.recycle -xdev -mindepth 1 -type f -mtime +30 -delete");
		expect(host.commands.some((c) => c.includes("linked"))).toBe(false);
		host.mounted.clear();
		host.commands = [];
		expect(await host.manager().emptyRecycleBins()).toBe(0);
		expect(host.commands.filter((c) => c.startsWith("find "))).toEqual([]);
	});

	test("leaves out a share whose array is not mounted, so the system disk is never served", async () => {
		const host = new FakeHost();
		host.mounted.clear();
		const result = await host.manager().apply(config());
		expect(result.skipped).toEqual(["media"]);
		expect(existsSync(join(host.paths.root, "srv/tank/media"))).toBe(false);
		expect(host.read("samba/rabbithop.conf")).not.toContain("[media]");
		expect(host.read("exports.d/rabbithop.exports")).not.toContain("/srv/tank/media");
	});

	test("removes users it no longer has, and deletes only accounts it made", async () => {
		const host = new FakeHost();
		await host.manager().apply(config());
		host.passwd += "ziga2:x:1001:1001::/home/ziga2:/bin/bash\n";
		await host.manager().apply(config({ users: [{ name: "ziga2", password: "longenough" }], shares: [] }));
		expect(host.commands).toContain("smbpasswd -x alice");
		expect(host.commands).toContain("userdel alice");
		expect(host.commands).not.toContain(
			"useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin --comment RabbitHop share user ziga2",
		);
		await host.manager().apply(config({ users: [], shares: [] }));
		expect(host.commands).toContain("smbpasswd -x ziga2");
		expect(host.commands).not.toContain("userdel ziga2");
	});

	test("puts the old Samba files back when Samba refuses the new ones", async () => {
		const host = new FakeHost();
		const before = host.read("samba/smb.conf");
		host.testparmFails = true;
		await expect(host.manager().apply(config())).rejects.toThrow("Samba refused the settings");
		expect(host.read("samba/smb.conf")).toBe(before);
		expect(host.read("samba/rabbithop.conf")).not.toContain("[media]");
	});

	test("refuses system accounts, missing tools and owners that are not regular users", async () => {
		const host = new FakeHost();
		await expect(host.manager().apply(config({ users: [{ name: "sshd", password: "longenough" }], shares: [] }))).rejects.toThrow(
			"system account on this host",
		);
		await expect(host.manager().apply(config({ shares: [{ ...media, owner: "sshd" }] }))).rejects.toThrow("cannot own shares");
		await expect(host.manager().apply(config({ shares: [{ ...media, owner: "ghost" }] }))).rejects.toThrow("no Linux user ghost");
		host.tools.delete("smbd");
		await expect(host.manager().apply(config())).rejects.toThrow("apt install samba");
		host.tools = new Set(["smbd", "smbpasswd"]);
		await expect(host.manager().apply(config())).rejects.toThrow("apt install nfs-kernel-server");
		expect(host.commands.some((c) => c.startsWith("smbpasswd -s -a"))).toBe(false);
	});
});

describe("connect guide", () => {
	const share = {
		id: 1,
		name: "media",
		path: "/srv/tank/media",
		mount: "/srv/tank",
		owner: "ziga",
		smb: [
			{ user: "tv", access: "read" as const },
			{ user: "alice", access: "write" as const },
		],
		nfs: { clients: ["192.168.1.0/24"], readOnly: false, insecure: false },
		timeMachine: null,
		recycle: null,
		createdAt: "",
	};
	const code = (sections: ReturnType<typeof connectGuide>, heading: string) => sections.find((s) => s.heading === heading)?.snippets.map((s) => s.code) ?? [];

	test("fills in fstab lines and mount commands that keep clients booting without the NAS", () => {
		const guide = connectGuide({ server: "nas.lan", share, nfsVersions: ["4.0", "4.1", "4.2"], owner: "ziga" });
		expect(code(guide, "Linux over SMB")).toContain(
			"//nas.lan/media /mnt/media cifs credentials=/etc/samba/credentials-media,uid=1000,gid=1000,vers=3.0,_netdev,nofail,x-systemd.automount 0 0",
		);
		expect(code(guide, "Linux over SMB").join("\n")).toContain("username=alice\npassword=PASSWORD");
		expect(code(guide, "Linux over NFS")).toContain("nas.lan:/srv/tank/media /mnt/media nfs nfsvers=4.2,_netdev,nofail,x-systemd.automount 0 0");
		expect(code(guide, "Windows over SMB")).toEqual(["\\\\nas.lan\\media", "net use Z: \\\\nas.lan\\media /user:alice /persistent:yes"]);
		expect(code(guide, "macOS over NFS")).toEqual(["mkdir -p ~/media\nsudo mount -t nfs -o vers=4,resvport nas.lan:/srv/tank/media ~/media"]);
		expect(code(guide, "Docker Compose over NFS")[0]).toContain('o: addr=nas.lan,nfsvers=4.2,rw\n      device: ":/srv/tank/media"');
		expect(code(guide, "Windows over NFS")).toEqual([]);
		expect(JSON.stringify(guide)).not.toContain("correct horse");
	});

	test("follows the share's options and the host's NFS versions", () => {
		const nfsOnly = { ...share, smb: null, nfs: { clients: ["kodi.lan"], readOnly: true, insecure: true } };
		const guide = connectGuide({ server: "10.0.0.5", share: nfsOnly, nfsVersions: ["3", "4.1"], owner: "ziga" });
		expect(guide.map((s) => s.heading)).toEqual(["Linux over NFS", "Docker Compose over NFS", "macOS over NFS", "Windows over NFS"]);
		expect(code(guide, "Linux over NFS")[2]).toBe("10.0.0.5:/srv/tank/media /mnt/media nfs nfsvers=4.1,ro,_netdev,nofail,x-systemd.automount 0 0");
		expect(code(guide, "macOS over NFS")).toEqual(["mkdir -p ~/media\nsudo mount -t nfs -o vers=3,ro 10.0.0.5:/srv/tank/media ~/media"]);
		expect(code(guide, "Windows over NFS")).toEqual(["mount -o anon 10.0.0.5:/srv/tank/media Z:"]);
		const noMac = connectGuide({ server: "nas", share: nfsOnly, nfsVersions: ["4.2"], owner: "ziga" });
		expect(noMac.find((s) => s.heading === "macOS over NFS")!.intro).toContain("offers neither");
	});
});
