import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname } from "node:path";
import type { PackageManager, PackageUpdate, SystemReport } from "../shared/protocol.ts";

export interface CommandResult {
	code: number;
	output: string;
}

/** Runs a command with a plain C locale, so the output can be parsed, and gives up after the timeout. */
export type SystemExec = (cmd: string[], options?: { timeoutMs?: number; env?: Record<string, string>; input?: string }) => Promise<CommandResult>;

export const execCommand: SystemExec = async (cmd, options = {}) => {
	try {
		const proc = Bun.spawn(cmd, {
			stdin: options.input === undefined ? "ignore" : new Response(options.input),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, LC_ALL: "C", LANG: "C", ...options.env },
		});
		const timer = setTimeout(() => proc.kill(), options.timeoutMs ?? 300_000);
		try {
			const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
			return { code, output: `${out}\n${err}`.trim() };
		} finally {
			clearTimeout(timer);
		}
	} catch (err) {
		return { code: 127, output: (err as Error).message };
	}
};

/** Order matters: dnf hosts often also have a yum shim. */
const MANAGERS: PackageManager[] = ["apt", "dnf", "yum", "zypper", "pacman", "apk"];
const BINARY: Record<PackageManager, string> = { apt: "apt-get", dnf: "dnf", yum: "yum", zypper: "zypper", pacman: "pacman", apk: "apk" };

export function detectManager(which: (name: string) => string | null = Bun.which): PackageManager | null {
	return MANAGERS.find((m) => which(BINARY[m]) !== null) ?? null;
}

/** `apt list --upgradable`: `curl/jammy-updates 7.81.0-1ubuntu1.16 amd64 [upgradable from: 7.81.0-1ubuntu1.15]` */
export function parseApt(output: string): PackageUpdate[] {
	const out: PackageUpdate[] = [];
	for (const line of output.split("\n")) {
		const m = /^([^\s/]+)\/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from: ([^\]]+)\]/.exec(line.trim());
		if (!m) continue;
		const repo = m[2]!;
		out.push({ name: m[1]!, current: m[4]!, available: m[3]!, repo, security: /-security\b/.test(repo) });
	}
	return out;
}

