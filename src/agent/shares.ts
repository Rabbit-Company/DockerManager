import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	parseNfsdVersions,
	sharePathProblem,
	sharesConfigProblem,
	shareUserProblem,
	type AppliedShares,
	type NfsVersion,
	type FolderState,
	type ShareConfig,
	type ShareSession,
	type SharesConfig,
	type SharesStatus,
} from "../shared/shares.ts";
import { execCommand, type SystemExec } from "./system.ts";

export const HEADER = "# Managed by RabbitHop. It rewrites this file whenever shares change.";
const INCLUDE_NOTE = "# RabbitHop shares";
/** Owners are regular Linux users. Below are system accounts, above are nobody and container id ranges. */
const OWNER_UIDS = [1000, 59999] as const;

export interface Account {
	name: string;
	uid: number;
	gid: number;
	shell: string;
}

/** `getent passwd`: name:x:uid:gid:comment:home:shell */
export function parsePasswd(output: string): Account[] {
	const out: Account[] = [];
	for (const line of output.split("\n")) {
		const parts = line.trim().split(":");
		if (parts.length < 7 || !/^\d+$/.test(parts[2]!) || !/^\d+$/.test(parts[3]!)) continue;
		out.push({ name: parts[0]!, uid: Number(parts[2]), gid: Number(parts[3]), shell: parts[6]! });
	}
	return out;
}

/** `getent group`: name:x:gid:members */
export function parseGroups(output: string): Map<number, string> {
	const out = new Map<number, string>();
	for (const line of output.split("\n")) {
		const parts = line.trim().split(":");
		if (parts.length >= 3 && /^\d+$/.test(parts[2]!)) out.set(Number(parts[2]), parts[0]!);
	}
	return out;
}

/** Who is connected to which share, from `smbstatus -j` (Samba 4.16 and later). */
export function parseSmbstatus(output: string): ShareSession[] {
	let data: any;
	try {
		data = JSON.parse(output);
	} catch {
		return [];
	}
	const sessions = (data?.sessions ?? {}) as Record<string, any>;
	const out: ShareSession[] = [];
	for (const tcon of Object.values((data?.tcons ?? {}) as Record<string, any>)) {
		const service = String(tcon?.service ?? "");
		if (service === "" || service.toUpperCase() === "IPC$") continue;
		const session = sessions[String(tcon?.session_id ?? "")];
		out.push({ user: String(session?.username ?? "unknown"), machine: String(tcon?.machine ?? session?.remote_machine ?? ""), share: service });
	}
	return out.sort((a, b) => a.share.localeCompare(b.share) || a.user.localeCompare(b.user));
}

export interface Owner {
	name: string;
	uid: number;
	gid: number;
	group: string;
}

/**
 * Samba shares. A share on an array refuses connections while the array is not mounted, so files never land on the
 * system disk when an array fails to come up at boot.
 */
export function renderSmb(shares: ShareConfig[], owners: Map<string, Owner>, mountpoint = "/usr/bin/mountpoint"): string {
	const blocks = shares
		.filter((s) => s.smb)
		.map((s) => {
			const owner = owners.get(s.owner)!;
			const users = s.smb!.users;
			const writers = users.filter((u) => u.access === "write").map((u) => u.user);
			return [
				`[${s.name}]`,
				`\tpath = ${s.path}`,
				`\tvalid users = ${users.map((u) => u.user).join(" ")}`,
				"\tread only = yes",
				...(writers.length > 0 ? [`\twrite list = ${writers.join(" ")}`] : []),
				`\tforce user = ${owner.name}`,
				`\tforce group = ${owner.group}`,
				"\tcreate mask = 0664",
				"\tforce create mode = 0664",
				"\tdirectory mask = 2775",
				"\tforce directory mode = 2775",
				"\tguest ok = no",
				"\tbrowseable = yes",
				...(s.mount === "/" ? [] : [`\troot preexec = ${mountpoint} -q ${s.mount}`, "\troot preexec close = yes"]),
				...vfsLines(s),
				"",
			].join("\n");
		});
	return `${HEADER}\n\n${blocks.join("\n")}`;
}

