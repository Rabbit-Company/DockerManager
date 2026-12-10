import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { AgentSession } from "../src/agent/connection.ts";
import { openExecConsole, parseUpgrade } from "../src/agent/console.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { enroll } from "../src/agent/state.ts";
import { listAudit } from "../src/controller/db/audit.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { parseBrowserMessage, parseControllerMessage } from "../src/shared/protocol.ts";
import { FakeExecEngine } from "./fake-exec.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn } from "./helpers.ts";

async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("Timed out waiting");
		await Bun.sleep(10);
	}
}

describe("console messages", () => {
	test("sizes and input are checked", () => {
		expect(parseBrowserMessage(JSON.stringify({ type: "console.open", host: 1, container: "web", cols: 80, rows: 24 }))).not.toBeNull();
		expect(parseBrowserMessage(JSON.stringify({ type: "console.open", host: 1, container: "web", cols: 0, rows: 24 }))).toBeNull();
		expect(parseBrowserMessage(JSON.stringify({ type: "console.resize", stream: "s", cols: 80, rows: 9000 }))).toBeNull();
		expect(parseBrowserMessage(JSON.stringify({ type: "console.input", stream: "s", data: "x".repeat(70_000) }))).toBeNull();
		expect(parseControllerMessage(JSON.stringify({ type: "stream.input", stream: "s", data: "ls\r" }))).not.toBeNull();
		expect(parseControllerMessage(JSON.stringify({ type: "stream.resize", stream: "s", cols: 1.5, rows: 2 }))).toBeNull();
	});

	test("the upgrade answer is read once its headers are complete", () => {
		const bytes = new TextEncoder().encode("HTTP/1.1 101 UPGRADED\r\nUpgrade: tcp\r\n\r\n$ ");
		expect(parseUpgrade(bytes.subarray(0, 20))).toBeNull();
		const parsed = parseUpgrade(bytes)!;
		expect(parsed.status).toBe(101);
		expect(new TextDecoder().decode(parsed.rest)).toBe("$ ");
	});
});

describe("openExecConsole against a fake engine", () => {
	const engine = new FakeExecEngine();
	const client = new RuntimeClient(engine.socket);
	afterAll(() => engine.stop());

	test("output, input, resize and the exit code", async () => {
		let output = "";
		let ended: string | null | undefined;
		const handle = await openExecConsole(
			client,
			"web",
			{ cols: 100, rows: 30 },
			(t) => (output += t),
			(e) => (ended = e),
		);
		expect(engine.sizes.at(-1)).toEqual({ cols: 100, rows: 30 });
		expect(engine.commands.at(-1)![0]).toBe("/bin/sh");
		await until(() => output.includes("$ "));
		handle.write("ls\r");
		await until(() => output.includes("echo:ls"));
		await handle.resize(120, 40);
		expect(engine.sizes.at(-1)).toEqual({ cols: 120, rows: 40 });
		handle.write("exit\r");
		await until(() => ended !== undefined);
		expect(ended).toBeNull();
		expect(output).toContain("[The shell exited with code 0.]");
	});

	test("an engine error is thrown before anything starts", async () => {
		engine.failing.set("stopped", "Container stopped is not running");
		expect(
			openExecConsole(
				client,
				"stopped",
				{ cols: 80, rows: 24 },
				() => {},
				() => {},
			),
		).rejects.toThrow("Container stopped is not running");
	});
});

