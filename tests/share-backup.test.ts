import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKey } from "../src/agent/backup/crypto.ts";
import {
	backupFolder,
	browseSnapshot,
	CHUNK_SIZE,
	comparePaths,
	listSnapshots,
	pruneRepo,
	restoreFolder,
	safeRelative,
	verifySnapshot,
} from "../src/agent/backup/repo.ts";
import { FileStore, S3Store } from "../src/agent/backup/stores.ts";
import type { DestinationConfig } from "../src/shared/protocol.ts";
import { FakeS3 } from "./fake-s3.ts";

const work = mkdtempSync(join(tmpdir(), "dm-share-backup-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const random = (size: number) => {
	const out = new Uint8Array(size);
	for (let i = 0; i < size; i += 65536) out.set(crypto.getRandomValues(new Uint8Array(Math.min(65536, size - i))), i);
	return out;
};

/** Every file, folder and link under a folder, with contents, for comparing a restore with its source. */
function tree(root: string, rel = ""): Record<string, string> {
	const out: Record<string, string> = {};
	for (const name of readdirSync(join(root, rel)).sort()) {
		const path = rel ? `${rel}/${name}` : name;
		const info = lstatSync(join(root, path));
		if (info.isSymbolicLink()) out[path] = `link:${readlinkSync(join(root, path))}`;
		else if (info.isDirectory()) {
			out[path] = `dir:${(info.mode & 0o777).toString(8)}`;
			Object.assign(out, tree(root, path));
		} else out[path] = `file:${(info.mode & 0o777).toString(8)}:${new Bun.CryptoHasher("sha256").update(readFileSync(join(root, path))).digest("hex")}`;
	}
	return out;
}

describe("paths", () => {
	test("sort the way a sorted walk visits them", () => {
		const paths = ["a.txt", "a/b", "a", "a/b/c", "b", "a/a"];
		expect(paths.sort(comparePaths)).toEqual(["a", "a/a", "a/b", "a/b/c", "a.txt", "b"]);
	});

	test("unsafe ones are refused", () => {
		for (const bad of ["", "/etc", "a/../b", "a//b", ".", "a/.", "x\0y"]) expect(safeRelative(bad)).toBe(false);
		expect(safeRelative("Photos/2024/a.jpg")).toBe(true);
	});
});

describe("an incremental share backup to a folder", () => {
	const share = join(work, "share");
	const destDir = join(work, "dest");
	const destination: DestinationConfig = { kind: "local", path: destDir };
	const key = generateKey();
	const repo = "rabbithop/shares/nas-1/photos-3";
	const input = { destination, key, repo, root: share, share: "/srv/photos", host: "nas", excludeRecycle: true };
	const big = random(CHUNK_SIZE * 2 + 12345);
	let first = "";
	let second = "";

	test("the first backup stores everything, encrypted", async () => {
		mkdirSync(join(share, "2024/summer"), { recursive: true });
		mkdirSync(join(share, ".recycle/anna"), { recursive: true });
		writeFileSync(join(share, "2024/summer/beach.jpg"), big);
		writeFileSync(join(share, "2024/notes.txt"), "a secret holiday plan\n".repeat(200));
		writeFileSync(join(share, "empty"), "");
		writeFileSync(join(share, "copy.jpg"), big);
		writeFileSync(join(share, ".recycle/anna/old.txt"), "gone");
		writeFileSync(join(share, ".dm-upload-abc"), "half an upload");
		chmodSync(join(share, "2024/notes.txt"), 0o640);
		symlinkSync("/etc/shadow", join(share, "escape"));
		const lines: string[] = [];
		const result = await backupFolder(input, (t) => lines.push(t));
		first = result.snapshot;
		expect(result.files).toBe(4);
		expect(result.dirs).toBe(2);
		expect(result.links).toBe(1);
		expect(result.bytes).toBe(big.length * 2 + 4400);
		// The copy has the same pieces as the original, so they are stored once.
		expect(result.newChunks).toBe(4);
		expect(result.newBytes).toBe(big.length + 4400);
		expect(lines.join("")).toContain("First backup of this share");
		const stored = await new FileStore(destDir).list(repo);
		expect(stored.filter((s) => s.key.includes("/chunks/")).length).toBe(4);
		for (const s of stored) {
			const raw = readFileSync(join(destDir, s.key));
			expect(raw.subarray(0, 8).toString()).toBe("DMBAK001");
			expect(raw.includes("secret holiday")).toBe(false);
			expect(raw.includes("beach.jpg")).toBe(false);
		}
	});

	test("a second backup without changes reads and uploads nothing new", async () => {
		const result = await backupFolder(input, () => {}, undefined, new Date(Date.now() + 60_000));
		second = result.snapshot;
		expect(result.newChunks).toBe(0);
		expect(result.newBytes).toBe(0);
		expect(result.files).toBe(4);
		expect(await listSnapshots(new FileStore(destDir), repo)).toEqual([first, second].sort());
	});

	test("a changed file uploads only its new pieces", async () => {
		const changed = new Uint8Array(big);
		changed[10] = changed[10]! ^ 0xff;
		writeFileSync(join(share, "2024/summer/beach.jpg"), changed);
		utimesSync(join(share, "2024/summer/beach.jpg"), new Date(), new Date(Date.now() + 5000));
		writeFileSync(join(share, "2024/new.txt"), "new file");
		const result = await backupFolder(input, () => {}, undefined, new Date(Date.now() + 120_000));
		expect(result.newChunks).toBe(2);
		expect(result.newBytes).toBe(CHUNK_SIZE + 8);
		expect(result.files).toBe(5);
	});

	test("restores a snapshot to a new folder exactly as it was", async () => {
		const target = join(work, "restore-all");
		const source = tree(share);
		const r = await restoreFolder(
			{ destination, key, repo, snapshot: (await listSnapshots(new FileStore(destDir), repo)).at(-1)!, path: "", target },
			() => {},
		);
		expect(r.files).toBe(5);
		delete source[".recycle"];
		delete source[".recycle/anna"];
		delete source[".recycle/anna/old.txt"];
		delete source[".dm-upload-abc"];
		expect(tree(target)).toEqual(source);
		expect(readlinkSync(join(target, "escape"))).toBe("/etc/shadow");
	});

	test("an older snapshot restores the older file", async () => {
		const target = join(work, "restore-old");
		await restoreFolder({ destination, key, repo, snapshot: first, path: "2024/summer/beach.jpg", target }, () => {});
		expect(readdirSync(target)).toEqual(["beach.jpg"]);
		expect(new Uint8Array(readFileSync(join(target, "beach.jpg")))).toEqual(big);
	});

	test("one folder restores with its name, and nothing outside it", async () => {
		const target = join(work, "restore-folder");
		await restoreFolder({ destination, key, repo, snapshot: first, path: "2024", target }, () => {});
		expect(Object.keys(tree(target))).toEqual(["2024", "2024/notes.txt", "2024/summer", "2024/summer/beach.jpg"]);
		expect((lstatSync(join(target, "2024/notes.txt")).mode & 0o777).toString(8)).toBe("640");
	});

	test("never writes into a folder that has files", async () => {
		const target = join(work, "busy");
		mkdirSync(target);
		writeFileSync(join(target, "keep.txt"), "mine");
		await expect(restoreFolder({ destination, key, repo, snapshot: first, path: "", target }, () => {})).rejects.toThrow("not an empty folder");
		await expect(restoreFolder({ destination, key, repo, snapshot: first, path: "../etc", target: join(work, "x") }, () => {})).rejects.toThrow(
			"not a plain path",
		);
		await expect(restoreFolder({ destination, key, repo, snapshot: first, path: "missing", target: join(work, "y") }, () => {})).rejects.toThrow(
			"not in this snapshot",
		);
		expect(existsSync(join(work, "y"))).toBe(false);
		expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("mine");
	});

	test("browses a folder of a snapshot", async () => {
		const root = await browseSnapshot({ destination, key, repo, snapshot: first, path: "" });
		expect(root.entries.map((e) => `${e.type}:${e.name}`)).toEqual(["dir:2024", "file:copy.jpg", "file:empty", "link:escape"]);
		const sub = await browseSnapshot({ destination, key, repo, snapshot: first, path: "2024" });
		expect(sub.entries.map((e) => e.name)).toEqual(["notes.txt", "summer"]);
		await expect(browseSnapshot({ destination, key, repo, snapshot: first, path: "nope" })).rejects.toThrow("not a folder");
	});

	test("verify finds a missing or changed piece", async () => {
		expect((await verifySnapshot({ destination, key, repo, snapshot: first, full: true }, () => {})).chunks).toBe(4);
		const chunks = (await new FileStore(destDir).keys(`${repo}/chunks/`)).map((k) => join(destDir, k));
		const originals = new Map(chunks.map((path) => [path, readFileSync(path)]));
		try {
			for (const [path, original] of originals) {
				const broken = Buffer.from(original);
				broken[broken.length - 1] = broken[broken.length - 1]! ^ 1;
				writeFileSync(path, broken);
			}
			// The quick check only sees that every piece is there.
			await verifySnapshot({ destination, key, repo, snapshot: first, full: false }, () => {});
			await expect(verifySnapshot({ destination, key, repo, snapshot: first, full: true }, () => {})).rejects.toThrow();
			for (const path of chunks) rmSync(path);
			await expect(verifySnapshot({ destination, key, repo, snapshot: first, full: false }, () => {})).rejects.toThrow("missing");
		} finally {
			for (const [path, original] of originals) writeFileSync(path, original);
		}
	});

	test("a wrong key cannot read anything", async () => {
		await expect(verifySnapshot({ destination, key: generateKey(), repo, snapshot: first, full: false }, () => {})).rejects.toThrow();
	});

	test("pruning deletes the snapshot and only the pieces no other snapshot needs", async () => {
		const store = new FileStore(destDir);
		// The copy still holds every piece of the old beach.jpg, so nothing is unused yet.
		expect((await pruneRepo({ destination, key, repo, remove: [first, second] }, () => {})).chunks).toBe(0);
		rmSync(join(share, "copy.jpg"));
		await backupFolder(input, () => {}, undefined, new Date(Date.now() + 180_000));
		const before = (await store.keys(`${repo}/chunks/`)).length;
		const [older] = await listSnapshots(store, repo);
		const result = await pruneRepo({ destination, key, repo, remove: [older!] }, () => {});
		expect(result.snapshots).toBe(1);
		// Only the first piece of the old beach.jpg went; the new one shares its other two.
		expect(result.chunks).toBe(1);
		expect((await store.keys(`${repo}/chunks/`)).length).toBe(before - 1);
		const target = join(work, "restore-after-prune");
		await restoreFolder({ destination, key, repo, snapshot: (await listSnapshots(store, repo))[0]!, path: "", target }, () => {});
		expect(readFileSync(join(target, "2024/summer/beach.jpg")).equals(readFileSync(join(share, "2024/summer/beach.jpg")))).toBe(true);
		expect(existsSync(join(target, "copy.jpg"))).toBe(false);
	});

	test("pruning deletes no piece while a remaining snapshot cannot be read", async () => {
		const store = new FileStore(destDir);
		const [last] = await listSnapshots(store, repo);
		const path = join(destDir, repo, "snapshots", last!);
		const original = readFileSync(path);
		writeFileSync(path, original.subarray(0, original.length - 10));
		writeFileSync(join(share, "extra.bin"), random(1000));
		const pieces = (await store.keys(`${repo}/chunks/`)).length;
		await expect(pruneRepo({ destination, key, repo, remove: [] }, () => {})).rejects.toThrow();
		expect((await store.keys(`${repo}/chunks/`)).length).toBe(pieces);
		writeFileSync(path, original);
	});

	test("the agent command restores from a copy of the repository without the controller", async () => {
		const target = join(work, "offline");
		const repoDir = join(destDir, repo);
		const list = Bun.spawnSync(["bun", join(import.meta.dir, "../src/agent/index.ts"), "snapshots", "--key", key, "--repo", repoDir]);
		expect(list.exitCode).toBe(0);
		expect(list.stdout.toString()).toContain("/srv/photos");
		const run = Bun.spawnSync([
			"bun",
			join(import.meta.dir, "../src/agent/index.ts"),
			"restore-share",
			"--key",
			key,
			"--repo",
			repoDir,
			"--to",
			target,
			"--path",
			"2024/new.txt",
		]);
		expect(run.stderr.toString()).toBe("");
		expect(run.exitCode).toBe(0);
		expect(readFileSync(join(target, "new.txt"), "utf8")).toBe("new file");
	});
});

describe("a share backup when something goes wrong", () => {
	const share = join(work, "trouble");
	const destDir = join(work, "trouble-dest");
	const destination: DestinationConfig = { kind: "local", path: destDir };
	const key = generateKey();
	const repo = "r";
	const input = { destination, key, repo, root: share, share: "/srv/trouble", host: "nas", excludeRecycle: true };
	let clock = Date.now();
	const later = () => new Date((clock += 60_000));

	test("a piece missing from the destination is uploaded again, not carried on", async () => {
		mkdirSync(share, { recursive: true });
		writeFileSync(join(share, "a.txt"), "first file");
		writeFileSync(join(share, "b.txt"), "second file");
		await backupFolder(input, () => {}, undefined, later());
		const store = new FileStore(destDir);
		const [lost] = await store.keys(`${repo}/chunks/`);
		rmSync(join(destDir, lost!));
		const again = await backupFolder(input, () => {}, undefined, later());
		expect(again.newChunks).toBe(1);
		await verifySnapshot({ destination, key, repo, snapshot: again.snapshot, full: true }, () => {});
	});

	test("a newest snapshot that cannot be read does not stop the next backup", async () => {
		const store = new FileStore(destDir);
		const newest = (await listSnapshots(store, repo)).at(-1)!;
		const path = join(destDir, repo, "snapshots", newest);
		writeFileSync(path, readFileSync(path).subarray(0, 40));
		const lines: string[] = [];
		const result = await backupFolder(input, (t) => lines.push(t), undefined, later());
		expect(lines.join("")).toContain("could not be read to its end");
		expect(result.files).toBe(2);
		// Nothing new was stored: the files were read again, but their pieces are there already.
		expect(result.newChunks).toBe(0);
		await verifySnapshot({ destination, key, repo, snapshot: result.snapshot, full: true }, () => {});
		await expect(pruneRepo({ destination, key, repo, remove: [] }, () => {})).rejects.toThrow("so no piece was deleted");
	});

	test("a destination that refuses uploads fails the backup instead of hanging or reading on", async () => {
		const inner = new FileStore(join(work, "refusing"));
		let reads = 0;
		const refusing = {
			...Object.fromEntries((["writer", "read", "list", "keys", "get", "delete", "remove", "close"] as const).map((m) => [m, inner[m].bind(inner)])),
			put: async () => {
				throw new Error("bucket is full");
			},
		} as unknown as FileStore;
		for (let i = 0; i < 40; i++) writeFileSync(join(share, `more-${i}.bin`), random(1000));
		const started = Date.now();
		await expect(
			backupFolder(
				input,
				(t) => {
					if (t.includes("could not be read")) reads++;
				},
				async () => refusing,
			),
		).rejects.toThrow("bucket is full");
		expect(Date.now() - started).toBeLessThan(5000);
		expect(reads).toBe(0);
		expect(await listSnapshots(inner, repo)).toEqual([]);

		const noWriter = {
			...refusing,
			put: inner.put.bind(inner),
			writer: async () => Promise.reject(new Error("no space for the snapshot")),
		} as unknown as FileStore;
		const done = backupFolder(
			{ ...input, root: join(work, "share", "2024") },
			() => {},
			async () => noWriter,
		).then(
			() => "resolved",
			(err: Error) => err.message,
		);
		expect(await Promise.race([done, Bun.sleep(5000).then(() => "hung")])).toContain("no space for the snapshot");
	});
});

describe("an incremental share backup to S3", () => {
	const s3 = new FakeS3();
	afterAll(() => s3.stop());
	const share = join(work, "s3share");
	const destination: DestinationConfig = {
		kind: "s3",
		endpoint: s3.endpoint,
		region: "us-east-1",
		bucket: "backups",
		accessKeyId: "ak",
		secretAccessKey: "sk",
		prefix: "team",
	};
	const key = generateKey();
	const repo = "rabbithop/shares/nas-1/docs-4";
	const input = { destination, key, repo, root: share, share: "/srv/docs", host: "nas", excludeRecycle: true };

	beforeEach(() => {
		s3.requests.length = 0;
	});

	test("backs up, backs up again cheaply, and restores", async () => {
		mkdirSync(join(share, "a"), { recursive: true });
		for (let i = 0; i < 30; i++) writeFileSync(join(share, "a", `f${i}.txt`), `file ${i}`);
		const one = await backupFolder(input, () => {});
		expect(one.newChunks).toBe(30);
		expect([...s3.objects.keys()].every((k) => k.startsWith(`team/${repo}/`))).toBe(true);
		s3.requests.length = 0;
		writeFileSync(join(share, "a", "f3.txt"), "changed");
		const two = await backupFolder(input, () => {}, undefined, new Date(Date.now() + 60_000));
		expect(two.newChunks).toBe(1);
		expect(s3.requests.filter((r) => r.startsWith("PUT")).length).toBe(2);
		const target = join(work, "s3restore");
		await restoreFolder({ destination, key, repo, snapshot: two.snapshot, path: "", target }, () => {});
		expect(readFileSync(join(target, "a/f3.txt"), "utf8")).toBe("changed");
		expect(readFileSync(join(target, "a/f29.txt"), "utf8")).toBe("file 29");
		await verifySnapshot({ destination, key, repo, snapshot: one.snapshot, full: true }, () => {});
		const pruned = await pruneRepo({ destination, key, repo, remove: [one.snapshot] }, () => {});
		expect(pruned.chunks).toBe(1);
	}, 30_000);

	test("lists past one page of keys", async () => {
		s3.pageSize = 7;
		try {
			const store = new S3Store(destination as Extract<DestinationConfig, { kind: "s3" }>);
			expect((await store.keys(`${repo}/chunks/`)).length).toBe(30);
		} finally {
			s3.pageSize = 1000;
		}
	});
});