/** Samba modules for Time Machine (fruit, which macOS needs) and the recycle bin, with their settings. */
function vfsLines(share: ShareConfig): string[] {
	const modules = [...(share.timeMachine ? ["catia", "fruit", "streams_xattr"] : []), ...(share.recycle ? ["recycle"] : [])];
	if (modules.length === 0) return [];
	const lines = [`\tvfs objects = ${modules.join(" ")}`];
	if (share.timeMachine) {
		lines.push("\tfruit:time machine = yes", "\tfruit:metadata = stream", "\tfruit:encoding = native");
		if (share.timeMachine.maxSizeGb !== null) lines.push(`\tfruit:time machine max size = ${share.timeMachine.maxSizeGb}G`);
	}
	if (share.recycle)
		lines.push(
			"\trecycle:repository = .recycle/%U",
			"\trecycle:keeptree = yes",
			"\trecycle:versions = yes",
			"\trecycle:touch_mtime = yes",
			"\trecycle:directory_mode = 0770",
			"\trecycle:exclude = *.tmp,*.temp,~$*",
			"\trecycle:exclude_dir = .recycle",
		);
	return lines;
}

/** NFS exports. mp= makes the server skip an export while its array is not mounted, for the same reason as above. */
export function renderExports(shares: ShareConfig[], owners: Map<string, Owner>): string {
	const lines = shares
		.filter((s) => s.nfs)
		.map((s) => {
			const owner = owners.get(s.owner)!;
			const options = `${s.nfs!.readOnly ? "ro" : "rw"},sync,no_subtree_check,${s.nfs!.insecure ? "insecure," : ""}all_squash,anonuid=${owner.uid},anongid=${owner.gid}${s.mount === "/" ? "" : `,mp=${s.mount}`}`;
			return `${s.path} ${s.nfs!.clients.map((c) => `${c}(${options})`).join(" ")}`;
		});
	return `${HEADER}\n${lines.map((l) => `${l}\n`).join("")}`;
}

/** Adds the include line for the managed file to smb.conf, once. */
export function withInclude(conf: string, file: string): string {
	if (conf.split("\n").some((line) => line.trim() === `include = ${file}`)) return conf;
	return `${conf}${conf === "" || conf.endsWith("\n") ? "" : "\n"}\n${INCLUDE_NOTE}\ninclude = ${file}\n`;
}

interface State {
	digest: string | null;
	/** Samba users set up by RabbitHop. */
	users: string[];
	/** Of those, the Linux accounts RabbitHop made, and may delete. */
	created: string[];
	/** Share folders with a recycle bin, and for how many days deleted files are kept. */
	recycle: { path: string; mount: string; days: number }[];
	/** Every share folder, so the file browser stays inside them. */
	served: { path: string; mount: string }[];
}

export class ShareManager {
	running = false;
	/** Folders a chown runs in. */
	readonly chowning = new Set<string>();

	constructor(
		private readonly exec: SystemExec = execCommand,
		private readonly paths: { etc: string; root: string } = { etc: "/etc", root: "/" },
		private readonly which: (name: string) => string | null = Bun.which,
	) {}

	private get smbFile() {
		return join(this.paths.etc, "samba", "rabbithop.conf");
	}
	private get smbConf() {
		return join(this.paths.etc, "samba", "smb.conf");
	}
	private get exportsFile() {
		return join(this.paths.etc, "exports.d", "rabbithop.exports");
	}
	private get stateFile() {
		return join(this.paths.etc, "rabbithop", "shares.json");
	}

	private sambaInstalled(): boolean {
		return this.which("smbd") !== null && this.which("smbpasswd") !== null;
	}
	private nfsInstalled(): boolean {
		return this.which("exportfs") !== null && this.which("rpc.nfsd") !== null;
	}

	private async active(unit: string): Promise<boolean> {
		return (await this.exec(["systemctl", "is-active", "--quiet", unit], { timeoutMs: 10_000 })).code === 0;
	}