/** `dnf check-update`: `kernel-core.x86_64   6.8.9-300.fc40   updates`. Obsoleted packages follow a heading and are skipped. */
export function parseDnf(output: string, installed: Map<string, string> = new Map()): PackageUpdate[] {
	const out: PackageUpdate[] = [];
	for (const line of output.split("\n")) {
		if (/^Obsoleting|^Security:/i.test(line)) break;
		const m = /^(\S+)\.([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s*$/.exec(line.trim());
		if (!m || !/\d/.test(m[3]!)) continue;
		out.push({ name: m[1]!, current: installed.get(`${m[1]}.${m[2]}`) ?? null, available: m[3]!, repo: m[4]!, security: false });
	}
	return out;
}

/** `rpm -qa --qf '%{NAME}.%{ARCH} %{VERSION}-%{RELEASE}\n'` */
export function parseRpmInstalled(output: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of output.split("\n")) {
		const [key, version] = line.trim().split(/\s+/);
		if (key && version) out.set(key, version);
	}
	return out;
}

/** `zypper list-updates`: `v | repo-update | openssl | 3.1.4-1.1 | 3.1.4-2.1 | x86_64` */
export function parseZypper(output: string): PackageUpdate[] {
	const out: PackageUpdate[] = [];
	for (const line of output.split("\n")) {
		const cells = line.split("|").map((c) => c.trim());
		if (cells.length < 5 || cells[0] !== "v") continue;
		out.push({ name: cells[2]!, current: cells[3] || null, available: cells[4]!, repo: cells[1] || null, security: false });
	}
	return out;
}

/** `checkupdates` or `pacman -Qu`: `linux 6.9.1.arch1-1 -> 6.9.2.arch1-1` */
export function parsePacman(output: string): PackageUpdate[] {
	const out: PackageUpdate[] = [];
	for (const line of output.split("\n")) {
		const m = /^(\S+)\s+(\S+)\s+->\s+(\S+)/.exec(line.trim());
		if (m) out.push({ name: m[1]!, current: m[2]!, available: m[3]!, repo: null, security: false });
	}
	return out;
}

/** `apk list --upgradable`: `busybox-1.36.1-r20 x86_64 {busybox} (GPL-2.0-only) [upgradable from: busybox-1.36.1-r19]` */
export function parseApk(output: string): PackageUpdate[] {
	const out: PackageUpdate[] = [];
	for (const line of output.split("\n")) {
		const m = /^(.+)-([^-\s]+-r\d+)\s.*\[upgradable from: (.+)-([^-\s]+-r\d+)\]/.exec(line.trim());
		if (m) out.push({ name: m[1]!, current: m[4]!, available: m[2]!, repo: null, security: false });
	}
	return out;
}

export interface SystemOptions {
	exec?: SystemExec;
	which?: (name: string) => string | null;
	isRoot?: boolean;
	exists?: (path: string) => boolean;
	/** Where a running upgrade writes its output and exit status. */
	logFile?: string;
	statusFile?: string;
	now?: () => number;
}

const UNIT = "rabbithop-system-upgrade";

/**
 * Lists and installs operating system package updates and reboots the host.
 * Upgrades run in their own systemd unit when possible, so a restart of the
 * agent or the container runtime during the upgrade cannot cut it off halfway.
 */
export class SystemPackages {
	private readonly exec: SystemExec;
	private readonly which: (name: string) => string | null;
	private readonly isRoot: boolean;
	private readonly exists: (path: string) => boolean;
	private readonly logFile: string;
	private readonly statusFile: string;
	private readonly now: () => number;
	private running = false;
	last: SystemReport | null = null;

	constructor(options: SystemOptions = {}) {
		this.exec = options.exec ?? execCommand;
		this.which = options.which ?? Bun.which;
		this.isRoot = options.isRoot ?? process.getuid?.() === 0;
		this.exists = options.exists ?? existsSync;
		this.logFile = options.logFile ?? "/var/log/rabbithop/system-upgrade.log";
		this.statusFile = options.statusFile ?? "/run/rabbithop/system-upgrade.status";
		this.now = options.now ?? Date.now;
	}

	manager(): PackageManager | null {
		return detectManager(this.which);
	}

	private useUnit(): boolean {
		return this.isRoot && this.which("systemd-run") !== null && this.exists("/run/systemd/system");
	}

	/** True while this agent runs an upgrade, or one started earlier still runs in its unit. */
	async upgrading(): Promise<boolean> {
		if (this.running) return true;
		if (!this.useUnit()) return false;
		const r = await this.exec(["systemctl", "is-active", `${UNIT}.service`], { timeoutMs: 10_000 });
		return /^(active|activating)$/m.test(r.output);
	}

	private async list(manager: PackageManager, refresh: boolean): Promise<PackageUpdate[]> {
		const run = async (cmd: string[], ok: number[] = [0], timeoutMs = 300_000): Promise<string> => {
			const r = await this.exec(cmd, { timeoutMs, env: { DEBIAN_FRONTEND: "noninteractive" } });
			if (!ok.includes(r.code)) throw new Error(`${cmd.slice(0, 2).join(" ")} failed: ${r.output.split("\n").slice(-3).join(" ").slice(0, 400)}`);
			return r.output;
		};
		switch (manager) {
			case "apt":
				if (refresh) await run(["apt-get", "update", "-q"]);
				return parseApt(await run(["apt", "list", "--upgradable"]));
			case "dnf":
			case "yum": {
				const output = await run([manager, "-q", "check-update", ...(refresh ? ["--refresh"] : [])], [0, 100]);
				const installed = await this.exec(["rpm", "-qa", "--qf", "%{NAME}.%{ARCH} %{VERSION}-%{RELEASE}\\n"], { timeoutMs: 60_000 });
				return parseDnf(output, installed.code === 0 ? parseRpmInstalled(installed.output) : undefined);
			}
			case "zypper":
				if (refresh) await run(["zypper", "--non-interactive", "--quiet", "refresh"]);
				return parseZypper(await run(["zypper", "--non-interactive", "--quiet", "list-updates"], [0, 100]));
			case "pacman":
				// checkupdates syncs a private copy of the database, so it never leaves a partial upgrade behind.
				if (this.which("checkupdates")) return parsePacman(await run(["checkupdates"], [0, 2]));
				return parsePacman(await run(["pacman", "-Qu"], [0, 1]));
			case "apk":
				if (refresh) await run(["apk", "update", "--quiet"]);
				return parseApk(await run(["apk", "list", "--upgradable"]));
		}
	}

	async rebootRequired(manager: PackageManager | null): Promise<boolean | null> {
		if (this.exists("/var/run/reboot-required")) return true;
		if (manager === "apt") return false;
		if (manager === "dnf" || manager === "yum") {
			const cmd = this.which("needs-restarting") ? ["needs-restarting", "-r"] : manager === "dnf" ? ["dnf", "-q", "needs-restarting", "-r"] : null;
			if (cmd) {
				const r = await this.exec(cmd, { timeoutMs: 60_000 });
				if (r.code === 0) return false;
				if (r.code === 1) return true;
			}
		}
		if (manager === "zypper") {
			const r = await this.exec(["zypper", "needs-rebooting"], { timeoutMs: 60_000 });
			if (r.code === 0) return false;
			if (r.code === 102) return true;
		}
		// A replaced kernel takes the modules of the running one along on most distributions.
		if (this.exists("/lib/modules") || this.exists("/usr/lib/modules"))
			return !this.exists(`/lib/modules/${release()}`) && !this.exists(`/usr/lib/modules/${release()}`);
		return null;
	}

	async check(refresh: boolean): Promise<SystemReport> {
		const manager = this.manager();
		const base = { checkedAt: this.now(), manager, permitted: this.isRoot, upgrading: await this.upgrading() };
		let report: SystemReport;
		if (!manager) {
			report = { ...base, packages: [], rebootRequired: await this.rebootRequired(null), error: "No supported package manager was found on this host." };
		} else {
			try {
				const packages = (await this.list(manager, refresh)).sort((a, b) => Number(b.security) - Number(a.security) || a.name.localeCompare(b.name));
				report = { ...base, packages, rebootRequired: await this.rebootRequired(manager), error: null };
			} catch (err) {
				report = { ...base, packages: this.last?.packages ?? [], rebootRequired: await this.rebootRequired(manager), error: (err as Error).message };
			}
		}
		this.last = report;
		return report;
	}

	/** The shell command that upgrades everything without asking. Kept config files win over new defaults. */
	upgradeCommand(manager: PackageManager): string {
		switch (manager) {
			case "apt":
				return "apt-get update -q && apt-get -y -q -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade";
			case "dnf":
				return "dnf -y upgrade --refresh";
			case "yum":
				return "yum -y update";
			case "zypper":
				return "zypper --non-interactive refresh && if grep -qi tumbleweed /etc/os-release; then zypper --non-interactive dist-upgrade; else zypper --non-interactive update; fi";
			case "pacman":
				return "pacman -Syu --noconfirm";
			case "apk":
				return "apk upgrade --update-cache";
		}
	}

	/** Runs the upgrade and sends its output as it comes. Throws when it fails, after all output is sent. */
	async upgrade(push: (text: string) => void, spawn: typeof Bun.spawn = Bun.spawn): Promise<void> {
		if (!this.isRoot) throw new Error("The agent does not run as root, so it cannot install packages.");
		const manager = this.manager();
		if (!manager) throw new Error("No supported package manager was found on this host.");
		if (this.running || (await this.upgrading())) throw new Error("An upgrade already runs on this host.");
		this.running = true;
		try {
			const command = this.upgradeCommand(manager);
			push(`$ ${command}\n`);
			const env = { DEBIAN_FRONTEND: "noninteractive", NEEDRESTART_MODE: "l", LC_ALL: "C", LANG: "C" };
			const code = this.useUnit() ? await this.runInUnit(command, env, push, spawn) : await this.runHere(command, env, push, spawn);
			if (code !== 0) throw new Error(`The upgrade failed with exit code ${code}.`);
			push("\nThe upgrade finished.\n");
		} finally {
			this.running = false;
			await this.check(false).catch(() => {});
		}
	}

	private async runHere(command: string, env: Record<string, string>, push: (text: string) => void, spawn: typeof Bun.spawn): Promise<number> {
		const proc = spawn(["sh", "-c", `${command} 2>&1`], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, ...env } });
		const decoder = new TextDecoder();
		const reader = proc.stdout.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			push(decoder.decode(value, { stream: true }));
		}
		return await proc.exited;
	}

	/** Output goes to a file the unit writes, which is followed here. The unit keeps running if the agent stops. */
	private async runInUnit(command: string, env: Record<string, string>, push: (text: string) => void, spawn: typeof Bun.spawn): Promise<number> {
		await mkdir(dirname(this.logFile), { recursive: true, mode: 0o750 });
		await mkdir(dirname(this.statusFile), { recursive: true, mode: 0o700 });
		await writeFile(this.logFile, "", { mode: 0o640 });
		await rm(this.statusFile, { force: true });
		const script = `(${command}) </dev/null; echo $? > ${this.statusFile}`;
		const proc = spawn(
			[
				"systemd-run",
				`--unit=${UNIT}`,
				"--collect",
				"--quiet",
				"--wait",
				"--service-type=exec",
				`--property=StandardOutput=append:${this.logFile}`,
				`--property=StandardError=append:${this.logFile}`,
				...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`),
				"--",
				"/bin/sh",
				"-c",
				script,
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		let offset = 0;
		const decoder = new TextDecoder();
		const follow = async () => {
			const file = Bun.file(this.logFile);
			const size = file.size;
			if (size <= offset) return;
			push(decoder.decode(new Uint8Array(await file.slice(offset, size).arrayBuffer()), { stream: true }));
			offset = size;
		};
		let done = false;
		const exited = proc.exited.then((code) => {
			done = true;
			return code;
		});
		while (!done) {
			await Promise.race([exited, Bun.sleep(500)]);
			await follow().catch(() => {});
		}
		const runCode = await exited;
		const status = await readFile(this.statusFile, "utf8").catch(() => null);
		if (status === null) {
			const err = await new Response(proc.stderr).text().catch(() => "");
			if (err.trim()) push(`${err.trim()}\n`);
			return runCode === 0 ? 1 : runCode;
		}
		return Number(status.trim()) || 0;
	}

	/** Reboots a moment after the answer is sent, so the controller hears that it worked. */
	async reboot(delayMs = 1500): Promise<void> {
		if (!this.isRoot) throw new Error("The agent does not run as root, so it cannot reboot the host.");
		if (await this.upgrading()) throw new Error("An upgrade runs on this host. Wait for it to finish before rebooting.");
		const cmd = this.which("systemctl") ? ["systemctl", "reboot"] : this.which("reboot") ? ["reboot"] : null;
		if (!cmd) throw new Error("Neither systemctl nor reboot was found on this host.");
		setTimeout(() => void this.exec(cmd, { timeoutMs: 60_000 }), delayMs);
	}
}
