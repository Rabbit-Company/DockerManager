import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { enroll } from "../src/agent/state.ts";
import {
	detectManager,
	parseApk,
	parseApt,
	parseDnf,
	parsePacman,
	parseRpmInstalled,
	parseZypper,
	SystemPackages,
	type SystemExec,
} from "../src/agent/system.ts";
import { listAudit } from "../src/controller/db/audit.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { SystemUpdates } from "../src/controller/system.ts";
import type { PackageManager } from "../src/shared/protocol.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn } from "./helpers.ts";

const APT = `Listing... Done
curl/jammy-updates 7.81.0-1ubuntu1.16 amd64 [upgradable from: 7.81.0-1ubuntu1.15]
openssl/jammy-security 3.0.2-0ubuntu1.18 amd64 [upgradable from: 3.0.2-0ubuntu1.17]
WARNING: apt does not have a stable CLI interface. Use with caution in scripts.`;

describe("package list parsers", () => {
	test("apt marks security updates", () => {
		expect(parseApt(APT)).toEqual([
			{ name: "curl", current: "7.81.0-1ubuntu1.15", available: "7.81.0-1ubuntu1.16", repo: "jammy-updates", security: false },
			{ name: "openssl", current: "3.0.2-0ubuntu1.17", available: "3.0.2-0ubuntu1.18", repo: "jammy-security", security: true },
		]);
	});

	test("dnf splits the architecture off the last dot and stops at obsoleted packages", () => {
		const out = `
kernel-core.x86_64            6.8.9-300.fc40           updates
python3.11-libs.x86_64        3.11.9-1.fc40            updates
Obsoleting Packages
old.noarch                    1.0-1                    updates`;
		const installed = parseRpmInstalled("kernel-core.x86_64 6.8.8-300.fc40\n");
		expect(parseDnf(out, installed)).toEqual([
			{ name: "kernel-core", current: "6.8.8-300.fc40", available: "6.8.9-300.fc40", repo: "updates", security: false },
			{ name: "python3.11-libs", current: null, available: "3.11.9-1.fc40", repo: "updates", security: false },
		]);
	});

	test("zypper, pacman and apk", () => {
		expect(
			parseZypper("S | Repository | Name | Current Version | Available Version | Arch\n--+---\nv | repo-update | openssl | 3.1.4-1.1 | 3.1.4-2.1 | x86_64"),
		).toEqual([{ name: "openssl", current: "3.1.4-1.1", available: "3.1.4-2.1", repo: "repo-update", security: false }]);
		expect(parsePacman("linux 6.9.1.arch1-1 -> 6.9.2.arch1-1\n")).toEqual([
			{ name: "linux", current: "6.9.1.arch1-1", available: "6.9.2.arch1-1", repo: null, security: false },
		]);
		expect(parseApk("py3-foo-2-2.0.1-r1 x86_64 {py3-foo} (MIT) [upgradable from: py3-foo-2-2.0.0-r0]")).toEqual([
			{ name: "py3-foo-2", current: "2.0.0-r0", available: "2.0.1-r1", repo: null, security: false },
		]);
	});

	test("the first package manager found wins", () => {
		expect(detectManager((name) => (name === "dnf" || name === "yum" ? `/usr/bin/${name}` : null))).toBe("dnf");
		expect(detectManager(() => null)).toBeNull();
	});
});

/** A host with apt where every command is recorded and answered from a table. */
function fakeHost(options: { root?: boolean; reboot?: boolean } = {}) {
	const calls: string[] = [];
	const exec: SystemExec = async (cmd) => {
		const line = cmd.join(" ");
		calls.push(line);
		if (line === "apt list --upgradable") return { code: 0, output: APT };
		if (line.startsWith("apt-get update")) return { code: 0, output: "Hit:1 http://archive" };
		return { code: 0, output: "" };
	};
	const tools = new Set(["apt-get", "apt", "systemctl"]);
	const system = new SystemPackages({
		exec,
		which: (name) => (tools.has(name) ? `/usr/bin/${name}` : null),
		isRoot: options.root ?? true,
		exists: (path) => (path === "/var/run/reboot-required" ? (options.reboot ?? false) : false),
		now: () => 1_700_000_000_000,
	});
	return { system, calls };
}

class EchoUpgrade extends SystemPackages {
	fail = false;
	override upgradeCommand(_: PackageManager): string {
		return this.fail ? "echo broken; exit 3" : "echo Unpacking curl; echo Setting up curl";
	}
}