	private async readState(): Promise<State> {
		try {
			const v = JSON.parse(await readFile(this.stateFile, "utf8"));
			const names = (x: unknown) => (Array.isArray(x) ? x.filter((n): n is string => typeof n === "string") : []);
			const recycle = (Array.isArray(v.recycle) ? v.recycle : [])
				.filter((r: any) => typeof r?.path === "string" && typeof r?.mount === "string" && Number.isSafeInteger(r?.days) && sharePathProblem(r.path) === null)
				.map((r: any) => ({ path: r.path as string, mount: r.mount as string, days: r.days as number }));
			const served = (Array.isArray(v.served) ? v.served : [])
				.filter((r: any) => typeof r?.path === "string" && typeof r?.mount === "string" && sharePathProblem(r.path) === null)
				.map((r: any) => ({ path: r.path as string, mount: r.mount as string }));
			return { digest: typeof v.digest === "string" ? v.digest : null, users: names(v.users), created: names(v.created), recycle, served };
		} catch {
			return { digest: null, users: [], created: [], recycle: [], served: [] };
		}
	}

	private async accounts(): Promise<{ users: Account[]; groups: Map<number, string> }> {
		const [passwd, group] = await Promise.all([this.exec(["getent", "passwd"], { timeoutMs: 15_000 }), this.exec(["getent", "group"], { timeoutMs: 15_000 })]);
		return { users: parsePasswd(passwd.output), groups: parseGroups(group.output) };
	}

	/** ok, missing or not-mounted. A folder on / is fine only when the share was made for /. */
	private async folder(path: string, mount: string): Promise<FolderState["state"]> {
		if (mount !== "/") {
			const found = await this.exec(["findmnt", "-rn", "-o", "TARGET", "--mountpoint", mount], { timeoutMs: 10_000 });
			if (found.code !== 0 || found.output.trim() === "") return "not-mounted";
		}
		return existsSync(join(this.paths.root, path)) ? "ok" : "missing";
	}

	/** Settings in nfs.conf for each version. vers4 turns all of 4.x on or off. */
	private async setNfsVersions(notes: string[], versions: NfsVersion[]): Promise<boolean> {
		if (this.which("nfsconf") === null) {
			notes.push("nfsconf is missing, so the NFS versions were left as they are.");
			return false;
		}
		const wanted: [string, boolean][] = [
			["vers3", versions.includes("3")],
			["vers4", versions.some((v) => v.startsWith("4"))],
			["vers4.0", versions.includes("4.0")],
			["vers4.1", versions.includes("4.1")],
			["vers4.2", versions.includes("4.2")],
		];
		let changed = false;
		const conf = join(this.paths.etc, "nfs.conf");
		for (const [key, on] of wanted) {
			const now = (await this.exec(["nfsconf", "--file", conf, "--get", "nfsd", key], { timeoutMs: 10_000 })).output.trim();
			const value = on ? "y" : "n";
			if (now === value) continue;
			if (!changed && existsSync(conf) && !existsSync(`${conf}.rabbithop-backup`)) await writeFile(`${conf}.rabbithop-backup`, await readFile(conf, "utf8"));
			await this.run(notes, ["nfsconf", "--file", conf, "--set", "nfsd", key, value]);
			changed = true;
		}
		return changed;
	}

	private async nfsdVersions(): Promise<NfsVersion[] | null> {
		try {
			return parseNfsdVersions(await readFile(join(this.paths.root, "proc/fs/nfsd/versions"), "utf8"));
		} catch {
			return null;
		}
	}

