import type { JobProgress } from "../src/shared/progress.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptStream, encryptStream, generateKey } from "../src/agent/backup/crypto.ts";
import {
	MANIFEST,
	checkRestorePaths,
	deleteBackup,
	detectEngine,
	fileName,
	listItems,
	restoreBackup,
	runBackup,
	testDestination,
	verifyBackup,
	type BackupRuntime,
} from "../src/agent/backup/runner.ts";
import { FileStore, mountCommand, MountedStore, S3Store, safeKey } from "../src/agent/backup/stores.ts";
import type { BackupItem, DestinationConfig } from "../src/shared/protocol.ts";
import { FakeS3 } from "./fake-s3.ts";

const root = mkdtempSync(join(tmpdir(), "dm-backup-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const bytes = async (stream: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(stream).arrayBuffer());

describe("encryption", () => {
	test("round trips across chunk borders and refuses changes", async () => {
		const key = generateKey();
		const data = crypto.getRandomValues(new Uint8Array(2 * 1024 * 1024 + 77));
		const sealed = await bytes(new Blob([data]).stream().pipeThrough(encryptStream(key)));
		expect(Buffer.from(sealed.subarray(0, 8)).toString()).toBe("DMBAK001");
		expect(await bytes(new Blob([sealed]).stream().pipeThrough(decryptStream(key)))).toEqual(data);
		const cut = sealed.slice(0, sealed.length - 10);
		await expect(bytes(new Blob([cut]).stream().pipeThrough(decryptStream(key)))).rejects.toThrow("ends early");
		const flipped = sealed.slice();
		flipped[100]! ^= 1;
		await expect(bytes(new Blob([flipped]).stream().pipeThrough(decryptStream(key)))).rejects.toThrow("changed or the key is wrong");
		await expect(bytes(new Blob([sealed]).stream().pipeThrough(decryptStream(generateKey())))).rejects.toThrow("key is wrong");
		await expect(bytes(new Blob([new TextEncoder().encode("hello world, not a backup")]).stream().pipeThrough(decryptStream(key)))).rejects.toThrow(
			"not a backup file",
		);
	});
});

test("the decrypt command accepts a recovery key that starts with a dash", async () => {
	const key = `-${"A".repeat(42)}`;
	const file = join(root, "dash-key.dmbak");
	writeFileSync(file, await bytes(new Blob(["hello from backup"]).stream().pipeThrough(encryptStream(key))));
	const proc = Bun.spawnSync([process.execPath, "run", "src/agent/index.ts", "decrypt", "--key", key, file], {
		cwd: join(import.meta.dir, ".."),
	});
	expect(proc.exitCode).toBe(0);
	expect(proc.stdout.toString()).toBe("hello from backup");
});

test("helpers", () => {
	expect(detectEngine("postgres:17.2-alpine")).toBe("postgres");
	expect(detectEngine("docker.io/library/mariadb:11.4")).toBe("mysql");
	expect(detectEngine("ghcr.io/x/postgres-exporter:1")).toBeNull();
	expect(fileName({ id: "volume:shop_data", kind: "volume" })).toMatch(/^volume-shop_data-[0-9a-f]{8}\.tar\.gz\.dmbak$/);
	expect(fileName({ id: "files", kind: "files" })).toBe("stack-files.tar.gz.dmbak");
	expect(() => safeKey("../etc/passwd")).toThrow();
	expect(safeKey("/a/b/../c")).toBe("a/c");
	const tmp = "/tmp/x";
	expect(mountCommand({ kind: "nfs", export: "nas:/backups" }, tmp, null)).toEqual(["mount", "-t", "nfs", "-o", "rw,nfsvers=4", "nas:/backups", tmp]);
	expect(mountCommand({ kind: "smb", share: "//nas/backup", username: "u", password: "p" }, tmp, "/c")).toEqual([
		"mount",
		"-t",
		"cifs",
		"-o",
		"credentials=/c,vers=3.0,uid=0,gid=0,file_mode=0600,dir_mode=0700",
		"//nas/backup",
		tmp,
	]);
	expect(() => mountCommand({ kind: "nfs", export: "nas:/x", options: "rw;rm -rf /" }, tmp, null)).toThrow("not allowed");
	expect(() => mountCommand({ kind: "smb", share: "nas/backup", username: "u", password: "p" }, tmp, "/c")).toThrow("//server/share");
});

test("detects a SQLite database in a bind mount and snapshots committed WAL data while running", async () => {
	const project = join(root, "sqlite-stack");
	const data = join(project, "data");
	const destination: DestinationConfig = { kind: "local", path: join(root, "sqlite-backups") };
	mkdirSync(data, { recursive: true });
	writeFileSync(join(project, "compose.yaml"), "services:\n  app:\n    image: app:latest\n    volumes:\n      - ./data:/app/data\n");
	const source = join(data, "state.custom");
	const writer = new Database(source);
	try {
		writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE events(value TEXT); INSERT INTO events VALUES ('first')");
		const runtime: BackupRuntime = {
			projectMounts: async () => [
				{
					id: "app",
					name: "app",
					service: "app",
					image: "app:latest",
					state: "running",
					mounts: [{ type: "bind", name: null, source: data, destination: "/app/data", rw: true }],
				},
			],
			volumeMountpoint: async () => data,
			action: async () => {
				throw new Error("The container should keep running");
			},
			cli: async () => "docker",
			socket: "/tmp/docker.sock",
		};
		const items = await listItems(runtime, "sqlite-stack", project, "compose.yaml");
		const snapshot = items.find((item) => item.kind === "sqlite");
		expect(snapshot).toMatchObject({ id: `sqlite:${source}`, path: source });
		writer.exec("INSERT INTO events VALUES ('second')");
		const key = generateKey();
		const set = "dm/sqlite/1";
		const result = await runBackup(
			runtime,
			{ destination, key, set, project: "sqlite-stack", directory: project, items: [snapshot!], mode: "live", host: "h" },
			() => {},
		);
		expect(result.items).toHaveLength(1);
		await verifyBackup({ destination, key, set }, () => {});
		const store = new FileStore(destination.path);
		const gunzip = new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
		const plain = await bytes(store.read(`${set}/${result.items[0]!.file}`).pipeThrough(decryptStream(key)).pipeThrough(gunzip));
		const recovered = Database.deserialize(plain, { readonly: true });
		try {
			expect(recovered.query("SELECT value FROM events ORDER BY rowid").all()).toEqual([{ value: "first" }, { value: "second" }]);
		} finally {
			recovered.close();
		}
		let output = "";
		await restoreBackup(runtime, { destination, key, set, project: "sqlite-stack", directory: project, items: [snapshot!.id] }, (line) => {
			output += line;
		});
		expect(output).toContain("Place its decrypted .db file after stopping the application");
		expect(writer.query("SELECT count(*) AS count FROM events").get()).toEqual({ count: 2 });
	} finally {
		writer.close();
	}
});

test("SMB credentials are written to a private file and removed after mounting", async () => {
	const calls: string[][] = [];
	let seen = "";
	const store = new MountedStore({ kind: "smb", share: "//nas/backup", username: "me", password: "s3cret", path: "host1" }, async (cmd) => {
		calls.push(cmd);
		if (cmd[0] === "mount") {
			const file = cmd[4]!.split(",")[0]!.slice("credentials=".length);
			seen = readFileSync(file, "utf8");
		}
		return { code: 0, output: "" };
	});
	await store.open();
	expect(seen).toBe("username=me\npassword=s3cret\n");
	expect(calls[0]!.join(" ")).not.toContain("s3cret");
	const file = calls[0]![4]!.split(",")[0]!.slice("credentials=".length);
	expect(existsSync(file)).toBe(false);
	await store.close();
	expect(calls[1]![0]).toBe("umount");
});

describe("backup and restore with real tar", () => {
	const volume = join(root, "volumes", "shop_data", "_data");
	const bind = join(root, "srv", "shop", "uploads");
	const stackDir = join(root, "srv", "shop");
	const dest = join(root, "dest");
	mkdirSync(join(volume, "sub"), { recursive: true });
	mkdirSync(bind, { recursive: true });
	writeFileSync(join(volume, "db.bin"), crypto.getRandomValues(new Uint8Array(300_000)));
	writeFileSync(join(volume, "sub", "note.txt"), "hello");
	writeFileSync(join(bind, "logo.png"), "png");
	writeFileSync(join(stackDir, "compose.yaml"), "services: {}\n");
	writeFileSync(join(stackDir, ".env"), "SECRET=1\n");
	const dumpCli = join(root, "fake-docker.sh");
	writeFileSync(dumpCli, '#!/bin/sh\nif [ "$2" = "broken-db" ]; then echo "connection refused" >&2; exit 2; fi\necho "-- dump of $2"\n', { mode: 0o755 });

	const actions: string[] = [];
	const state = new Map([["c1", "running"]]);
	const runtime: BackupRuntime = {
		socket: "/tmp/none.sock",
		projectMounts: async () => [
			{
				id: "c1",
				name: "shop-web-1",
				service: "web",
				image: "nginx:1.27",
				state: state.get("c1")!,
				mounts: [
					{ type: "volume", name: "shop_data", source: volume, destination: "/data", rw: true },
					{ type: "bind", name: null, source: bind, destination: "/uploads", rw: true },
					{ type: "bind", name: null, source: "/etc/localtime", destination: "/etc/localtime", rw: false },
				],
			},
			{ id: "c2", name: "shop-db-1", service: "db", image: "postgres:17.2", state: "running", mounts: [] },
		],
		volumeMountpoint: async () => volume,
		action: async (id, action) => {
			actions.push(`${action} ${id}`);
			state.set(id, action === "stop" ? "exited" : "running");
		},
		cli: async () => dumpCli,
	};
	const key = generateKey();
	const destination: DestinationConfig = { kind: "local", path: dest };
	let items: BackupItem[] = [];

	test("items are the stack files, volumes, real folders and databases", async () => {
		items = await listItems(runtime, "shop", stackDir, "compose.yaml");
		expect(items.map((i) => i.id)).toEqual(["files", "volume:shop_data", `bind:${bind}`, "dump:db"]);
		expect(items[0]!.requirements).toContain("Host-provided mount /etc/localtime → /etc/localtime");
		expect(items[3]).toMatchObject({ kind: "dump", container: "shop-db-1", engine: "postgres" });
	});

	test("relative bind folders, bind files and Compose dependencies are saved and restored", async () => {
		const project = join(root, "complete-stack");
		const uploads = join(project, "uploads");
		const config = join(project, "app.conf");
		const environment = join(project, "service.env");
		const build = join(project, "build");
		mkdirSync(uploads, { recursive: true });
		mkdirSync(build, { recursive: true });
		writeFileSync(join(uploads, "photo.txt"), "original photo");
		writeFileSync(config, "original config");
		writeFileSync(environment, "VALUE=original\n");
		writeFileSync(join(build, "Dockerfile"), "FROM scratch\n");
		writeFileSync(
			join(project, "compose.yaml"),
			`services:
  app:
    build: ./build
    env_file: ./service.env
    volumes:
      - ./uploads:/uploads
      - ./app.conf:/etc/app.conf
`,
		);
		const local: BackupRuntime = {
			...runtime,
			projectMounts: async () => [
				{
					id: "c3",
					name: "complete-app-1",
					service: "app",
					image: "app:latest",
					state: "exited",
					mounts: [
						{ type: "bind", name: null, source: uploads, destination: "/uploads", rw: true },
						{ type: "bind", name: null, source: config, destination: "/etc/app.conf", rw: true },
					],
				},
			],
		};
		const found = await listItems(local, "complete", project, "compose.yaml");
		expect(new Set(found.map((item) => item.id))).toEqual(new Set(["files", `bind:${build}`, `bind:${uploads}`, `file:${config}`, `file:${environment}`]));
		const set = "dm/h/complete/1";
		const reports: JobProgress[] = [];
		await runBackup(
			local,
			{ destination, key, set, project: "complete", directory: project, items: found, mode: "stop", host: "h" },
			() => {},
			undefined,
			(progress) => reports.push(progress),
		);
		// Each item is a part of the count, and bytes only go up.
		expect(reports.length).toBeGreaterThan(0);
		expect(new Set(reports.map((report) => report.part?.[1]))).toEqual(new Set([found.length]));
		expect(reports.every((report, i) => report.unit === "bytes" && (i === 0 || report.done >= reports[i - 1]!.done))).toBe(true);
		expect(reports.at(-1)!.done).toBeGreaterThanOrEqual("original photo".length);
		writeFileSync(join(uploads, "photo.txt"), "changed");
		writeFileSync(config, "changed");
		writeFileSync(environment, "VALUE=changed\n");
		const restoring: JobProgress[] = [];
		await restoreBackup(
			local,
			{ destination, key, set, project: "complete", directory: project, items: found.map((item) => item.id) },
			() => {},
			undefined,
			(progress) => restoring.push(progress),
		);
		// The restore checks what it will unpack first, then unpacks it, each counted against a known total.
		expect(restoring.some((report) => report.label?.startsWith("Checking"))).toBe(true);
		expect(restoring.some((report) => report.label?.startsWith("Unpacking"))).toBe(true);
		expect(restoring.every((report) => report.total !== null && report.done <= report.total)).toBe(true);
		expect(readFileSync(join(uploads, "photo.txt"), "utf8")).toBe("original photo");
		expect(readFileSync(config, "utf8")).toBe("original config");
		expect(readFileSync(environment, "utf8")).toBe("VALUE=original\n");
		const mapped = join(project, "mapped", "app.conf");
		await restoreBackup(
			local,
			{ destination, key, set, project: "complete", directory: project, items: [`file:${config}`], mappings: { [`file:${config}`]: mapped } },
			() => {},
		);
		expect(readFileSync(mapped, "utf8")).toBe("original config");
		await verifyBackup({ destination, key, set }, () => {});
	});

	test("a stack built from its own folder restores into another stack folder", async () => {
		const project = join(root, "built-stack");
		mkdirSync(join(project, "data"), { recursive: true });
		writeFileSync(join(project, "Dockerfile"), "FROM scratch\n");
		writeFileSync(join(project, "data", "state.txt"), "saved");
		writeFileSync(join(project, "compose.yaml"), "services:\n  app:\n    build: .\n    volumes:\n      - ./data:/data\n");
		const local: BackupRuntime = {
			...runtime,
			projectMounts: async () => [
				{
					id: "b1",
					name: "built-app-1",
					service: "app",
					image: "built-app",
					state: "exited",
					mounts: [{ type: "bind", name: null, source: join(project, "data"), destination: "/data", rw: true }],
				},
			],
		};
		const found = await listItems(local, "built", project, "compose.yaml");
		expect(found.find((item) => item.id === `bind:${project}`)?.relativePath).toBe("");
		expect(found.find((item) => item.id === `bind:${project}/data`)?.relativePath).toBe("data");
		const set = "dm/h/built/1";
		await runBackup(local, { destination, key, set, project: "built", directory: project, items: found, mode: "stop", host: "h" }, () => {});
		const moved = join(root, "elsewhere", "built");
		mkdirSync(moved, { recursive: true });
		writeFileSync(join(moved, "compose.yaml"), "rewritten\n");
		const local2: BackupRuntime = { ...local, projectMounts: async () => [] };
		await restoreBackup(
			local2,
			{ destination, key, set, project: "built", directory: moved, items: [`bind:${project}`, `bind:${project}/data`], mappings: {} },
			() => {},
		);
		expect(readFileSync(join(moved, "Dockerfile"), "utf8")).toBe("FROM scratch\n");
		expect(readFileSync(join(moved, "data", "state.txt"), "utf8")).toBe("saved");
		expect(readFileSync(join(project, "data", "state.txt"), "utf8")).toBe("saved");
	});

	test("a transfer target path is free only when missing or an empty folder", async () => {
		const empty = join(root, "free", "empty");
		const used = join(root, "free", "used");
		mkdirSync(empty, { recursive: true });
		mkdirSync(used, { recursive: true });
		writeFileSync(join(used, "x"), "x");
		writeFileSync(join(root, "free", "file"), "x");
		const paths = [join(root, "free", "missing"), empty, used, join(root, "free", "file"), "/proc/x", "relative", "/", `${empty}/../used`];
		expect(await checkRestorePaths(paths)).toEqual([
			{ path: paths[0]!, state: "missing" },
			{ path: empty, state: "empty" },
			{ path: used, state: "used" },
			{ path: paths[3]!, state: "used" },
			{ path: "/proc/x", state: "unsafe" },
			{ path: "relative", state: "unsafe" },
			{ path: "/", state: "unsafe" },
			{ path: paths[7]!, state: "unsafe" },
		]);
	});

	test("a missing local Compose dependency prevents an incomplete backup", async () => {
		const project = join(root, "incomplete-stack");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "compose.yaml"), "services:\n  app:\n    image: alpine\n    env_file: ./missing.env\n");
		await expect(listItems(runtime, "shop", project, "compose.yaml")).rejects.toThrow("missing or is not a regular file or folder");
	});

	test("duplicate Compose keys are refused instead of silently choosing one", async () => {
		const project = join(root, "duplicate-stack");
		mkdirSync(project, { recursive: true });
		writeFileSync(join(project, "compose.yaml"), "services:\n  app:\n    env_file: ./first.env\n    env_file: ./second.env\n");
		await expect(listItems(runtime, "shop", project, "compose.yaml")).rejects.toThrow("Map keys must be unique");
	});

	test("a custom Compose filename is included in stack files", async () => {
		const project = join(root, "custom-compose");
		mkdirSync(project);
		const composeFile = join(project, "production.yaml");
		writeFileSync(composeFile, "services:\n  app:\n    image: alpine\n");
		const local: BackupRuntime = {
			...runtime,
			projectMounts: async () => [{ id: "custom", name: "custom-app", service: "app", image: "alpine", state: "exited", mounts: [] }],
		};
		const found = await listItems(local, "custom", project, "production.yaml");
		expect(found.map((item) => item.id)).toEqual(["files"]);
		const set = "dm/h/custom/1";
		await runBackup(
			local,
			{ destination, key, set, project: "custom", directory: project, file: "production.yaml", items: found, mode: "stop", host: "h" },
			() => {},
		);
		rmSync(composeFile);
		await restoreBackup(local, { destination, key, set, project: "custom", directory: project, items: ["files"] }, () => {});
		expect(readFileSync(composeFile, "utf8")).toContain("image: alpine");
	});

	test("a failed replacement rolls earlier restored folders back", async () => {
		const first = join(root, "rollback-first");
		const second = join(root, "rollback-second");
		mkdirSync(first);
		mkdirSync(second);
		writeFileSync(join(first, "state.txt"), "saved first");
		writeFileSync(join(second, "state.txt"), "saved second");
		const selected: BackupItem[] = [first, second].map((path) => ({ id: `bind:${path}`, kind: "bind", label: path, path }));
		const actions: string[] = [];
		let sabotage = false;
		const local: BackupRuntime = {
			...runtime,
			projectMounts: async () => [{ id: "rollback", name: "rollback-app", service: "app", image: "alpine", state: "running", mounts: [] }],
			action: async (_id, action) => {
				actions.push(action);
				if (action === "stop" && sabotage) {
					const stage = readdirSync(root).find((name) => name.startsWith("rollback-second.dm-restore-"));
					if (stage) rmSync(join(root, stage), { recursive: true, force: true });
				}
			},
		};
		const set = "dm/h/rollback/1";
		await runBackup(local, { destination, key, set, project: "rollback", directory: null, items: selected, mode: "live", host: "h" }, () => {});
		writeFileSync(join(first, "state.txt"), "current first");
		writeFileSync(join(second, "state.txt"), "current second");
		sabotage = true;
		await expect(
			restoreBackup(local, { destination, key, set, project: "rollback", directory: null, items: selected.map((item) => item.id) }, () => {}),
		).rejects.toThrow();
		expect(readFileSync(join(first, "state.txt"), "utf8")).toBe("current first");
		expect(readFileSync(join(second, "state.txt"), "utf8")).toBe("current second");
		expect(actions).toEqual(["stop", "start"]);
	});

	test("new backups use format 2 and old format 1 remains restorable", async () => {
		const path = join(root, "legacy-folder");
		mkdirSync(path);
		writeFileSync(join(path, "state.txt"), "saved");
		const item: BackupItem = { id: `bind:${path}`, kind: "bind", label: "legacy folder", path };
		const set = "dm/h/legacy/1";
		await runBackup(runtime, { destination, key, set, project: "legacy", directory: null, items: [item], mode: "live", host: "h" }, () => {});
		const manifestPath = join(dest, set, MANIFEST);
		const unpack = async () =>
			JSON.parse(
				await new Response(
					new Blob([readFileSync(manifestPath)])
						.stream()
						.pipeThrough(decryptStream(key))
						.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>),
				).text(),
			) as { format: number };
		const manifest = await unpack();
		expect(manifest.format).toBe(2);
		manifest.format = 1;
		writeFileSync(
			manifestPath,
			await bytes(
				new Blob([JSON.stringify(manifest)])
					.stream()
					.pipeThrough(new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>)
					.pipeThrough(encryptStream(key)),
			),
		);
		writeFileSync(join(path, "state.txt"), "changed");
		await restoreBackup(runtime, { destination, key, set, project: "legacy", directory: null, items: [item.id] }, () => {});
		expect(readFileSync(join(path, "state.txt"), "utf8")).toBe("saved");
		actions.length = 0;
	});

	test("a stop mode backup dumps first, stops, saves everything encrypted and starts again", async () => {
		let out = "";
		const result = await runBackup(
			runtime,
			{ destination, key, set: "dm/h/shop/1", project: "shop", directory: stackDir, items, mode: "stop", host: "h" },
			(t) => (out += t),
		);
		expect(result.items.map((i) => i.id)).toEqual(["dump:db", "files", "volume:shop_data", `bind:${bind}`]);
		expect(actions).toEqual(["stop c1", "stop c2", "start c1", "start c2"]);
		expect(out.indexOf("Dumping")).toBeLessThan(out.indexOf("Stopping"));
		const files = (await new FileStore(dest).list("dm/h/shop/1")).map((f) => f.key.split("/").pop());
		expect(files).toContain("manifest.json.dmbak");
		const raw = readFileSync(join(dest, "dm/h/shop/1", fileName({ id: "files", kind: "files" })));
		expect(raw.includes(Buffer.from("SECRET=1"))).toBe(false);
		expect(await testDestination(destination)).toContain("Wrote and read");
	});

	test("verify checks every file and notices a change", async () => {
		let out = "";
		await verifyBackup({ destination, key, set: "dm/h/shop/1" }, (t) => (out += t));
		expect(out).toContain("Every file decrypts and matches.");
		const file = join(dest, "dm/h/shop/1", fileName({ id: "volume:shop_data", kind: "volume" }));
		const copy = readFileSync(file);
		const bad = Buffer.from(copy);
		bad[bad.length - 30]! ^= 1;
		writeFileSync(file, bad);
		await expect(verifyBackup({ destination, key, set: "dm/h/shop/1" }, () => {})).rejects.toThrow();
		actions.length = 0;
		await expect(
			restoreBackup(runtime, { destination, key, set: "dm/h/shop/1", project: "shop", directory: stackDir, items: ["volume:shop_data"] }, () => {}),
		).rejects.toThrow();
		expect(actions).toEqual([]);
		writeFileSync(file, copy);
	});

	test("restore puts the data back exactly and keeps the dump aside", async () => {
		writeFileSync(join(volume, "sub", "note.txt"), "changed");
		writeFileSync(join(volume, "extra.txt"), "new file");
		rmSync(join(bind, "logo.png"));
		writeFileSync(join(stackDir, ".env"), "SECRET=2\n");
		writeFileSync(join(stackDir, "keep.txt"), "other file");
		actions.length = 0;
		let out = "";
		await restoreBackup(
			runtime,
			{ destination, key, set: "dm/h/shop/1", project: "shop", directory: stackDir, items: items.map((i) => i.id) },
			(t) => (out += t),
		);
		expect(readFileSync(join(volume, "sub", "note.txt"), "utf8")).toBe("hello");
		expect(existsSync(join(volume, "extra.txt"))).toBe(false);
		expect(readFileSync(join(bind, "logo.png"), "utf8")).toBe("png");
		expect(readFileSync(join(stackDir, ".env"), "utf8")).toBe("SECRET=1\n");
		expect(readFileSync(join(stackDir, "keep.txt"), "utf8")).toBe("other file");
		expect(out).toContain("is kept in the backup");
		expect(actions).toEqual(["stop c1", "stop c2", "start c1", "start c2"]);
	});

	test("a failing dump leaves nothing half written and restarts nothing it did not stop", async () => {
		const broken: BackupItem = { id: "dump:db", kind: "dump", label: "dump", container: "broken-db", engine: "postgres" };
		const store = new FileStore(dest);
		let closed = false;
		actions.length = 0;
		await expect(
			runBackup(
				runtime,
				{ destination, key, set: "dm/h/shop/2", project: "shop", directory: stackDir, items: [broken, items[1]!], mode: "stop", host: "h" },
				() => {},
				async () => ({
					writer: (key) => store.writer(key),
					read: (key) => store.read(key),
					list: (prefix) => store.list(prefix),
					keys: (prefix) => store.keys(prefix),
					put: (key, data) => store.put(key, data),
					get: (key) => store.get(key),
					delete: (key) => store.delete(key),
					remove: (prefix) => store.remove(prefix),
					close: async () => {
						closed = true;
					},
				}),
			),
		).rejects.toThrow("connection refused");
		expect(closed).toBe(true);
		expect(await new FileStore(dest).list("dm/h/shop/2")).toEqual([]);
		expect(actions).toEqual([]);
		await deleteBackup({ destination, set: "dm/h/shop/1" });
		expect(existsSync(join(dest, "dm/h/shop/1"))).toBe(false);
	});
});

