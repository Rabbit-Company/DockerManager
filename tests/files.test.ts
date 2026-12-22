import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileBrowser } from "../src/agent/files.ts";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { sql } from "../src/controller/db/index.ts";
import { createShare } from "../src/controller/db/shares.ts";
import type { Hub, Socket } from "../src/controller/hub.ts";
import { MAX_CHUNK_BYTES } from "../src/shared/files.ts";
import { get, ORIGIN, post, signIn, testApp, type SignedIn } from "./helpers.ts";

/** A share folder with a file, a folder, and links that point out of it. */
function shareDir(recycleDays: number | null = null) {
	const root = mkdtempSync(join(tmpdir(), "files-"));
	const share = join(root, "srv/tank/media");
	mkdirSync(join(share, "movies"), { recursive: true });
	writeFileSync(join(share, "notes.txt"), "hello");
	writeFileSync(join(root, "secret"), "outside");
	symlinkSync(join(root, "secret"), join(share, "escape.txt"));
	symlinkSync(root, join(share, "up"));
	const browser = new FileBrowser(async (path) => (path === "/srv/tank/media" ? { path: share, recycleDays } : null));
	return { root, share, browser };
}

const UPLOAD = "0123456789abcdef0123456789abcdef";

describe("agent file browser", () => {
	test("lists folders first and does not follow links out of the share", async () => {
		const { browser } = shareDir();
		const list = await browser.list("/srv/tank/media", "");
		expect(list.entries.map((e) => `${e.kind}:${e.name}`)).toEqual(["dir:movies", "link:escape.txt", "file:notes.txt", "link:up"]);
		expect(list.recycle).toBe(false);
		await expect(browser.list("/srv/tank/media", "up")).rejects.toThrow("leads outside the share");
		await expect(browser.list("/srv/tank/media", "../..")).rejects.toThrow("not valid");
		await expect(browser.read("/srv/tank/media", "escape.txt", 0, 100)).rejects.toThrow("Links cannot be downloaded");
		await expect(browser.read("/srv/tank/media", "up/secret", 0, 100)).rejects.toThrow("leads outside the share");
		await expect(browser.list("/etc", "")).rejects.toThrow("not shared here");
	});

	test("reads files in pieces", async () => {
		const { browser } = shareDir();
		expect(await browser.read("/srv/tank/media", "notes.txt", 0, 3)).toEqual({ data: Buffer.from("hel").toString("base64"), size: 5, eof: false });
		expect(await browser.read("/srv/tank/media", "notes.txt", 3, 3)).toEqual({ data: Buffer.from("lo").toString("base64"), size: 5, eof: true });
		await expect(browser.read("/srv/tank/media", "notes.txt", 0, MAX_CHUNK_BYTES + 1)).rejects.toThrow("Bad range");
	});

	test("uploads in order into a hidden file, and never replaces one", async () => {
		const { browser, share } = shareDir();
		await browser.write("/srv/tank/media", "movies/a.bin", UPLOAD, 0, Buffer.from("ab").toString("base64"), false);
		expect((await browser.list("/srv/tank/media", "movies")).entries).toEqual([]);
		await expect(browser.write("/srv/tank/media", "movies/a.bin", UPLOAD, 5, "", false)).rejects.toThrow("out of order");
		await browser.write("/srv/tank/media", "movies/a.bin", UPLOAD, 2, Buffer.from("cd").toString("base64"), true);
		expect(readFileSync(join(share, "movies/a.bin"), "utf8")).toBe("abcd");
		await expect(browser.write("/srv/tank/media", "notes.txt", UPLOAD, 0, "", true)).rejects.toThrow("already exists");
		await expect(browser.write("/srv/tank/media", "up/x", UPLOAD, 0, "", true)).rejects.toThrow("outside the share");
	});

	test("makes folders, renames in place, and deletes for good without a recycle bin", async () => {
		const { browser, share } = shareDir();
		await browser.mkdir("/srv/tank/media", "movies/2026");
		await expect(browser.mkdir("/srv/tank/media", "movies/2026")).rejects.toThrow("already exists");
		await browser.rename("/srv/tank/media", "notes.txt", "todo.txt");
		await expect(browser.rename("/srv/tank/media", "todo.txt", "../x")).rejects.toThrow("cannot contain /");
		await expect(browser.rename("/srv/tank/media", "todo.txt", "movies")).rejects.toThrow("already exists");
		expect(await browser.delete("/srv/tank/media", "movies")).toEqual({ recycled: false });
		expect(existsSync(join(share, "movies"))).toBe(false);
		// Deleting a link removes the link, not what it points to.
		await browser.delete("/srv/tank/media", "up");
		expect(existsSync(join(share, "../../../secret"))).toBe(true);
	});

	test("moves deleted files to the recycle bin when the share has one", async () => {
		const { browser, share } = shareDir(30);
		mkdirSync(join(share, "movies/old"));
		writeFileSync(join(share, "movies/old/a.mkv"), "x");
		expect(await browser.delete("/srv/tank/media", "movies/old/a.mkv")).toEqual({ recycled: true });
		expect(readFileSync(join(share, ".recycle/rabbithop/movies/old/a.mkv"), "utf8")).toBe("x");
		writeFileSync(join(share, "movies/old/a.mkv"), "y");
		await browser.delete("/srv/tank/media", "movies/old/a.mkv");
		const kept = (await browser.list("/srv/tank/media", ".recycle/rabbithop/movies/old")).entries.map((e) => e.name);
		expect(kept.length).toBe(2);
		expect(await browser.delete("/srv/tank/media", `.recycle/rabbithop/movies/old/${kept[0]}`)).toEqual({ recycled: false });
	});
});