	async inspect(shares: { name: string; path: string; mount: string }[]): Promise<SharesStatus> {
		const samba = this.sambaInstalled();
		const nfs = this.nfsInstalled();
		const [state, { users, groups }, smbActive, nfsActive] = await Promise.all([
			this.readState(),
			this.accounts(),
			samba ? this.active("smbd") : false,
			nfs ? this.active("nfs-server") : false,
		]);
		const folders: FolderState[] = [];
		const nameOf = new Map(users.map((u) => [u.uid, u.name]));
		for (const s of shares.slice(0, 200)) {
			const state = await this.folder(s.path, s.mount);
			let ownedBy: string | null = null;
			if (state === "ok") {
				try {
					const uid = (await stat(join(this.paths.root, s.path))).uid;
					ownedBy = nameOf.get(uid) ?? String(uid);
				} catch {}
			}
			folders.push({ name: s.name, state, ownedBy });
		}
		const sessions = samba && smbActive ? parseSmbstatus((await this.exec(["smbstatus", "-j"], { timeoutMs: 15_000 })).output) : [];
		return {
			samba: { installed: samba, active: smbActive },
			avahi: await this.active("avahi-daemon"),
			nfs: { installed: nfs, active: nfsActive, versions: nfs && nfsActive ? await this.nfsdVersions() : null },
			digest: state.digest,
			owners: users
				.filter((u) => u.uid >= OWNER_UIDS[0] && u.uid <= OWNER_UIDS[1] && !state.created.includes(u.name))
				.map((u) => ({ name: u.name, uid: u.uid, group: groups.get(u.gid) ?? String(u.gid) })),
			folders,
			sessions,
		};
	}

	private async run(notes: string[], cmd: string[], options: { input?: string; allowFail?: boolean; quiet?: boolean } = {}): Promise<boolean> {
		const result = await this.exec(cmd, { timeoutMs: 120_000, input: options.input });
		if (!options.quiet) notes.push(`$ ${cmd.join(" ")}${result.code === 0 ? "" : ` (failed: ${result.output.split("\n")[0] ?? ""})`}`);
		if (result.code !== 0 && !options.allowFail) throw new Error(`${cmd[0]} failed: ${result.output.trim().split("\n").slice(-3).join(" ")}`);
		return result.code === 0;
	}

