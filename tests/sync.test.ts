import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey } from "../src/agent/backup/crypto.ts";
import { changes, chooseTransport, closeReceiver, forgetSent, openReceiver, sendItems, walk, withParents, type SyncTransport } from "../src/agent/sync.ts";
import type { SyncSourceItem, SyncTargetItem } from "../src/shared/protocol.ts";

const root = mkdtempSync(join(tmpdir(), "rh-sync-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const runtime = { volumeMountpoint: async (name: string) => join(root, "volumes", name) };
const quiet = () => {};
const listen = { hostname: "127.0.0.1", addresses: () => ["127.0.0.1"] };

/** Every entry under a folder with its type, mode and content, to compare two copies. */
function tree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const visit = (rel: string) => {
		const path = rel ? join(dir, rel) : dir;
		const info = lstatSync(path);
		const mode = (info.mode & 0o7777).toString(8);
		if (info.isSymbolicLink()) out[rel || "."] = `link ${readlinkSync(path)}`;
		else if (info.isDirectory()) {
			out[rel || "."] = `dir ${mode}`;
			for (const name of readdirSync(path).sort()) visit(rel ? `${rel}/${name}` : name);
		} else out[rel || "."] = `file ${mode} ${readFileSync(path, "utf8")}`;
	};
	visit("");
	return out;
}

let counter = 0;
function session() {
	return { session: `session-${Date.now()}-${++counter}-abcdef`, key: generateKey(), token: crypto.randomUUID() + crypto.randomUUID() };
}

test("a folder, a file and a volume are copied, then only their changes are sent", async () => {
	const source = join(root, "src", "media");
	mkdirSync(join(source, "sub", "deep"), { recursive: true });
	mkdirSync(join(source, "turns-into-file"));
	writeFileSync(join(source, "a.txt"), "first");
	writeFileSync(join(source, "sub", "b.txt"), "bee");
	writeFileSync(join(source, "sub", "deep", "c.txt"), "sea");
	symlinkSync("a.txt", join(source, "link"));
	chmodSync(join(source, "sub"), 0o750);
	const config = join(root, "src", "app.conf");
	writeFileSync(config, "setting=1\n");
	const volume = join(root, "volumes", "src_data");
	mkdirSync(volume, { recursive: true });
	writeFileSync(join(volume, "db.bin"), "rows");
	const targetVolume = join(root, "volumes", "dst_data");
	mkdirSync(targetVolume, { recursive: true });
	writeFileSync(join(targetVolume, "from-the-image.txt"), "copied by docker");
	const targetDir = join(root, "dst", "media");
	const targetFile = join(root, "dst", "etc", "renamed.conf");
	const ids = { media: `bind:${source}`, config: `file:${config}`, data: "volume:data" };
	const sourceItems: SyncSourceItem[] = [
		{ id: ids.media, kind: "bind", label: "Media", path: source },
		{ id: ids.config, kind: "file", label: "Config", path: config },
		{ id: ids.data, kind: "volume", label: "Volume data", volume: "src_data" },
	];
	const targetItems: SyncTargetItem[] = [
		{ id: ids.media, kind: "bind", path: targetDir },
		{ id: ids.config, kind: "file", path: targetFile },
		{ id: ids.data, kind: "volume", volume: "dst_data" },
	];
	const s = session();
	const { port, addresses } = await openReceiver(runtime, { ...s, directory: join(root, "dst", "stack"), items: targetItems }, listen);
	expect(addresses).toEqual(["127.0.0.1"]);
	try {
		const transport = await chooseTransport([`http://127.0.0.1:${port}`], s.session, s.token, null);
		expect(transport.label).toBe(`directly to 127.0.0.1:${port}`);
		let output = "";
		await sendItems(runtime, transport, { ...s, phase: 1, items: sourceItems }, (text) => (output += text));
		expect(output).toContain("Media: 8 entries");
		expect(tree(targetDir)).toEqual(tree(source));
		expect(readFileSync(targetFile, "utf8")).toBe("setting=1\n");
		expect(tree(targetVolume)).toEqual(tree(volume));

		writeFileSync(join(source, "a.txt"), "second");
		writeFileSync(join(source, "new.txt"), "new");
		rmSync(join(source, "sub", "deep"), { recursive: true });
		rmSync(join(source, "turns-into-file"), { recursive: true });
		writeFileSync(join(source, "turns-into-file"), "now a file");
		chmodSync(join(source, "sub", "b.txt"), 0o600);
		writeFileSync(config, "setting=2\n");
		output = "";
		await sendItems(runtime, transport, { ...s, phase: 2, items: sourceItems }, (text) => (output += text));
		expect(output).toContain("Media: 6 changed, 3 removed");
		expect(output).toContain("Volume data: nothing changed");
		expect(tree(targetDir)).toEqual(tree(source));
		expect(readFileSync(targetFile, "utf8")).toBe("setting=2\n");
		expect(tree(targetVolume)).toEqual(tree(volume));
	} finally {
		closeReceiver(s.session);
		forgetSent(s.session);
	}
});

test("a later pass replaces a link on the target and never writes through it", async () => {
	const source = join(root, "src", "linked");
	mkdirSync(join(source, "inner"), { recursive: true });
	writeFileSync(join(source, "inner", "one.txt"), "one");
	chmodSync(join(source, "inner"), 0o751);
	const outside = join(root, "outside");
	mkdirSync(outside, { recursive: true });
	const target = join(root, "dst", "linked");
	const id = `bind:${source}`;
	const s = session();
	const { port } = await openReceiver(runtime, { ...s, directory: join(root, "dst", "stack2"), items: [{ id, kind: "bind", path: target }] }, listen);
	try {
		const transport = await chooseTransport([`http://127.0.0.1:${port}`], s.session, s.token, null);
		const items: SyncSourceItem[] = [{ id, kind: "bind", label: "Linked", path: source }];
		await sendItems(runtime, transport, { ...s, phase: 1, items }, quiet);
		// A folder the first pass wrote becomes a link out of the target, as a hostile source could arrange.
		rmSync(join(target, "inner"), { recursive: true });
		symlinkSync(outside, join(target, "inner"));
		writeFileSync(join(source, "inner", "two.txt"), "two");
		await sendItems(runtime, transport, { ...s, phase: 2, items }, quiet);
		expect(readdirSync(outside)).toEqual([]);
		// The folder comes back with its own mode; what did not change is not sent again.
		expect(tree(join(target, "inner"))).toEqual({ ".": "dir 751", "two.txt": "file 644 two" });
		expect(readdirSync(target).some((name) => name.startsWith(".rabbithop-sync-"))).toBe(false);
	} finally {
		closeReceiver(s.session);
		forgetSent(s.session);
	}
});

test("replayed data, a wrong token and a used target path are refused", async () => {
	const source = join(root, "src", "replay");
	mkdirSync(source, { recursive: true });
	writeFileSync(join(source, "x"), "x");
	const target = join(root, "dst", "replay");
	const s = session();
	const items: SyncSourceItem[] = [{ id: "bind:x", kind: "bind", label: "X", path: source }];
	const { port } = await openReceiver(runtime, { ...s, directory: join(root, "dst", "stack"), items: [{ id: "bind:x", kind: "bind", path: target }] }, listen);
	try {
		await expect(chooseTransport([`http://127.0.0.1:${port}`], s.session, "w".repeat(64), null)).rejects.toThrow("cannot be reached");
		const direct = await chooseTransport([`http://127.0.0.1:${port}`], s.session, s.token, null);
		const recorded: Uint8Array<ArrayBuffer>[] = [];
		const recording: SyncTransport = {
			label: "recorded",
			async send(seq, body) {
				const data = new Uint8Array(await new Response(body).arrayBuffer());
				recorded.push(data);
				return direct.send(seq, new Response(data).body!);
			},
		};
		await sendItems(runtime, recording, { ...s, phase: 1, items }, quiet);
		const forged = recorded[0]!.slice();
		forged[forged.length - 20]! ^= 1;
		await expect(direct.send(2, new Response(forged).body!)).rejects.toThrow("sealed with another key");
		const other = await chooseTransport([`http://127.0.0.1:${port}`], s.session, s.token, null);
		await expect(other.send(3, new Response(new Uint8Array(100)).body!)).rejects.toThrow();
		await expect(direct.send(1, new Response(recorded[0]!).body!)).rejects.toThrow("already received");
		await expect(sendItems(runtime, direct, { ...s, phase: 2, items }, quiet)).resolves.toEqual({ bytes: 0 });
		writeFileSync(join(source, "x"), "changed");
		await expect(sendItems(runtime, direct, { ...s, phase: 2, items }, quiet)).rejects.toThrow("already failed");
	} finally {
		closeReceiver(s.session);
		forgetSent(s.session);
	}
	const used = join(root, "dst", "used");
	mkdirSync(used, { recursive: true });
	writeFileSync(join(used, "keep"), "data");
	await expect(
		openReceiver(runtime, { ...session(), directory: join(root, "dst", "stack"), items: [{ id: "bind:u", kind: "bind", path: used }] }, listen),
	).rejects.toThrow("is not free");
	const inside = join(root, "dst", "stack", "data");
	mkdirSync(inside, { recursive: true });
	writeFileSync(join(inside, "staged"), "x");
	const s2 = session();
	await openReceiver(runtime, { ...s2, directory: join(root, "dst", "stack"), items: [{ id: "bind:i", kind: "bind", path: inside }] }, listen);
	closeReceiver(s2.session);
	await expect(sendItems(runtime, direct(), { ...session(), phase: 2, items }, quiet)).rejects.toThrow("first copy of X is missing");
});

function direct(): SyncTransport {
	return { label: "nowhere", send: async () => ({}) };
}

test("changes go with every folder above them, parents first", () => {
	expect(withParents(["a/b/c.txt", "a/d.txt", "e.txt"])).toEqual([".", "a", "e.txt", "a/b", "a/d.txt", "a/b/c.txt"]);
	expect(withParents([])).toEqual(["."]);
});

test("changes compare signatures and list type changes as removals", () => {
	const before = new Map([
		[".", "d|1"],
		["a", "f|1"],
		["b", "d|1"],
		["c", "f|1"],
	]);
	const now = new Map([
		[".", "d|2"],
		["a", "f|1"],
		["b", "f|9"],
		["d", "f|1"],
	]);
	expect(changes(before, now)).toEqual({ send: [".", "b", "d"], remove: ["b", "c"] });
});

test("a walk does not follow links and skips nothing it can read", async () => {
	const dir = join(root, "walk");
	mkdirSync(join(dir, "inner"), { recursive: true });
	writeFileSync(join(dir, "inner", "f"), "12345");
	symlinkSync("/etc", join(dir, "etc"));
	const { manifest, size } = await walk(dir, false);
	expect([...manifest.keys()].sort()).toEqual([".", "etc", "inner", "inner/f"]);
	expect(size).toBe(5);
	await expect(walk(join(dir, "inner", "f"), false)).rejects.toThrow("is not a folder");
	await expect(walk(dir, true)).rejects.toThrow("is not a regular file");
});

test("hosts that cannot reach each other send through the controller in parts", async () => {
	const { Relay } = await import("../src/controller/relay.ts");
	const { receive, relayTransport, relayStream, RELAY_PART } = await import("../src/agent/sync.ts");
	const source = join(root, "src", "relayed");
	mkdirSync(source, { recursive: true });
	const big = crypto.getRandomValues(new Uint8Array(65536));
	const blob = new Uint8Array(RELAY_PART * 2 + 123_456);
	for (let at = 0; at < blob.length; at += big.length) blob.set(big.subarray(0, Math.min(big.length, blob.length - at)), at);
	writeFileSync(join(source, "big.bin"), blob);
	writeFileSync(join(source, "small.txt"), "small");
	const target = join(root, "dst", "relayed");
	const s = session();
	const links = { source: { controller: "", hostId: 1, secret: "s".repeat(32) }, target: { controller: "", hostId: 2, secret: "t".repeat(32) } };
	const pulls: number[] = [];
	const relay = new Relay({
		request: (async (hostId: number, method: string, params: { session: string; seq: number }) => {
			expect([hostId, method]).toEqual([2, "sync.pull"]);
			pulls.push(params.seq);
			return receive(runtime, params.session, relayStream(links.target, params.session, params.seq));
		}) as never,
	});
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		maxRequestBodySize: 128 * 1024 * 1024,
		fetch(req) {
			const url = new URL(req.url);
			const [, , , , session, seq, part] = url.pathname.split("/");
			const host = Number(url.searchParams.get("host"));
			return req.method === "POST"
				? relay.post(host, session!, Number(seq), Number(part), url.searchParams.get("last") === "1", req.body)
				: relay.get(host, session!, Number(seq), Number(part));
		},
	});
	links.source.controller = links.target.controller = `http://127.0.0.1:${server.port}`;
	await openReceiver(runtime, { ...s, directory: join(root, "dst", "stack"), items: [{ id: "bind:r", kind: "bind", path: target }] }, listen);
	try {
		const items: SyncSourceItem[] = [{ id: "bind:r", kind: "bind", label: "Relayed", path: source }];
		await expect(relay.post(1, s.session, 1, 0, true, null)).resolves.toHaveProperty("status", 404);
		relay.open(s.session, 1, 2);
		expect((await relay.post(2, s.session, 1, 0, true, null)).status).toBe(404);
		expect((await relay.get(1, s.session, 1, 0)).status).toBe(404);
		const transport = relayTransport(links.source, s.session);
		expect(transport.label).toBe("through the controller");
		await sendItems(runtime, transport, { ...s, phase: 1, items }, quiet);
		expect(tree(target)).toEqual(tree(source));
		writeFileSync(join(source, "small.txt"), "changed");
		await sendItems(runtime, transport, { ...s, phase: 2, items }, quiet);
		expect(readFileSync(join(target, "small.txt"), "utf8")).toBe("changed");
		expect(pulls).toEqual([1, 2]);
	} finally {
		relay.close(s.session);
		closeReceiver(s.session);
		forgetSent(s.session);
		void server.stop(true);
	}
});