describe("SystemPackages", () => {
	test("a check refreshes only when asked and reads the reboot flag", async () => {
		const { system, calls } = fakeHost({ reboot: true });
		const plain = await system.check(false);
		expect(calls).not.toContain("apt-get update -q");
		expect(plain).toMatchObject({ manager: "apt", rebootRequired: true, permitted: true, upgrading: false, error: null });
		expect(plain.packages.map((p) => p.name)).toEqual(["openssl", "curl"]);
		await system.check(true);
		expect(calls).toContain("apt-get update -q");
	});

	test("without root it lists but does not upgrade or reboot", async () => {
		const { system } = fakeHost({ root: false });
		expect((await system.check(false)).permitted).toBe(false);
		expect(system.upgrade(() => {})).rejects.toThrow("not run as root");
		expect(system.reboot()).rejects.toThrow("not run as root");
	});

	test("an upgrade streams its output and fails on a bad exit code", async () => {
		const { system: base } = fakeHost();
		const system = Object.assign(Object.create(EchoUpgrade.prototype), base) as EchoUpgrade;
		let output = "";
		await system.upgrade((text) => (output += text));
		expect(output).toContain("Setting up curl");
		expect(output).toContain("The upgrade finished.");
		system.fail = true;
		output = "";
		expect(system.upgrade((text) => (output += text))).rejects.toThrow("exit code 3");
	});

	test("reboot runs systemctl after the answer", async () => {
		const { system, calls } = fakeHost();
		await system.reboot(10);
		expect(calls).not.toContain("systemctl reboot");
		await Bun.sleep(30);
		expect(calls).toContain("systemctl reboot");
	});
});

async function until(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("Timed out waiting");
		await Bun.sleep(25);
	}
}

describe("system updates through the controller and a real agent session", () => {
	const fake = new FakeRuntime();
	const host = fakeHost();
	const packages = Object.assign(Object.create(EchoUpgrade.prototype), host.system) as EchoUpgrade;
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const system = new SystemUpdates(hub);
	const app = createApp(hub, undefined, undefined, undefined, undefined, undefined, system);
	let session: AgentSession;
	let running: Promise<void>;
	let hostId = 0;
	let base = "";
	let user: Awaited<ReturnType<typeof signIn>>;

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const created = await createHost("sys-host");
		hostId = created.host.id;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		const quiet = { info: () => {}, warn: () => {}, error: () => {} };
		session = new AgentSession(await enroll(base, created.token, "sys"), runtime, quiet, null, null, null, undefined, undefined, packages);
		running = session.run();
		await until(() => hub.snapshot(hostId) !== null);
		user = await signIn(app);
	}, 20_000);

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
	});

	const post = (path: string) =>
		fetch(`${base}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, Cookie: user.cookie },
			body: new URLSearchParams({ _csrf: user.csrf }),
		});
	const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { Cookie: user.cookie } })).text();

	test("check now lists the packages on the System tab and the Updates page", async () => {
		expect(await get(`/hosts/${hostId}?tab=system`)).toContain("Waiting for the agent to report package updates.");
		expect((await post(`/hosts/${hostId}/system/check`)).status).toBe(303);
		const page = await get(`/hosts/${hostId}?tab=system`);
		expect(page).toContain("2 updates, 1 for security.");
		expect(page).toContain("7.81.0-1ubuntu1.16");
		expect(await get("/updates")).toContain("System packages");
	});

	test("an upgrade streams to its page and is audited", async () => {
		const res = await post(`/hosts/${hostId}/system/upgrade`);
		expect(res.headers.get("location")).toBe(`/hosts/${hostId}/system/upgrade`);
		await system.wait(hostId);
		expect(system.last(hostId)?.ok).toBe(true);
		const output = (await (await fetch(`${base}/hosts/${hostId}/system/upgrade/output.json`, { headers: { Cookie: user.cookie } })).json()) as {
			output: string;
			running: boolean;
		};
		expect(output.running).toBe(false);
		expect(output.output).toContain("Setting up curl");
		expect(await get(`/hosts/${hostId}?tab=system`)).toContain("The last upgrade finished");
		expect((await listAudit({ limit: 20 })).some((e) => e.action === "system.upgrade" && e.ok)).toBe(true);
	});

	test("reboot asks first, then tells the agent", async () => {
		expect(await get(`/hosts/${hostId}/system/reboot`)).toContain("Reboot <strong>sys-host</strong> now?");
		expect((await post(`/hosts/${hostId}/system/reboot`)).status).toBe(303);
		await until(() => host.calls.includes("systemctl reboot"));
	});
});