describe("S3 through Bun.S3Client", () => {
	const s3 = new FakeS3();
	afterAll(() => s3.stop());
	const config: DestinationConfig = {
		kind: "s3",
		endpoint: s3.endpoint,
		region: "us-east-1",
		bucket: "backups",
		accessKeyId: "ak",
		secretAccessKey: "sk",
		prefix: "team/",
	};

	test("writes, lists, reads and deletes under the prefix", async () => {
		const store = new S3Store(config as Extract<DestinationConfig, { kind: "s3" }>);
		const writer = await store.writer("a/b.bin");
		const big = crypto.getRandomValues(new Uint8Array(20 * 1024 * 1024));
		await writer.write(big);
		await writer.end();
		expect([...s3.objects.keys()]).toEqual(["team/a/b.bin"]);
		expect(await store.list("a")).toEqual([{ key: "a/b.bin", size: big.length }]);
		expect(await bytes(store.read("a/b.bin"))).toEqual(big);
		await store.remove("a");
		expect(s3.objects.size).toBe(0);
		expect(await testDestination(config)).toBe("Wrote, read and deleted a test file.");
	}, 30_000);

	test("a backup to S3 restores and verifies", async () => {
		const dir = join(root, "s3src");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "a.txt"), "from s3");
		const runtime: BackupRuntime = {
			socket: "",
			projectMounts: async () => [],
			volumeMountpoint: async () => dir,
			action: async () => {},
			cli: async () => "docker",
		};
		const key = generateKey();
		const item: BackupItem = { id: `bind:${dir}`, kind: "bind", label: "folder", path: dir };
		await runBackup(runtime, { destination: config, key, set: "dm/1", project: "p", directory: null, items: [item], mode: "live", host: "h" }, () => {});
		expect([...s3.objects.keys()].every((k) => k.startsWith("team/dm/1/"))).toBe(true);
		writeFileSync(join(dir, "a.txt"), "changed");
		await restoreBackup(runtime, { destination: config, key, set: "dm/1", project: "p", directory: null, items: [item.id] }, () => {});
		expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("from s3");
		await verifyBackup({ destination: config, key, set: "dm/1" }, () => {});
	}, 30_000);
});
