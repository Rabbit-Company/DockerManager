import type { JobProgress } from "../src/shared/progress.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey } from "../src/agent/backup/crypto.ts";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import { enroll } from "../src/agent/state.ts";
import { Backups } from "../src/controller/backups.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { Deployments } from "../src/controller/deployments.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { FakeRuntime } from "./fake-runtime.ts";

async function until(check: () => boolean, ms = 8000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("Timed out waiting");
		await Bun.sleep(25);
	}
}

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

describe("direct transfers between two real agent sessions", () => {
	const work = mkdtempSync(join(tmpdir(), "rh-sync-e2e-"));
	const runtimes = [new FakeRuntime(), new FakeRuntime()];
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const backups = new Backups(hub, new Deployments(hub, 5));
	const app = createApp(hub, undefined, undefined, backups);
	const sessions: AgentSession[] = [];
	const running: Promise<void>[] = [];
	const hosts: number[] = [];
	let base = "";

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		for (const [index, fake] of runtimes.entries()) {
			const { host, token } = await createHost(`sync-${index}`);
			const runtime = new RuntimeClient(fake.socket);
			await runtime.connect();
			const session = new AgentSession(await enroll(base, token, `sync-${index}`), runtime, quiet, null, null);
			sessions.push(session);
			running.push(session.run());
			hosts.push(host.id);
		}
		await until(() => hosts.every((id) => hub.snapshot(id) !== null));
	});

	afterAll(async () => {
		for (const session of sessions) session.close();
		await Promise.all(running);
		await server.stop(true);
		for (const fake of runtimes) fake.stop();
		rmSync(work, { recursive: true, force: true });
	});

	const reports: JobProgress[] = [];
	const send = (params: Record<string, unknown>) =>
		new Promise<string>((resolve, reject) => {
			let output = "";
			void hub
				.runJob(hosts[0]!, "sync.send", params as never, {
					data: (text) => (output += text),
					progress: (progress) => reports.push(progress),
					end: (error) => (error ? reject(new Error(`${error}\n${output}`)) : resolve(output)),
				})
				.catch(reject);
		});

	const prepare = async (name: string) => {
		const source = join(work, name, "source");
		const volume = join(work, name, "volume-source");
		const targetVolume = join(work, name, "volume-target");
		mkdirSync(join(source, "inner"), { recursive: true });
		mkdirSync(volume, { recursive: true });
		mkdirSync(targetVolume, { recursive: true });
		writeFileSync(join(source, "inner", "photo.jpg"), `${name} photo`);
		writeFileSync(join(volume, "db"), `${name} rows`);
		runtimes[0]!.volumePaths.set(`${name}_data`, volume);
		runtimes[1]!.volumePaths.set(`${name}_data`, targetVolume);
		const target = join(work, name, "target");
		const session = `${name}-session-${crypto.randomUUID()}`;
		const key = generateKey();
		const token = crypto.randomUUID() + crypto.randomUUID();
		const opened = (await hub.request(hosts[1]!, "sync.open", {
			session,
			key,
			token,
			directory: join(work, name, "stack"),
			items: [
				{ id: "bind:photos", kind: "bind", path: target },
				{ id: "volume:data", kind: "volume", volume: `${name}_data` },
			],
		})) as { port: number; addresses: string[] };
		const items = [
			{ id: "bind:photos", kind: "bind", label: "Photos", path: source },
			{ id: "volume:data", kind: "volume", label: "Volume data", volume: `${name}_data` },
		];
		return { source, volume, target, targetVolume, session, key, token, port: opened.port, items };
	};

	test("the source sends straight to the receiver the target opened", async () => {
		const t = await prepare("direct");
		try {
			const output = await send({ session: t.session, key: t.key, token: t.token, urls: [`http://127.0.0.1:${t.port}`], phase: 1, items: t.items });
			expect(output).toContain(`sending directly to 127.0.0.1:${t.port}`);
			// The agent reports how far it is, against the size of everything it walked before sending.
			expect(reports[0]).toMatchObject({ done: 0, unit: "bytes", label: "Photos", part: [1, 2] });
			expect(reports[0]!.total).toBe("direct photo".length + "direct rows".length);
			writeFileSync(join(t.source, "inner", "photo.jpg"), "edited");
			const final = await send({ session: t.session, key: t.key, token: t.token, urls: [`http://127.0.0.1:${t.port}`], phase: 2, items: t.items });
			expect(final).toContain("Photos: 1 changed, 0 removed");
			expect(final).toContain("Volume data: nothing changed");
			expect(readFileSync(join(t.target, "inner", "photo.jpg"), "utf8")).toBe("edited");
			expect(readFileSync(join(t.targetVolume, "db"), "utf8")).toBe("direct rows");
		} finally {
			await hub.request(hosts[1]!, "sync.close", { session: t.session });
			await hub.request(hosts[0]!, "sync.forget", { session: t.session });
		}
		const res = await fetch(`http://127.0.0.1:${t.port}/sync/${t.session}`, { headers: { "X-RabbitHop-Token": t.token } }).catch(() => null);
		expect(res).toBeNull();
	});

	test("hosts that cannot reach each other send through the controller, which checks who is asking", async () => {
		const t = await prepare("relayed");
		backups.relay.open(t.session, hosts[0]!, hosts[1]!);
		try {
			const output = await send({ session: t.session, key: t.key, token: t.token, urls: [], phase: 1, items: t.items });
			expect(output).toContain("sending through the controller");
			expect(readFileSync(join(t.target, "inner", "photo.jpg"), "utf8")).toBe("relayed photo");
			expect(readFileSync(join(t.targetVolume, "db"), "utf8")).toBe("relayed rows");
			const path = `${base}/api/agent/relay/${t.session}/9/0?host=${hosts[0]}`;
			expect((await fetch(path, { method: "POST", body: "x" })).status).toBe(401);
			expect((await fetch(path, { method: "POST", body: "x", headers: { Authorization: "Bearer 1.wrongwrongwrongwrongwrong" } })).status).toBe(401);
			expect((await fetch(`${base}/api/agent/relay/${t.session}/9/0?host=${hosts[1]}`)).status).toBe(401);
		} finally {
			backups.relay.close(t.session);
			await hub.request(hosts[1]!, "sync.close", { session: t.session });
		}
		writeFileSync(join(t.source, "late.txt"), "late");
		await expect(send({ session: t.session, key: t.key, token: t.token, urls: [], phase: 2, items: t.items })).rejects.toThrow("not open");
	});

	test("agents answer network checks over their connection", async () => {
		expect(await hub.request(hosts[0]!, "net.ping", {})).toEqual({ ok: true });
		const { check } = await hub.request(hosts[0]!, "net.controller", {}, 20_000);
		expect(check).toMatchObject({ ok: true, target: base.replace("http://", "") });
		expect(check.detail).toContain("controller");
		const id = `e2e-${crypto.randomUUID().slice(0, 8)}`;
		const token = crypto.randomUUID() + crypto.randomUUID();
		const listen = await hub.request(hosts[1]!, "net.listen", { id, token });
		try {
			// The listener takes every address of the host; loopback reaches it here, as another host's address would.
			const result = await hub.request(hosts[0]!, "net.probe", { id, token, urls: [`http://127.0.0.1:${listen.port}`] }, 45_000);
			expect(result).toMatchObject({ ok: true, url: `http://127.0.0.1:${listen.port}`, error: null });
			expect(result.mbps).toBeGreaterThan(0);
		} finally {
			await hub.request(hosts[1]!, "net.unlisten", { id });
		}
		expect((await hub.request(hosts[0]!, "net.probe", { id, token, urls: [`http://127.0.0.1:${listen.port}`] }, 45_000)).ok).toBe(false);
	}, 20_000);
});