class FileAgent implements Socket {
	sent: any[] = [];
	hub!: Hub;
	hostId = 0;
	constructor(private readonly browser: FileBrowser) {}
	send(data: string) {
		const m = JSON.parse(data);
		this.sent.push(m);
		if (!m.method) return;
		const p = m.params;
		const b = this.browser;
		const run = async () => {
			switch (m.method) {
				case "files.list":
					return b.list(p.share, p.path);
				case "files.read":
					return b.read(p.share, p.path, p.offset, p.length);
				case "files.write":
					return b.write(p.share, p.path, p.upload, p.offset, p.data, p.done);
				case "files.abort":
					return b.abort(p.upload).then(() => ({ ok: true }));
				case "files.mkdir":
					return b.mkdir(p.share, p.path).then(() => ({ ok: true }));
				case "files.rename":
					return b.rename(p.share, p.path, p.name).then(() => ({ ok: true }));
				case "files.delete":
					return b.delete(p.share, p.path);
			}
			throw new Error(`Unknown method ${m.method}.`);
		};
		void run().then(
			(result) => this.hub.receive(this.hostId, this, JSON.stringify({ type: "res", id: m.id, ok: true, result })),
			(err: Error) => this.hub.receive(this.hostId, this, JSON.stringify({ type: "res", id: m.id, ok: false, error: err.message })),
		);
	}
	close() {}
}

