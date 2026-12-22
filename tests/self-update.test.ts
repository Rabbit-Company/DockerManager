import { DEFAULT_NFS_VERSIONS } from "../src/shared/shares.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { selfUpdate, type SelfUpdateEnv, type SelfUpdateInput } from "../src/agent/self-update.ts";
import { enroll } from "../src/agent/state.ts";
import { agentHashes } from "../src/controller/agent-update.ts";
import { config } from "../src/controller/config.ts";
import { listAudit } from "../src/controller/db/audit.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { hostPage, type HostView } from "../src/controller/ssr/pages/hosts.ts";
import type { HostFacts } from "../src/shared/protocol.ts";
import { canSelfUpdate, VERSION } from "../src/shared/version.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn } from "./helpers.ts";

const work = mkdtempSync(join(tmpdir(), "dm-self-update-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** A stand-in agent binary that answers `version` like the real one. */
const binary = (version: string) => `#!/bin/sh\n[ "$1" = version ] && echo ${version}\n`;
const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");

describe("selfUpdate", () => {
	let exits = 0;
	const setup = (name: string, served = binary("9.9.9"), env: Partial<SelfUpdateEnv> = {}) => {
		const execPath = join(work, name);
		writeFileSync(execPath, binary("0.3.0"), { mode: 0o755 });
		const full: SelfUpdateEnv = {
			execPath,
			compiled: true,
			underSystemd: true,
			arch: "x64",
			fetch: (async () => new Response(served)) as unknown as typeof fetch,
			exit: () => exits++,
			exitDelayMs: 5,
			...env,
		};
		const input: SelfUpdateInput = { controller: "http://ctl.test", version: "9.9.9", sha256: { x64: sha(served) } };
		return { execPath, env: full, input };
	};

	test("a checked download replaces the binary, then the process exits", async () => {
		const { execPath, env, input } = setup("ok");
		const before = exits;
		expect(await selfUpdate(input, env)).toEqual({ version: "9.9.9" });
		expect(readFileSync(execPath, "utf8")).toBe(binary("9.9.9"));
		expect(existsSync(`${execPath}.new`)).toBe(false);
		await Bun.sleep(30);
		expect(exits).toBe(before + 1);
	});

	test("nothing changes when the download does not match, does not run or reports another version", async () => {
		const bad = setup("hash");
		expect(selfUpdate({ ...bad.input, sha256: { x64: "0".repeat(64) } }, bad.env)).rejects.toThrow("does not match");
		const wrong = setup("version", binary("1.0.0"));
		expect(selfUpdate(wrong.input, wrong.env)).rejects.toThrow("serves agent 1.0.0, not 9.9.9");
		const broken = setup("broken", "#!/bin/sh\nexit 3\n");
		expect(selfUpdate(broken.input, broken.env)).rejects.toThrow("does not start");
		await Bun.sleep(30);
		for (const name of ["hash", "version", "broken"]) {
			expect(readFileSync(join(work, name), "utf8")).toBe(binary("0.3.0"));
			expect(existsSync(join(work, `${name}.new`))).toBe(false);
		}
	});

	test("it refuses to run from source or outside systemd", async () => {
		const source = setup("source", undefined, { compiled: false });
		expect(selfUpdate(source.input, source.env)).rejects.toThrow("source checkout");
		const manual = setup("manual", undefined, { underSystemd: false });
		expect(selfUpdate(manual.input, manual.env)).rejects.toThrow("does not run as the rabbithop-agent service");
	});

	test("only agents that know how are offered the button", () => {
		expect(canSelfUpdate("0.2.1")).toBe(false);
		expect(canSelfUpdate("0.3.0")).toBe(true);
		expect(canSelfUpdate(undefined)).toBe(false);
	});
});

describe("the update button", () => {
	const fake = new FakeRuntime();
	const downloads = mkdtempSync(join(tmpdir(), "dm-downloads-"));
	const previous = config.agents.downloads;
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const app = createApp(hub);
	let session: AgentSession;
	let running: Promise<void>;
	let hostId = 0;
	let base = "";
	let user: Awaited<ReturnType<typeof signIn>>;
	const asked: SelfUpdateInput[] = [];

	beforeAll(async () => {
		writeFileSync(join(downloads, "agent-linux-x64"), "x64 build");
		writeFileSync(join(downloads, "agent-linux-arm64"), "arm64 build");
		config.agents.downloads = downloads;
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const created = await createHost("update-host");
		hostId = created.host.id;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		session = new AgentSession(await enroll(base, created.token, "u"), runtime, { info: () => {}, warn: () => {}, error: () => {} });
		session.selfUpdate = async (input) => {
			asked.push(input);
			return { version: input.version };
		};
		running = session.run();
		const end = Date.now() + 8000;
		while (hub.snapshot(hostId) === null && Date.now() < end) await Bun.sleep(25);
		user = await signIn(app);
	}, 20_000);

	afterAll(async () => {
		config.agents.downloads = previous;
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		rmSync(downloads, { recursive: true, force: true });
	});

	test("the controller sends its version and the hashes of its builds", async () => {
		expect(await agentHashes(downloads)).toEqual({ x64: sha("x64 build"), arm64: sha("arm64 build") });
		const res = await fetch(`${base}/hosts/${hostId}/agent/update`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, Cookie: user.cookie },
			body: new URLSearchParams({ _csrf: user.csrf }),
		});
		expect(res.status).toBe(303);
		expect(asked).toEqual([{ controller: base, version: VERSION, sha256: { x64: sha("x64 build"), arm64: sha("arm64 build") } }]);
		expect((await listAudit({ limit: 10 })).some((e) => e.action === "agent.update" && e.ok && e.target === `${VERSION} -> ${VERSION}`)).toBe(true);
	});

	test("old agents get the command, newer ones the button", () => {
		const facts = (agentVersion: string) => ({ ...hub.facts(hostId)!, agentVersion }) as HostFacts;
		const view = (agentVersion: string, online = true): HostView => ({
			host: {
				id: 7,
				name: "h",
				hostname: "h",
				facts: facts(agentVersion),
				enrolled: true,
				joinPending: false,
				enrolledAt: null,
				lastSeenAt: null,
				createdAt: "",
				diskManagement: false,
				fileSharing: false,
				nfsVersions: [...DEFAULT_NFS_VERSIONS],
				smartTests: false,
				spindownMinutes: 0,
			},
			online,
			facts: facts(agentVersion),
			snapshot: null,
			latest: null,
			disk: null,
			storage: null,
		});
		const page = (v: HostView) => String(hostPage(v, "settings", "csrf", { updateCommand: "curl ... --update" }));
		expect(page(view("0.2.1"))).toContain("cannot update itself yet");
		expect(page(view("0.2.1"))).not.toContain("/agent/update");
		expect(page(view("0.0.1", false))).toContain("The agent is offline");
		// A 0.3.0 agent can update itself, so a controller newer than it offers the button.
		expect(page(view("0.3.0"))).toContain(`Update agent to ${VERSION}`);
		expect(page(view(VERSION))).toContain("Command to update it by hand");
	});
});