describe("console through the controller and a real agent session", () => {
	const fake = new FakeRuntime();
	const engine = new FakeExecEngine();
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const app = createApp(hub);
	let session: AgentSession;
	let running: Promise<void>;
	let hostId = 0;
	let base = "";
	let user: Awaited<ReturnType<typeof signIn>>;

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const created = await createHost("console-host");
		hostId = created.host.id;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		const quiet = { info: () => {}, warn: () => {}, error: () => {} };
		session = new AgentSession(await enroll(base, created.token, "c"), runtime, quiet);
		const execClient = new RuntimeClient(engine.socket);
		session.openConsole = (_, container, size, onData, onEnd) => openExecConsole(execClient, container, size, onData, onEnd);
		running = session.run();
		await until(() => hub.snapshot(hostId) !== null);
		user = await signIn(app);
	}, 20_000);

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		engine.stop();
	});

	/** A signed in browser socket that collects what it receives. */
	async function browser() {
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, { headers: { Cookie: user.cookie, Origin: base } } as unknown as string[]);
		const received: Record<string, any>[] = [];
		ws.addEventListener("message", (e) => received.push(JSON.parse(String(e.data))));
		await new Promise((r) => ws.addEventListener("open", r));
		ws.send(JSON.stringify({ type: "auth", csrf: user.csrf }));
		await until(() => received.some((m) => m.type === "auth.ok"));
		return { ws, received, send: (m: unknown) => ws.send(JSON.stringify(m)) };
	}

	test("a browser types into a shell, resizes it and ends it, and both ends are audited", async () => {
		const b = await browser();
		const id = fake.containers[0]!.Id;
		b.send({ type: "console.open", host: hostId, container: id, cols: 90, rows: 25 });
		await until(() => b.received.some((m) => m.type === "console.opened"));
		const stream = b.received.find((m) => m.type === "console.opened")!.stream as string;
		const output = () =>
			b.received
				.filter((m) => m.type === "console.data")
				.map((m) => m.data)
				.join("");
		b.send({ type: "console.input", stream, data: "whoami\r" });
		await until(() => output().includes("echo:whoami"));
		b.send({ type: "console.resize", stream, cols: 132, rows: 43 });
		await until(() => engine.sizes.some((s) => s.cols === 132 && s.rows === 43));
		b.send({ type: "console.close", stream });
		await until(() => b.received.some((m) => m.type === "console.end"));
		await until(async () => (await listAudit({ limit: 20 })).some((e) => e.action === "container.console.close"));
		const opened = (await listAudit({ limit: 20 })).find((e) => e.action === "container.console")!;
		expect(opened.target).toBe("shop-web-1");
		b.ws.close();
	});

	test("another browser cannot type into someone else's console", async () => {
		const owner = await browser();
		const other = await browser();
		owner.send({ type: "console.open", host: hostId, container: fake.containers[0]!.Id, cols: 80, rows: 24 });
		await until(() => owner.received.some((m) => m.type === "console.opened"));
		const stream = owner.received.find((m) => m.type === "console.opened")!.stream as string;
		other.send({ type: "console.input", stream, data: "rm -rf /\r" });
		owner.send({ type: "console.input", stream, data: "fine\r" });
		await until(() => owner.received.some((m) => m.type === "console.data" && String(m.data).includes("echo:fine")));
		expect(owner.received.some((m) => m.type === "console.data" && String(m.data).includes("rm -rf"))).toBe(false);
		owner.ws.close();
		other.ws.close();
		await until(() => !(session as unknown as { consoles: Map<string, unknown> }).consoles.size);
	});

	test("a container that cannot start a shell reports why", async () => {
		const b = await browser();
		engine.failing.set(fake.containers[1]!.Id, "OCI runtime exec failed: no such file");
		b.send({ type: "console.open", host: hostId, container: fake.containers[1]!.Id, cols: 80, rows: 24 });
		await until(() => b.received.some((m) => m.type === "console.end"));
		expect(b.received.find((m) => m.type === "console.end")!.error).toContain("no such file");
		b.ws.close();
	});

	test("the console page loads the terminal with a style nonce", async () => {
		const res = await fetch(`${base}/hosts/${hostId}/containers/${fake.containers[0]!.Id}/console`, { headers: { Cookie: user.cookie } });
		const page = await res.text();
		expect(page).toContain("data-console-screen");
		expect(page).toMatch(/\/assets\/console-[0-9a-f]+\.js/);
		expect(res.headers.get("Content-Security-Policy")).toContain("'nonce-");
		const stopped = await (await fetch(`${base}/hosts/${hostId}/containers/${fake.containers[2]!.Id}/console`, { headers: { Cookie: user.cookie } })).text();
		expect(stopped).toContain("The container is not running");
	});
});
