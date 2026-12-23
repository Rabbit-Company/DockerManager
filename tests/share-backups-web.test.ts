import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSnapshots } from "../src/agent/backup/repo.ts";
import { FileStore } from "../src/agent/backup/stores.ts";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient } from "../src/agent/docker.ts";
import type { ShareManager } from "../src/agent/shares.ts";
import { enroll } from "../src/agent/state.ts";
import { sql } from "../src/controller/db/index.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { getShareBackup, getSharePlan, getShareTask, listShareBackups } from "../src/controller/db/share-backups.ts";
import { createShare } from "../src/controller/db/shares.ts";
import { Deployments } from "../src/controller/deployments.ts";
import { createApp, createHub } from "../src/controller/index.ts";
import { ShareBackups } from "../src/controller/share-backups.ts";
import { snapshotPath } from "../src/controller/routes/web/share-backups.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn } from "./helpers.ts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

test("snapshot paths from the browser stay inside the share", () => {
	expect(snapshotPath("/photos/2024/")).toBe("photos/2024");
	expect(snapshotPath("")).toBe("");
	for (const bad of ["a/../b", "..", "a//b", "a/./b"]) expect(snapshotPath(bad)).toBeNull();
});

describe("share backups through the controller and a real agent session", () => {
	const fake = new FakeRuntime();
	const work = mkdtempSync(join(tmpdir(), "dm-share-bk-"));
	const folder = join(work, "media");
	const dest = join(work, "dest");
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d));
	const deployments = new Deployments(hub, 5);
	const shareBackups = new ShareBackups(hub);
	const app = createApp(hub, deployments, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, shareBackups);
	let session: AgentSession;
	let running: Promise<void>;
	let hostId = 0;
	let shareId = 0;
	let destinationId = 0;
	let base = "";
	let user: Awaited<ReturnType<typeof signIn>>;

	beforeAll(async () => {
		mkdirSync(join(folder, "movies"), { recursive: true });
		writeFileSync(join(folder, "notes.txt"), "hello");
		writeFileSync(
			join(folder, "movies", "film.mkv"),
			new Uint8Array(300_000).map((_, i) => i % 251),
		);
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const { host, token } = await createHost("nas");
		hostId = host.id;
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${hostId}`;
		shareId = (await createShare(hostId, {
			name: "media",
			path: "/srv/tank/media",
			mount: "/srv/tank",
			owner: "anna",
			smb: [],
			nfs: null,
			timeMachine: null,
			recycle: null,
		}))!;
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		// The share manager knows where the share is on this host; here it is a folder of the test.
		const shares = {
			servedFolder: async (path: string) => (path === "/srv/tank/media" ? { path: folder, recycleDays: null } : null),
		} as unknown as ShareManager;
		session = new AgentSession(await enroll(base, token, "nas"), runtime, quiet, null, null, null, undefined, undefined, null, null, undefined, shares);
		running = session.run();
		const end = Date.now() + 8000;
		while (!hub.isOnline(hostId) && Date.now() < end) await Bun.sleep(25);
		user = await signIn(app);
	});

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		rmSync(work, { recursive: true, force: true });
	});

	const post = (path: string, values: Record<string, string>) => {
		const body = new URLSearchParams({ _csrf: user.csrf, ...values });
		return fetch(`${base}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, Cookie: user.cookie },
			body,
		});
	};
	const get = async (path: string) => (await fetch(`${base}${path}`, { headers: { Cookie: user.cookie } })).text();
	const lastId = (res: Response) => Number(res.headers.get("Location")!.split("/").pop());
	const plan = (extra: Record<string, string> = {}) => ({
		destination: String(destinationId),
		preset: "0 3 * * *",
		cron: "",
		keep_daily: "1",
		keep_weekly: "0",
		keep_monthly: "0",
		enabled: "1",
		...extra,
	});
	const sharePath = () => `/hosts/${hostId}/shares/${shareId}/backups`;

	test("the shares tab links to backups, and a destination is added for them", async () => {
		expect(await get(`/hosts/${hostId}?tab=shares`)).toContain(`/hosts/${hostId}/shares/${shareId}/backups`);
		const res = await post("/backups/destinations", { name: "Offsite", kind: "local", path: dest });
		expect(res.status).toBe(303);
		destinationId = lastId(res);
		expect(await get(sharePath())).toContain("Incremental backups of media");
	});

	let first = 0;
	test("a backup runs from the form, and a second one stores only what changed", async () => {
		const res = await post(sharePath(), plan({ intent: "run" }));
		expect(res.status).toBe(303);
		first = lastId(res);
		expect(await shareBackups.jobs.wait(`sharebackup:${first}`)).toBe(true);
		const one = (await getShareBackup(first))!;
		expect(one).toMatchObject({ status: "ok", trigger: "manual", files: 2, bytes: 300_005, newBytes: 300_005 });
		expect(one.repo).toMatch(new RegExp(`^rabbithop/shares/nas-${hostId}/media-${shareId}-[A-Za-z0-9]+$`));
		expect(await getSharePlan(shareId)).toMatchObject({ keepDaily: 1, enabled: true, includeRecycle: false });
		expect(await get(`${sharePath()}/${first}`)).toContain("Browse and restore");

		writeFileSync(join(folder, "notes.txt"), "hello again");
		const again = await post(sharePath(), plan({ intent: "run" }));
		const second = lastId(again);
		expect(await shareBackups.jobs.wait(`sharebackup:${second}`)).toBe(true);
		const two = (await getShareBackup(second))!;
		expect(two).toMatchObject({ status: "ok", files: 2, newBytes: 11 });
		// Keep daily 1: both ran today, so retention removed the first snapshot and the pieces only it needed.
		expect((await getShareBackup(first))!.deletedAt).not.toBeNull();
		expect(await listSnapshots(new FileStore(dest), two.repo)).toEqual([two.snapshot!]);
		expect(two.output).toContain("Removing 1 snapshot(s) the plan no longer keeps");
		first = second;
	});

	test("browsing shows the files, and a restore writes a new folder in the share", async () => {
		const root = await get(`${sharePath()}/${first}/browse`);
		expect(root).toContain("notes.txt");
		expect(root).toContain("movies/");
		expect(await get(`${sharePath()}/${first}/browse?path=movies`)).toContain("film.mkv");
		expect(await get(`${sharePath()}/${first}/restore?path=movies`)).toContain("Restored ");

		const bad = await post(`${sharePath()}/${first}/restore`, { path: "movies", where: "share", name: "../escape", target: "" });
		expect(await bad.text()).toContain("Use a plain folder name");
		const res = await post(`${sharePath()}/${first}/restore`, { path: "movies", where: "share", name: "Restored test", target: "" });
		expect(res.status).toBe(303);
		const taskId = lastId(res);
		expect(await shareBackups.jobs.wait(`sharetask:${taskId}`)).toBe(true);
		expect((await getShareTask(taskId))!).toMatchObject({ kind: "restore", status: "ok", detail: "movies to /srv/tank/media/Restored test" });
		expect(readdirSync(join(folder, "Restored test"))).toEqual(["movies"]);
		expect(readFileSync(join(folder, "Restored test", "movies", "film.mkv")).length).toBe(300_000);

		// The same folder again would mix two restores, so it is refused.
		const twice = await post(`${sharePath()}/${first}/restore`, { path: "movies", where: "share", name: "Restored test", target: "" });
		const second = lastId(twice);
		expect(await shareBackups.jobs.wait(`sharetask:${second}`)).toBe(false);
		expect((await getShareTask(second))!.output).toContain("not an empty folder");
	});

	test("the agent runs one job at a time on a share's backup folder, also when the controller lost track of one", async () => {
		const backup = (await getShareBackup(first))!;
		const { getDestination } = await import("../src/controller/db/backups.ts");
		const destination = (await getDestination(destinationId))!;
		const target = { destination: destination.config, key: destination.key, repo: backup.repo };
		await session.handle("sharebackup.run", { ...target, stream: "lockcheck01", share: "/srv/tank/media", excludeRecycle: true });
		await expect(session.handle("sharebackup.prune", { ...target, stream: "lockcheck02", remove: [] })).rejects.toThrow("still running on the host");
		const end = Date.now() + 8000;
		for (;;) {
			try {
				await session.handle("sharebackup.verify", { ...target, stream: "lockcheck03", snapshot: backup.snapshot, full: false });
				break;
			} catch (err) {
				if (Date.now() > end) throw err;
				await Bun.sleep(25);
			}
		}
		await expect(session.handle("sharebackup.run", { ...target, stream: "lockcheck04", share: "/etc", excludeRecycle: true })).rejects.toThrow(
			"not shared here",
		);
		await expect(session.handle("sharebackup.verify", { ...target, repo: "../../etc", stream: "lockcheck05", snapshot: backup.snapshot })).rejects.toThrow(
			"Bad repository folder",
		);
		// Let the checks above end before the next test starts its own jobs.
		await Bun.sleep(300);
	});

	test("files come back to a folder on the host when the share itself is gone", async () => {
		const backup = (await getShareBackup(first))!;
		const { getDestination } = await import("../src/controller/db/backups.ts");
		const destination = (await getDestination(destinationId))!;
		const target = { destination: destination.config, key: destination.key, repo: backup.repo, share: "/srv/tank/gone", snapshot: backup.snapshot, path: "" };
		const into = join(work, "after-the-disk-died");
		await session.handle("sharebackup.restore", { ...target, target: into, stream: "diskgone01" });
		const end = Date.now() + 8000;
		while (!existsSync(join(into, "notes.txt")) && Date.now() < end) await Bun.sleep(25);
		await Bun.sleep(300);
		expect(readFileSync(join(into, "movies", "film.mkv"))).toEqual(readFileSync(join(folder, "movies", "film.mkv")));
		// A folder inside the share still needs the share.
		await expect(session.handle("sharebackup.restore", { ...target, target: "inside", stream: "diskgone02" })).rejects.toThrow("not shared here");
	});

	test("a check and a full read back pass", async () => {
		for (const full of ["0", "1"]) {
			const res = await post(`${sharePath()}/${first}/verify`, { full });
			const taskId = lastId(res);
			expect(await shareBackups.jobs.wait(`sharetask:${taskId}`)).toBe(true);
			expect(await get(`${sharePath()}/${first}/tasks/${taskId}`)).toContain(
				full === "1" ? "Every piece decrypts and matches its id" : "Every piece is stored",
			);
		}
	});

	test("the destination cannot be removed while the share uses it", async () => {
		await post(`/backups/destinations/${destinationId}/delete`, {});
		expect(await get(`/backups/destinations/${destinationId}`)).toContain("Offsite");
	});

	test("a due plan runs on the tick", async () => {
		await sql`UPDATE share_backup_plans SET next_run_at = ${new Date(Date.now() - 60_000).toISOString()} WHERE share_id = ${shareId}`;
		expect(await shareBackups.tick()).toBe(1);
		const [latest] = await listShareBackups(shareId);
		expect(latest!.trigger).toBe("schedule");
		expect(await shareBackups.jobs.wait(`sharebackup:${latest!.id}`)).toBe(true);
		first = latest!.id;
	});

	test("deleting a snapshot removes it from the destination", async () => {
		const backup = (await getShareBackup(first))!;
		const res = await post(`${sharePath()}/${first}/delete`, {});
		const taskId = lastId(res);
		expect(await shareBackups.jobs.wait(`sharetask:${taskId}`)).toBe(true);
		expect((await getShareBackup(first))!.deletedAt).not.toBeNull();
		expect(existsSync(join(dest, backup.repo, "snapshots", backup.snapshot!))).toBe(false);
	});
});