	/** Writes a file and gives back what was there before, or null when it did not exist. */
	private async swap(file: string, text: string): Promise<string | null> {
		const before = existsSync(file) ? await readFile(file, "utf8") : null;
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, text);
		return before;
	}

	private async restore(file: string, before: string | null): Promise<void> {
		if (before === null) await writeFile(file, `${HEADER}\n`);
		else await writeFile(file, before);
	}

	/**
	 * Gives a share's folder and everything in it to the share's owner, in the background, as `chown -R` can take long on
	 * a big folder. Symbolic links are changed themselves and never followed, so nothing outside the folder changes.
	 */
	async giveToOwner(params: { path: string; mount: string; owner: string }, log: (line: string) => void = () => {}): Promise<{ started: true }> {
		const problem = sharePathProblem(params.path) ?? shareUserProblem(params.owner);
		if (problem) throw new Error(problem);
		if (!(params.mount === "/" || params.path === params.mount || params.path.startsWith(`${params.mount}/`)))
			throw new Error(`${params.path} is not on ${params.mount}.`);
		if (this.chowning.has(params.path)) throw new Error(`Files in ${params.path} are being given to their owner already.`);
		const folder = await this.folder(params.path, params.mount);
		if (folder !== "ok") throw new Error(folder === "missing" ? `${params.path} does not exist.` : `${params.mount} is not mounted.`);
		const { users } = await this.accounts();
		const account = users.find((u) => u.name === params.owner);
		if (!account || account.uid < OWNER_UIDS[0] || account.uid > OWNER_UIDS[1])
			throw new Error(`${params.owner} cannot own shares. Pick a regular user, with an id from 1000 up.`);
		this.chowning.add(params.path);
		void this.exec(["chown", "-R", "-P", "-h", `${account.uid}:${account.gid}`, params.path], { timeoutMs: 6 * 3_600_000 })
			.then((result) =>
				log(result.code === 0 ? `Gave ${params.path} to ${params.owner}.` : `chown of ${params.path} failed: ${result.output.trim().split("\n").at(-1)}`),
			)
			.finally(() => this.chowning.delete(params.path));
		return { started: true };
	}

	/**
	 * A folder this host shares, ready to browse: its filesystem is mounted and it exists. Null for anything else, so the
	 * file browser never reaches outside the shares or writes under a mount point whose array is missing.
	 */
	async servedFolder(path: string): Promise<{ path: string; recycleDays: number | null } | null> {
		const state = await this.readState();
		const share = state.served.find((s) => s.path === path);
		if (!share || (await this.folder(share.path, share.mount)) !== "ok") return null;
		return { path: join(this.paths.root, share.path), recycleDays: state.recycle.find((r) => r.path === path)?.days ?? null };
	}

	/**
	 * Removes files older than each share's limit from its recycle bin, then the folders that left empty. Skips a share
	 * whose array is not mounted, and a .recycle that is a symbolic link, so nothing outside the share is touched.
	 */
	async emptyRecycleBins(log: (line: string) => void = () => {}): Promise<number> {
		let cleaned = 0;
		for (const bin of (await this.readState()).recycle) {
			if ((await this.folder(bin.path, bin.mount)) !== "ok") continue;
			const folder = join(bin.path, ".recycle");
			try {
				if (!(await lstat(join(this.paths.root, folder))).isDirectory()) continue;
			} catch {
				continue;
			}
			const old = await this.exec(["find", folder, "-xdev", "-mindepth", "1", "-type", "f", "-mtime", `+${bin.days}`, "-delete"], { timeoutMs: 3_600_000 });
			await this.exec(["find", folder, "-xdev", "-mindepth", "1", "-type", "d", "-empty", "-delete"], { timeoutMs: 600_000 });
			if (old.code === 0) cleaned++;
			else log(`Emptying ${folder} failed: ${old.output.trim().split("\n").at(-1)}`);
		}
		return cleaned;
	}

	async apply(config: SharesConfig): Promise<AppliedShares> {
		if (this.running) throw new Error("Shares are being changed already.");
		this.running = true;
		try {
			return await this.applyNow(config);
		} finally {
			this.running = false;
		}
	}

	private async applyNow(config: SharesConfig): Promise<AppliedShares> {
		const problem = sharesConfigProblem(config);
		if (problem) throw new Error(problem);
		const samba = this.sambaInstalled();
		const nfs = this.nfsInstalled();
		if (config.shares.some((s) => s.smb) && !samba) throw new Error("Install Samba on this host for SMB shares: apt install samba");
		if (config.shares.some((s) => s.nfs) && !nfs) throw new Error("Install the NFS server on this host for NFS shares: apt install nfs-kernel-server");

		const notes: string[] = [];
		const state = await this.readState();
		const { users: accounts, groups } = await this.accounts();
		const owners = new Map<string, Owner>();
		for (const name of new Set(config.shares.map((s) => s.owner))) {
			const account = accounts.find((a) => a.name === name);
			if (!account) throw new Error(`There is no Linux user ${name} on this host.`);
			if (account.uid < OWNER_UIDS[0] || account.uid > OWNER_UIDS[1] || state.created.includes(name))
				throw new Error(`${name} cannot own shares. Pick a regular user, with an id from 1000 up.`);
			owners.set(name, { name, uid: account.uid, gid: account.gid, group: groups.get(account.gid) ?? String(account.gid) });
		}

		const skipped: string[] = [];
		const served: ShareConfig[] = [];
		for (const share of config.shares) {
			const folder = await this.folder(share.path, share.mount);
			if (folder === "not-mounted") {
				skipped.push(share.name);
				notes.push(`Left out ${share.name}: ${share.mount} is not mounted.`);
				continue;
			}
			if (folder === "missing") {
				const owner = owners.get(share.owner)!;
				await mkdir(join(this.paths.root, share.path), { recursive: true });
				await this.run(notes, ["chown", `${owner.uid}:${owner.gid}`, share.path]);
				await this.run(notes, ["chmod", "2775", share.path]);
			}
			served.push(share);
		}

		const created = new Set(state.created);
		let users = state.users;
		if (samba) {
			const wanted = new Set(config.users.map((u) => u.name));
			for (const user of config.users) {
				const account = accounts.find((a) => a.name === user.name);
				if (!account) {
					await this.run(notes, [
						"useradd",
						"--system",
						"--no-create-home",
						"--home-dir",
						"/nonexistent",
						"--shell",
						"/usr/sbin/nologin",
						"--comment",
						"RabbitHop share user",
						user.name,
					]);
					created.add(user.name);
				} else if (account.uid < OWNER_UIDS[0] && !created.has(user.name)) {
					throw new Error(`${user.name} is a system account on this host. Pick another name.`);
				}
				await this.run(notes, ["smbpasswd", "-s", "-a", user.name], { input: `${user.password}\n${user.password}\n`, quiet: true });
				notes.push(`Set the SMB password of ${user.name}.`);
			}
			for (const name of state.users.filter((n) => !wanted.has(n))) {
				await this.run(notes, ["smbpasswd", "-x", name], { allowFail: true });
				if (created.has(name)) {
					await this.run(notes, ["userdel", name], { allowFail: true });
					created.delete(name);
				}
			}
			users = [...wanted];

			const include = await this.swap(this.smbFile, renderSmb(served, owners, this.which("mountpoint") ?? "/usr/bin/mountpoint"));
			const conf = existsSync(this.smbConf) ? await readFile(this.smbConf, "utf8") : "";
			const next = withInclude(conf, this.smbFile);
			if (next !== conf) {
				if (conf !== "") await writeFile(`${this.smbConf}.rabbithop-backup`, conf);
				await writeFile(this.smbConf, next);
			}
			const tested = await this.exec(["testparm", "-s", "--suppress-prompt", this.smbConf], { timeoutMs: 30_000 });
			if (tested.code !== 0) {
				await this.restore(this.smbFile, include);
				if (next !== conf) await writeFile(this.smbConf, conf);
				throw new Error(`Samba refused the settings, so nothing changed: ${tested.output.trim().split("\n").slice(-2).join(" ")}`);
			}
			if (served.some((s) => s.smb)) {
				if (!(await this.active("smbd"))) await this.run(notes, ["systemctl", "enable", "--now", "smbd"]);
				await this.run(notes, ["smbcontrol", "smbd", "reload-config"], { allowFail: true });
			}
		} else if (config.users.length > 0) {
			notes.push("Samba is not installed, so the share users are set up once it is.");
		}

		if (nfs) {
			// Versions are for the whole NFS server, so they are only touched once RabbitHop exports something.
			const versionsChanged = config.shares.some((s) => s.nfs) ? await this.setNfsVersions(notes, config.nfsVersions) : false;
			if (versionsChanged && (await this.active("nfs-server"))) await this.run(notes, ["systemctl", "restart", "nfs-server"]);
			const before = await this.swap(this.exportsFile, renderExports(served, owners));
			const exported = await this.exec(["exportfs", "-ra"], { timeoutMs: 60_000 });
			if (exported.code !== 0) {
				await this.restore(this.exportsFile, before);
				await this.exec(["exportfs", "-ra"], { timeoutMs: 60_000 });
				throw new Error(`The NFS server refused the exports, so nothing changed: ${exported.output.trim().split("\n").slice(-2).join(" ")}`);
			}
			notes.push("$ exportfs -ra");
			if (served.some((s) => s.nfs) && !(await this.active("nfs-server"))) await this.run(notes, ["systemctl", "enable", "--now", "nfs-server"]);
		}

		await mkdir(dirname(this.stateFile), { recursive: true });
		const recycle = config.shares.filter((s) => s.smb && s.recycle).map((s) => ({ path: s.path, mount: s.mount, days: s.recycle!.days }));
		const folders = config.shares.map((s) => ({ path: s.path, mount: s.mount }));
		await writeFile(this.stateFile, `${JSON.stringify({ digest: config.digest, users, created: [...created], recycle, served: folders }, null, "\t")}\n`, {
			mode: 0o600,
		});
		return { notes, skipped };
	}
}