describe("file browser on the web", () => {
	let ctx: { app: ReturnType<typeof testApp>["app"]; user: SignedIn; hostId: number; shareId: number; share: string; agent: FileAgent };

	beforeEach(async () => {
		const { app, hub } = testApp();
		const user = await signIn(app);
		const { host, token } = await createHost(`nas-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "nas.lan");
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${host.id}`;
		const shareId = (await createShare(host.id, {
			name: "media",
			path: "/srv/tank/media",
			mount: "/srv/tank",
			owner: "ziga",
			smb: { users: [] },
			nfs: null,
			timeMachine: null,
			recycle: null,
		} as never))!;
		const { share, browser } = shareDir();
		const agent = new FileAgent(browser);
		agent.hub = hub;
		agent.hostId = host.id;
		hub.attach(host.id, agent);
		ctx = { app, user, hostId: host.id, shareId, share, agent };
	});

	const base = () => `/hosts/${ctx.hostId}/shares/${ctx.shareId}/files`;
	const upload = (name: string, body: Uint8Array<ArrayBuffer> | string, csrf = ctx.user.csrf) =>
		ctx.app.handle(
			new Request(`${ORIGIN}${base()}/upload?path=movies&name=${encodeURIComponent(name)}`, {
				method: "POST",
				body,
				headers: { Cookie: ctx.user.cookie, Origin: ORIGIN, "X-CSRF-Token": csrf, "Content-Type": "application/octet-stream" },
			}),
		);

	test("lists, downloads and uploads large files in pieces", async () => {
		const page = await (await get(ctx.app, base(), ctx.user.cookie)).text();
		expect(page).toContain("notes.txt");
		expect(page).toContain(`${base()}?path=movies`);
		const download = await get(ctx.app, `${base()}/download?path=notes.txt`, ctx.user.cookie);
		expect(download.headers.get("content-disposition")).toContain('filename="notes.txt"');
		expect(await download.text()).toBe("hello");
		const big = new Uint8Array(MAX_CHUNK_BYTES * 2 + 123).map((_, i) => i % 251);
		const res = await upload("big.bin", big);
		expect(await res.text()).toBe("Uploaded.");
		expect(new Uint8Array(readFileSync(join(ctx.share, "movies/big.bin")))).toEqual(big);
		expect(ctx.agent.sent.filter((m) => m.method === "files.write").length).toBe(3);
		const back = await get(ctx.app, `${base()}/download?path=movies/big.bin`, ctx.user.cookie);
		expect(new Uint8Array(await back.arrayBuffer())).toEqual(big);
		expect((await upload("empty.txt", "")).status).toBe(200);
		expect(readFileSync(join(ctx.share, "movies/empty.txt"), "utf8")).toBe("");
	});

	test("refuses a second file of the same name, a bad token, and paths out of the share", async () => {
		expect((await upload("a.txt", "1")).status).toBe(200);
		const again = await upload("a.txt", "2");
		expect(again.status).toBe(400);
		expect(await again.text()).toContain("already exists");
		expect(readFileSync(join(ctx.share, "movies/a.txt"), "utf8")).toBe("1");
		expect((await upload("b.txt", "1", "wrong")).status).toBe(403);
		expect((await get(ctx.app, `${base()}?path=../../etc`, ctx.user.cookie)).status).toBe(400);
		const escape = await get(ctx.app, `${base()}/download?path=up/secret`, ctx.user.cookie);
		expect(escape.status).toBe(303);
	});

	test("makes, renames and deletes from forms", async () => {
		await post(ctx.app, `${base()}/mkdir`, { _csrf: ctx.user.csrf, path: "movies", name: "2026" }, ctx.user.cookie);
		expect(existsSync(join(ctx.share, "movies/2026"))).toBe(true);
		await post(ctx.app, `${base()}/rename`, { _csrf: ctx.user.csrf, path: "movies/2026", name: "2027" }, ctx.user.cookie);
		expect(existsSync(join(ctx.share, "movies/2027"))).toBe(true);
		const res = await post(ctx.app, `${base()}/delete`, { _csrf: ctx.user.csrf, path: "movies/2027" }, ctx.user.cookie);
		expect(res.headers.get("location")).toBe(`${base()}?path=movies`);
		expect(existsSync(join(ctx.share, "movies/2027"))).toBe(false);
	});

	test("is for admins only", async () => {
		await sql`UPDATE users SET role = 'viewer' WHERE username = ${ctx.user.username}`;
		expect((await get(ctx.app, base(), ctx.user.cookie)).status).toBe(403);
		expect((await get(ctx.app, `${base()}/download?path=notes.txt`, ctx.user.cookie)).status).toBe(403);
		expect((await upload("c.txt", "1")).status).toBe(403);
	});
});
