import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Host } from "../src/controller/db/hosts.ts";
import { agentUpdateCommand, installScript } from "../src/controller/routes/api/agent.ts";
import { hostPage, overviewPage, type HostView } from "../src/controller/ssr/pages/hosts.ts";
import type { HostFacts } from "../src/shared/protocol.ts";
import { isOlderVersion, VERSION } from "../src/shared/version.ts";

test("versions compare by their numbers", () => {
	expect(isOlderVersion("0.2.1", "0.3.0")).toBe(true);
	expect(isOlderVersion("0.9.0", "0.10.0")).toBe(true);
	expect(isOlderVersion("1.0.0", "0.10.0")).toBe(false);
	expect(isOlderVersion("0.3.0", "0.3.0")).toBe(false);
	expect(isOlderVersion("v0.3.0", "0.3.1")).toBe(true);
	expect(isOlderVersion("dev", "0.3.0")).toBe(false);
});

describe("the agent install script", () => {
	const work = mkdtempSync(join(tmpdir(), "dm-agent-update-"));
	const arch = process.arch === "arm64" ? "arm64" : "x64";
	let server: ReturnType<typeof Bun.serve>;
	let script = "";

	/** A stand-in agent binary that answers `version` like the real one. */
	const agentBinary = (version: string) => `#!/bin/sh\n[ "$1" = version ] && echo ${version}\n`;

	beforeAll(() => {
		server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: (req) =>
				new URL(req.url).pathname === `/downloads/agent-linux-${arch}` ? new Response(agentBinary("9.9.9")) : new Response("missing", { status: 404 }),
		});
		script = join(work, "install.sh");
		writeFileSync(script, installScript(`http://127.0.0.1:${server.port}`));
		mkdirSync(join(work, "bin"));
		writeFileSync(join(work, "bin", "systemctl"), `#!/bin/sh\necho "$*" >> "${join(work, "systemctl.log")}"\n`);
		chmodSync(join(work, "bin", "systemctl"), 0o755);
	});

	afterAll(() => {
		server.stop(true);
		rmSync(work, { recursive: true, force: true });
	});

	async function run(root: string, args: string[]) {
		const proc = Bun.spawn(["sh", script, ...args], {
			env: { PATH: `${join(work, "bin")}:${process.env.PATH}`, DM_ROOT: root },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { out, err, code };
	}

	test("--update replaces the binary of an installed agent and restarts it", async () => {
		const root = join(work, "installed");
		mkdirSync(join(root, "usr/local/bin"), { recursive: true });
		mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/rabbithop-agent"), agentBinary("0.2.1"), { mode: 0o755 });
		writeFileSync(join(root, "etc/systemd/system/rabbithop-agent.service"), "[Unit]\n");
		const r = await run(root, ["--update"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("updated from 0.2.1 to 9.9.9");
		expect(readFileSync(join(root, "usr/local/bin/rabbithop-agent"), "utf8")).toBe(agentBinary("9.9.9"));
		expect(readFileSync(join(work, "systemctl.log"), "utf8")).toContain("restart rabbithop-agent");
	});

	test("--update moves an agent from before the rename to the RabbitHop names and keeps its enrollment", async () => {
		const root = join(work, "old");
		mkdirSync(join(root, "usr/local/bin"), { recursive: true });
		mkdirSync(join(root, "etc/systemd/system"), { recursive: true });
		mkdirSync(join(root, "etc/dockermanager"), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/dockermanager-agent"), agentBinary("0.11.0"), { mode: 0o755 });
		writeFileSync(join(root, "etc/systemd/system/dockermanager-agent.service"), "[Unit]\n");
		writeFileSync(join(root, "etc/dockermanager/agent.json"), "{}\n");
		const r = await run(root, ["--update"]);
		expect(r.err).not.toContain("Error");
		expect(r.code).toBe(0);
		expect(r.out).toContain("updated from 0.11.0 to 9.9.9");
		expect(readFileSync(join(root, "etc/rabbithop/agent.json"), "utf8")).toBe("{}\n");
		expect(readFileSync(join(root, "etc/systemd/system/rabbithop-agent.service"), "utf8")).toContain("AGENT_STATE=/etc/rabbithop/agent.json");
		for (const old of ["etc/dockermanager", "etc/systemd/system/dockermanager-agent.service", "usr/local/bin/dockermanager-agent"])
			expect(existsSync(join(root, old))).toBe(false);
		const log = readFileSync(join(work, "systemctl.log"), "utf8");
		expect(log).toContain("disable --now dockermanager-agent");
		expect(log).toContain("enable rabbithop-agent");
	});

	test("--update on the controller's host moves the enrollment into the folder the controller made first", async () => {
		const root = join(work, "with-controller");
		for (const dir of ["usr/local/bin", "etc/systemd/system", "etc/dockermanager", "etc/rabbithop"]) mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/dockermanager-agent"), agentBinary("0.11.0"), { mode: 0o755 });
		writeFileSync(join(root, "etc/systemd/system/dockermanager-agent.service"), "[Unit]\n");
		writeFileSync(join(root, "etc/dockermanager/agent.json"), "{}\n");
		writeFileSync(join(root, "etc/dockermanager/firewall.json"), "[]\n");
		writeFileSync(join(root, "etc/rabbithop/controller.env"), "DOMAIN=http://10.0.0.1:3000\n");
		const r = await run(root, ["--update"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("updated from 0.11.0 to 9.9.9");
		expect(readFileSync(join(root, "etc/rabbithop/agent.json"), "utf8")).toBe("{}\n");
		expect(readFileSync(join(root, "etc/rabbithop/firewall.json"), "utf8")).toBe("[]\n");
		expect(readFileSync(join(root, "etc/rabbithop/controller.env"), "utf8")).toBe("DOMAIN=http://10.0.0.1:3000\n");
		expect(existsSync(join(root, "etc/dockermanager"))).toBe(false);
	});

	test("--update run again repairs an agent whose enrollment an earlier run left behind", async () => {
		const root = join(work, "half-moved");
		for (const dir of ["usr/local/bin", "etc/systemd/system", "etc/dockermanager", "etc/rabbithop"]) mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/rabbithop-agent"), agentBinary("1.0.0"), { mode: 0o755 });
		writeFileSync(join(root, "etc/systemd/system/rabbithop-agent.service"), "[Unit]\n");
		writeFileSync(join(root, "etc/dockermanager/agent.json"), "{}\n");
		writeFileSync(join(root, "etc/rabbithop/controller.env"), "DOMAIN=http://10.0.0.1:3000\n");
		const r = await run(root, ["--update"]);
		expect(r.code).toBe(0);
		expect(r.out).toContain("Moving the agent's enrollment");
		expect(readFileSync(join(root, "etc/rabbithop/agent.json"), "utf8")).toBe("{}\n");
		expect(existsSync(join(root, "etc/dockermanager"))).toBe(false);
	});

	test("--update leaves the settings of a DockerManager controller on the same host where they are", async () => {
		const root = join(work, "old-controller");
		for (const dir of ["usr/local/bin", "etc/systemd/system", "etc/dockermanager"]) mkdirSync(join(root, dir), { recursive: true });
		writeFileSync(join(root, "usr/local/bin/dockermanager-agent"), agentBinary("0.11.0"), { mode: 0o755 });
		writeFileSync(join(root, "etc/systemd/system/dockermanager-agent.service"), "[Unit]\n");
		writeFileSync(join(root, "etc/dockermanager/agent.json"), "{}\n");
		writeFileSync(join(root, "etc/dockermanager/controller.env"), "DOMAIN=http://10.0.0.1:3000\n");
		const r = await run(root, ["--update"]);
		expect(r.code).toBe(0);
		expect(readFileSync(join(root, "etc/rabbithop/agent.json"), "utf8")).toBe("{}\n");
		expect(readFileSync(join(root, "etc/dockermanager/controller.env"), "utf8")).toBe("DOMAIN=http://10.0.0.1:3000\n");
		expect(existsSync(join(root, "etc/rabbithop/controller.env"))).toBe(false);
	});

	test("--update refuses a host where the agent was never installed", async () => {
		const r = await run(join(work, "empty"), ["--update"]);
		expect(r.code).toBe(1);
		expect(r.err).toContain("Use the join command");
	});

	test("an install still needs a token", async () => {
		const r = await run(join(work, "fresh"), []);
		expect(r.code).toBe(2);
		expect(r.err).toContain("Missing --token");
	});
});

describe("the update command in the UI", () => {
	const facts = (agentVersion: string): HostFacts => ({
		hostname: "h",
		os: "Debian",
		kernel: "6",
		arch: "x86_64",
		cpus: 2,
		memoryBytes: 1e9,
		runtime: "docker",
		runtimeVersion: "27",
		apiVersion: "1.47",
		rootless: false,
		agentVersion,
	});
	const view = (agentVersion: string): HostView => ({
		host: {
			id: 7,
			name: "web-1",
			hostname: "h",
			facts: facts(agentVersion),
			enrolled: true,
			joinPending: false,
			enrolledAt: null,
			lastSeenAt: null,
			createdAt: "",
		} as Host,
		online: true,
		facts: facts(agentVersion),
		snapshot: null,
		latest: null,
		disk: null,
		storage: null,
	});
	const command = agentUpdateCommand("https://ctl.example");

	test("an older agent is flagged and its settings show the command", () => {
		expect(command).toBe("curl -fsSL https://ctl.example/install.sh | sudo sh -s -- --update");
		const settings = String(hostPage(view("0.0.1"), "settings", "csrf", { updateCommand: command }));
		expect(settings).toContain(command);
		expect(settings).toContain("This host runs agent <strong>0.0.1</strong>");
		expect(settings).toContain(`Update to ${VERSION}`);
		expect(String(overviewPage([view("0.0.1")]))).toContain("agent update available");
	});

	test("a current agent is not flagged but still shows the command", () => {
		const settings = String(hostPage(view(VERSION), "settings", "csrf", { updateCommand: command }));
		expect(settings).toContain(command);
		expect(settings).not.toContain("Update to");
		expect(String(overviewPage([view(VERSION)]))).not.toContain("agent update available");
	});
});
