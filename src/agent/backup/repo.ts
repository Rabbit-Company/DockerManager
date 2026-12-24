import { constants, type Stats } from "node:fs";
import { createHmac, hkdfSync } from "node:crypto";
import { chmod, chown, lchown, lstat, lutimes, mkdir, open, readdir, readlink, realpath, rmdir, stat, symlink, utimes } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import type { DestinationConfig, ShareBackupResult, SnapshotListEntry } from "../../shared/protocol.ts";
import type { JobProgress } from "../../shared/progress.ts";
import { bytes as formatBytes } from "../../shared/units.ts";
import { measure } from "../measure.ts";
import { BackupIntegrityError, decodeKey, decryptStream, encryptStream } from "./crypto.ts";
import { openStore, type Store, type StoreWriter } from "./stores.ts";

/**
 * An incremental backup of a folder, such as a share.
 *
 * Files are cut into pieces of 4 MiB. Each piece is stored once, encrypted, under an id that is an HMAC of its
 * content, so a piece that is already there is not uploaded again, whichever file or backup it came from. A snapshot
 * is an encrypted list of every file, folder and link with the ids of its pieces. A file whose size, times and inode
 * match the previous snapshot is not read again.
 *
 *   <repo>/chunks/ab/ab12…   one piece: a flag byte (0 plain, 1 zstd) and the data, encrypted like any backup file
 *   <repo>/snapshots/20261223-030000-x1y2.dmbak   gzip JSON lines: a header, one line per entry, and a closing line
 *
 * Everything is encrypted with the destination key, so the recovery key reads it without the controller.
 */

export const CHUNK_SIZE = 4 * 1024 * 1024;
const FORMAT = 1;
/** Pieces uploaded or downloaded at the same time. Object storage answers each request slowly, so a few run at once. */
const PARALLEL = 4;
const PROGRESS_MS = 30_000;
export const SNAPSHOT_NAME = /^\d{8}-\d{6}-[A-Za-z0-9]{4,16}\.dmbak$/;
const CHUNK_ID = /^[0-9a-f]{64}$/;

export interface SnapshotHeader {
	format: number;
	kind: "share";
	created: string;
	host: string;
	share: string;
	chunkSize: number;
	/** Mode, owner and group of the folder itself. */
	m: number;
	u: number;
	g: number;
}

/** One line of a snapshot. Paths are relative to the folder, with / between names, in the order a sorted walk visits them. */
export interface SnapshotEntry {
	p: string;
	t: "d" | "f" | "l";
	m: number;
	u: number;
	g: number;
	/** Modified time in milliseconds. */
	mt: number;
	/** Files: size, change time, inode and pieces, which decide whether the file must be read again next time. */
	s?: number;
	ct?: number;
	i?: number;
	c?: string[];
	/** Links: where they point. */
	to?: string;
}

interface SnapshotTrailer {
	end: true;
	files: number;
	dirs: number;
	links: number;
	bytes: number;
}

const gzip = () => new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
const gunzip = () => new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;

export function chunkIdKey(key: string): Buffer {
	return Buffer.from(hkdfSync("sha256", decodeKey(key), new Uint8Array(0), "rabbithop share chunk id v1", 32));
}

function chunkId(idKey: Buffer, data: Uint8Array): string {
	return createHmac("sha256", idKey).update(data).digest("hex");
}

const chunkKey = (repo: string, id: string) => `${repo}/chunks/${id.slice(0, 2)}/${id}`;
const snapshotKey = (repo: string, name: string) => `${repo}/snapshots/${name}`;

/** Paths in the order of a depth first walk that visits names sorted: a folder, everything in it, then its next sibling. */
export function comparePaths(a: string, b: string): number {
	const x = a.split("/");
	const y = b.split("/");
	for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
	return x.length - y.length;
}

/** A relative path from a snapshot or a request: names joined with /, none of them empty, "." or "..". */
export function safeRelative(path: string): boolean {
	if (path === "" || path.includes("\0") || path.startsWith("/")) return false;
	return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

async function sealChunk(key: string, plain: Uint8Array): Promise<Uint8Array> {
	const packed = Bun.zstdCompressSync(plain, { level: 3 });
	const smaller = packed.length + 64 < plain.length;
	const body = new Uint8Array(1 + (smaller ? packed.length : plain.length));
	body[0] = smaller ? 1 : 0;
	body.set(smaller ? packed : plain, 1);
	return new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(encryptStream(key))).arrayBuffer());
}

async function openChunk(key: string, idKey: Buffer, id: string, sealed: Uint8Array): Promise<Uint8Array> {
	const body = new Uint8Array(await new Response(new Blob([sealed as BlobPart]).stream().pipeThrough(decryptStream(key))).arrayBuffer());
	if (body.length === 0 || body[0]! > 1) throw new BackupIntegrityError(`Piece ${id.slice(0, 12)} has an unknown layout.`);
	const plain = body[0] === 1 ? new Uint8Array(Bun.zstdDecompressSync(body.subarray(1))) : body.subarray(1);
	if (chunkId(idKey, plain) !== id) throw new BackupIntegrityError(`Piece ${id.slice(0, 12)} does not match its id. It was changed or the key is wrong.`);
	return plain;
}

/** Runs a few tasks at once. The first failure stops new tasks and is thrown by add or drain. */
class Pool {
	private readonly running = new Set<Promise<void>>();
	private error: unknown = null;

	constructor(private readonly size: number) {}

	/** The first failure, if a task failed. */
	get failure(): unknown {
		return this.error;
	}

	async add(task: () => Promise<void>): Promise<void> {
		while (this.running.size >= this.size) await Promise.race(this.running);
		if (this.error) throw this.error;
		const job: Promise<void> = task()
			.catch((err: unknown) => {
				this.error ??= err;
			})
			.finally(() => this.running.delete(job));
		this.running.add(job);
	}

	async drain(): Promise<void> {
		await Promise.all(this.running);
		if (this.error) throw this.error;
	}
}

/** Writes a snapshot as it is built, gzip and encryption on the way. The snapshot appears in the store only on close. */
class SnapshotWriter {
	private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
	private readonly done: Promise<void>;
	private pending = "";
	private readonly encoder = new TextEncoder();

	constructor(store: Store, key: string, objectKey: string) {
		const pipe = new TransformStream<Uint8Array, Uint8Array>();
		this.writer = pipe.writable.getWriter();
		this.done = (async () => {
			const reader = pipe.readable.pipeThrough(gzip()).pipeThrough(encryptStream(key)).getReader();
			let sink: StoreWriter | null = null;
			try {
				sink = await store.writer(objectKey);
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					await sink.write(value);
				}
				await sink.end();
			} catch (err) {
				// Cancelling the reader fails the writes waiting on it, so a refused upload never leaves the backup hanging.
				await reader.cancel(err).catch(() => {});
				await sink?.abort().catch(() => {});
				throw err;
			}
		})();
		// A failure is thrown by close; until then the writes below fail too, so nothing waits for ever.
		this.done.catch(() => {});
	}

	async line(value: object): Promise<void> {
		this.pending += `${JSON.stringify(value)}\n`;
		if (this.pending.length > 256_000) await this.flush();
	}

	private async flush(): Promise<void> {
		if (this.pending.length === 0) return;
		const chunk = this.encoder.encode(this.pending);
		this.pending = "";
		await this.writer.write(chunk);
	}

	async close(): Promise<void> {
		await this.flush();
		await this.writer.close();
		await this.done;
	}

	async abort(): Promise<void> {
		await this.writer.abort(new Error("aborted")).catch(() => {});
		await this.done.catch(() => {});
	}
}

/** Reads a snapshot line by line. It throws at the end when the closing line is missing, so a cut off snapshot is never trusted. */
async function* readSnapshot(
	store: Store,
	key: string,
	repo: string,
	name: string,
): AsyncGenerator<{ header: SnapshotHeader } | { entry: SnapshotEntry } | { trailer: SnapshotTrailer }> {
	const reader = store
		.read(snapshotKey(repo, name))
		.pipeThrough(decryptStream(key))
		.pipeThrough(gunzip())
		.pipeThrough(new TextDecoderStream() as unknown as TransformStream<Uint8Array, string>)
		.getReader();
	let rest = "";
	let header = false;
	let trailer = false;
	const parse = (line: string) => {
		const value = JSON.parse(line);
		if (!header) {
			if (value?.kind !== "share" || value.format !== FORMAT) throw new Error(`Snapshot ${name} has a format this agent cannot read.`);
			header = true;
			return { header: value as SnapshotHeader };
		}
		if (trailer) throw new BackupIntegrityError(`Snapshot ${name} goes on after its end.`);
		if (value?.end === true) {
			trailer = true;
			return { trailer: value as SnapshotTrailer };
		}
		return { entry: value as SnapshotEntry };
	};
	let finished = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			rest += value;
			let nl: number;
			while ((nl = rest.indexOf("\n")) >= 0) {
				const line = rest.slice(0, nl);
				rest = rest.slice(nl + 1);
				if (line) yield parse(line);
			}
		}
		finished = true;
	} finally {
		// A reader that stops early, such as a restore of one folder, closes the download.
		if (!finished) await reader.cancel().catch(() => {});
	}
	if (rest.trim()) yield parse(rest);
	if (!trailer) throw new BackupIntegrityError(`Snapshot ${name} ends early. It cannot be trusted.`);
}

async function* snapshotEntries(store: Store, key: string, repo: string, name: string): AsyncGenerator<SnapshotEntry> {
	for await (const line of readSnapshot(store, key, repo, name)) if ("entry" in line) yield line.entry;
}

export async function listSnapshots(store: Store, repo: string): Promise<string[]> {
	const prefix = `${repo}/snapshots/`;
	return (await store.keys(prefix))
		.map((key) => key.slice(key.lastIndexOf("/") + 1))
		.filter((name) => SNAPSHOT_NAME.test(name))
		.sort();
}

async function chunkIds(store: Store, repo: string): Promise<Set<string>> {
	const ids = new Set<string>();
	for (const key of await store.keys(`${repo}/chunks/`)) {
		const id = key.slice(key.lastIndexOf("/") + 1);
		if (CHUNK_ID.test(id)) ids.add(id);
	}
	return ids;
}

function stamp(d: Date): string {
	return d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
}

export interface ShareBackupInput {
	destination: DestinationConfig;
	key: string;
	repo: string;
	/** The folder on this host. */
	root: string;
	/** Shown in the snapshot, for whoever reads it without the controller. */
	share: string;
	host: string;
	/** Leaves out the top level .recycle folder. */
	excludeRecycle: boolean;
}

export async function backupFolder(
	input: ShareBackupInput,
	say: (text: string) => void,
	openTarget: (config: DestinationConfig) => Promise<Store> = openStore,
	now = new Date(),
	report: (progress: JobProgress) => void = () => {},
): Promise<ShareBackupResult> {
	const rootInfo = await lstat(input.root);
	if (!rootInfo.isDirectory()) throw new Error(`${input.root} is not a folder.`);
	const realRoot = await realpath(input.root);
	const idKey = chunkIdKey(input.key);
	const store = await openTarget(input.destination);
	let index: SnapshotWriter | null = null;
	let previous: AsyncGenerator<SnapshotEntry> | null = null;
	try {
		say("Reading what the destination already holds\n");
		const known = await chunkIds(store, input.repo);
		const snapshots = await listSnapshots(store, input.repo);
		const previousName = snapshots.at(-1) ?? null;
		say(
			previousName
				? `${known.size} stored piece(s). Comparing with snapshot ${previousName}, so only new and changed files are read.\n`
				: known.size > 0
					? `${known.size} piece(s) from an earlier run are stored already and will not be uploaded again.\n`
					: "First backup of this share, so every file is read and uploaded.\n",
		);
		previous = previousName ? snapshotEntries(store, input.key, input.repo, previousName) : null;
		// A snapshot that cannot be read is no reason to stop backing up: the files it would have spared are read again.
		const nextBefore = async (): Promise<SnapshotEntry | null> => {
			if (!previous) return null;
			try {
				return (await previous.next()).value ?? null;
			} catch (err) {
				say(`Snapshot ${previousName} could not be read to its end (${(err as Error).message}). The files after that point are read again.\n`);
				previous = null;
				return null;
			}
		};
		let before = await nextBefore();
		const findBefore = async (path: string): Promise<SnapshotEntry | null> => {
			while (before && comparePaths(before.p, path) < 0) before = await nextBefore();
			return before && before.p === path ? before : null;
		};
		const random = Math.random()
			.toString(36)
			.slice(2, 8)
			.replace(/[^a-z0-9]/g, "x")
			.padEnd(6, "x");
		const name = `${stamp(now)}-${random}.dmbak`;
		index = new SnapshotWriter(store, input.key, snapshotKey(input.repo, name));
		const header: SnapshotHeader = {
			format: FORMAT,
			kind: "share",
			created: now.toISOString(),
			host: input.host,
			share: input.share,
			chunkSize: CHUNK_SIZE,
			m: rootInfo.mode & 0o7777,
			u: rootInfo.uid,
			g: rootInfo.gid,
		};
		await index.line(header);
		const uploads = new Pool(PARALLEL);
		const result: ShareBackupResult = { snapshot: name, files: 0, dirs: 0, links: 0, bytes: 0, newBytes: 0, stored: 0, newChunks: 0, changed: 0, skipped: 0 };
		const notes: string[] = [];
		const note = (text: string) => {
			result.skipped++;
			if (notes.length < 50) notes.push(text);
		};
		let lastProgress = Date.now();
		// The size of the share is measured beside the backup, for the share done once it is known.
		let estimate: number | null = null;
		void measure([input.root]).then((size) => (estimate = size));
		/** Bytes read of the file being read now, so a large file moves the bar too. */
		let reading = 0;
		const progress = () => {
			report({ done: result.bytes + reading, total: estimate, unit: "bytes", label: `${result.files.toLocaleString("en")} file(s) read` });
			if (Date.now() - lastProgress < PROGRESS_MS) return;
			lastProgress = Date.now();
			say(`  ${result.files} file(s), ${formatBytes(result.bytes)} so far, ${formatBytes(result.newBytes)} new\n`);
		};

		// Files are read one at a time, so one buffer serves them all; each piece is copied out at its own size.
		const scratch = Buffer.allocUnsafe(CHUNK_SIZE);
		const readFile = async (full: string, info: Stats): Promise<{ ids: string[]; size: number; changed: boolean }> => {
			// No following a link put in place after the walk looked, so a file outside the share is never read.
			const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const opened = await handle.stat();
				if (opened.ino !== info.ino || opened.dev !== info.dev) return { ids: [], size: -1, changed: true };
				const ids: string[] = [];
				let offset = 0;
				for (;;) {
					let filled = 0;
					while (filled < CHUNK_SIZE) {
						const { bytesRead } = await handle.read(scratch, filled, CHUNK_SIZE - filled, offset + filled);
						if (bytesRead === 0) break;
						filled += bytesRead;
					}
					if (filled === 0) break;
					const data = new Uint8Array(scratch.subarray(0, filled));
					const id = chunkId(idKey, data);
					ids.push(id);
					offset += filled;
					reading = offset;
					if (!known.has(id)) {
						known.add(id);
						result.newBytes += filled;
						result.newChunks++;
						await uploads.add(async () => {
							const sealed = await sealChunk(input.key, data);
							await store.put(chunkKey(input.repo, id), sealed);
							result.stored += sealed.length;
						});
					}
					if (filled < CHUNK_SIZE) break;
					progress();
				}
				const after = await handle.stat();
				return { ids, size: offset, changed: after.size !== offset || after.mtimeMs !== info.mtimeMs };
			} finally {
				await handle.close();
			}
		};

		const walk = async (dir: string, rel: string): Promise<void> => {
			// A folder swapped for a link after the walk looked would lead out of the share, so its real path is checked.
			const real = await realpath(dir).catch(() => null);
			if (real !== (rel ? `${realRoot}/${rel}` : realRoot)) {
				note(`${rel || "."} moved while it was read`);
				return;
			}
			let names: string[];
			try {
				names = (await readdir(dir)).sort();
			} catch (err) {
				note(`${rel || "."} could not be read: ${(err as Error).message}`);
				return;
			}
			for (const entryName of names) {
				if (uploads.failure) throw uploads.failure;
				const path = rel ? `${rel}/${entryName}` : entryName;
				if (!rel && input.excludeRecycle && entryName === ".recycle") continue;
				if (entryName.startsWith(".dm-upload-")) continue;
				if (entryName.includes("\uFFFD")) {
					note(`${path} has a name that is not valid UTF-8`);
					continue;
				}
				const full = join(dir, entryName);
				const info = await lstat(full).catch(() => null);
				if (!info) continue;
				const base = { p: path, m: info.mode & 0o7777, u: info.uid, g: info.gid, mt: info.mtimeMs };
				if (info.isDirectory()) {
					if (info.dev !== rootInfo.dev) {
						note(`${path} is another filesystem mounted inside the share`);
						continue;
					}
					await index!.line({ ...base, t: "d" } satisfies SnapshotEntry);
					result.dirs++;
					await walk(full, path);
				} else if (info.isSymbolicLink()) {
					const to = await readlink(full).catch(() => null);
					if (to === null) continue;
					await index!.line({ ...base, t: "l", to } satisfies SnapshotEntry);
					result.links++;
				} else if (info.isFile()) {
					const old = await findBefore(path);
					let ids: string[];
					let size = info.size;
					const same = old?.t === "f" && old.c && old.s === info.size && old.mt === info.mtimeMs && old.ct === info.ctimeMs && old.i === info.ino;
					// A piece missing from the destination is uploaded again rather than carried into every new snapshot.
					if (same && old.c!.every((id) => known.has(id))) ids = old.c!;
					else {
						const read = await readFile(full, info).catch((err: Error) => {
							if (uploads.failure) throw uploads.failure;
							note(`${path} could not be read: ${err.message}`);
							return null;
						});
						if (!read || read.size < 0) {
							if (read) note(`${path} was replaced while it was read`);
							continue;
						}
						ids = read.ids;
						size = read.size;
						if (read.changed) {
							result.changed++;
							if (result.changed <= 20) say(`  ${path} changed while it was read\n`);
						}
					}
					await index!.line({ ...base, t: "f", s: size, ct: info.ctimeMs, i: info.ino, c: ids } satisfies SnapshotEntry);
					result.files++;
					result.bytes += size;
					reading = 0;
					progress();
				} else note(`${path} is a device, socket or pipe`);
			}
		};

		say(`Reading ${input.root}\n`);
		await walk(input.root, "");
		await uploads.drain();
		await index.line({ end: true, files: result.files, dirs: result.dirs, links: result.links, bytes: result.bytes } satisfies SnapshotTrailer);
		await index.close();
		index = null;
		for (const text of notes) say(`  Skipped ${text}\n`);
		if (result.skipped > notes.length) say(`  Skipped ${result.skipped - notes.length} more\n`);
		say(
			`Snapshot ${name}: ${result.files} file(s) and ${result.dirs} folder(s), ${formatBytes(result.bytes)}. ` +
				`${formatBytes(result.newBytes)} was new, stored as ${formatBytes(result.stored)} encrypted in ${result.newChunks} piece(s).\n`,
		);
		return result;
	} catch (err) {
		await index?.abort();
		throw err;
	} finally {
		await previous?.return(undefined).catch(() => {});
		await store.close();
	}
}

/** Downloads the pieces of a file a few at a time, in order. */
async function* fetchChunks(store: Store, key: string, idKey: Buffer, repo: string, ids: string[]): AsyncGenerator<Uint8Array> {
	const ahead: Promise<Uint8Array>[] = [];
	let next = 0;
	const fill = () => {
		while (ahead.length < PARALLEL && next < ids.length) {
			const id = ids[next++]!;
			if (!CHUNK_ID.test(id)) throw new BackupIntegrityError("A snapshot names a piece with a bad id.");
			const job = store.get(chunkKey(repo, id)).then((sealed) => openChunk(key, idKey, id, sealed));
			job.catch(() => {});
			ahead.push(job);
		}
	};
	fill();
	while (ahead.length > 0) {
		const data = await ahead.shift()!;
		fill();
		yield data;
	}
}

export interface ShareRestoreInput {
	destination: DestinationConfig;
	key: string;
	repo: string;
	snapshot: string;
	/** A file or folder inside the snapshot, or "" for all of it. */
	path: string;
	/** An absolute folder that does not exist or is empty. */
	target: string;
	/** Owner of the target folder when it has to be made. */
	owner?: { uid: number; gid: number };
}

/** Writes the chosen part of a snapshot into a new folder. Nothing that exists is replaced. */
export async function restoreFolder(
	input: ShareRestoreInput,
	say: (text: string) => void,
	openTarget: (config: DestinationConfig) => Promise<Store> = openStore,
): Promise<{ files: number; bytes: number }> {
	if (!SNAPSHOT_NAME.test(input.snapshot)) throw new Error("Bad snapshot name.");
	const target = input.target;
	if (!isAbsolute(target) || normalize(target) !== target || target === "/" || target.includes("\0")) throw new Error("Restore to a plain absolute folder.");
	const sub = input.path.replace(/^\/+|\/+$/g, "");
	if (sub !== "" && !safeRelative(sub)) throw new Error("The path to restore is not a plain path inside the share.");
	const existing = await lstat(target).catch(() => null);
	if (existing && (!existing.isDirectory() || (await readdir(target)).length > 0)) throw new Error(`${target} exists and is not an empty folder.`);
	const idKey = chunkIdKey(input.key);
	const store = await openTarget(input.destination);
	const madeTarget = !existing;
	const restoredLinks = new Set<string>();
	const dirs: { path: string; entry: SnapshotEntry }[] = [];
	const total = { files: 0, bytes: 0, links: 0 };
	const root = process.getuid?.() === 0;
	let matched = false;
	let lastProgress = Date.now();
	try {
		await mkdir(target, { recursive: true, mode: 0o755 });
		if (madeTarget && input.owner && root) await chown(target, input.owner.uid, input.owner.gid);
		const parent = sub.includes("/") ? sub.slice(0, sub.lastIndexOf("/")) : "";
		say(`Restoring ${sub || "everything"} from ${input.snapshot} to ${target}\n`);
		for await (const entry of snapshotEntries(store, input.key, input.repo, input.snapshot)) {
			if (sub && entry.p !== sub && !entry.p.startsWith(`${sub}/`)) {
				if (matched && comparePaths(entry.p, sub) > 0) break;
				continue;
			}
			matched = true;
			if (!safeRelative(entry.p)) throw new BackupIntegrityError(`The snapshot has an unsafe path: ${entry.p}`);
			const rel = parent ? entry.p.slice(parent.length + 1) : entry.p;
			for (let i = rel.indexOf("/"); i >= 0; i = rel.indexOf("/", i + 1))
				if (restoredLinks.has(rel.slice(0, i))) throw new BackupIntegrityError(`The snapshot puts ${entry.p} inside a link.`);
			const dest = join(target, rel);
			if (entry.t === "d") {
				await mkdir(dest, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
					if (err.code !== "EEXIST") throw err;
				});
				dirs.push({ path: dest, entry });
			} else if (entry.t === "l") {
				await symlink(String(entry.to ?? ""), dest);
				if (root) await lchown(dest, entry.u, entry.g).catch(() => {});
				await lutimes(dest, entry.mt / 1000, entry.mt / 1000).catch(() => {});
				restoredLinks.add(rel);
				total.links++;
			} else if (entry.t === "f") {
				const handle = await open(dest, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
				let written = 0;
				try {
					for await (const data of fetchChunks(store, input.key, idKey, input.repo, entry.c ?? [])) {
						await handle.write(data, 0, data.length, written);
						written += data.length;
					}
				} finally {
					await handle.close();
				}
				if (written !== (entry.s ?? 0)) throw new BackupIntegrityError(`${entry.p} restored as ${written} bytes instead of ${entry.s}.`);
				if (root) await chown(dest, entry.u, entry.g);
				await chmod(dest, entry.m);
				await utimes(dest, entry.mt / 1000, entry.mt / 1000);
				total.files++;
				total.bytes += written;
				if (Date.now() - lastProgress > PROGRESS_MS) {
					lastProgress = Date.now();
					say(`  ${total.files} file(s), ${formatBytes(total.bytes)} so far\n`);
				}
			}
		}
		if (!matched) throw new Error(sub ? `${sub} is not in this snapshot.` : "This snapshot is empty.");
		// Folders get their own mode and times last, after everything inside them is written.
		for (const { path, entry } of dirs.reverse()) {
			if (root) await chown(path, entry.u, entry.g);
			await chmod(path, entry.m);
			await utimes(path, entry.mt / 1000, entry.mt / 1000);
		}
		say(`Restored ${total.files} file(s), ${formatBytes(total.bytes)}${total.links ? ` and ${total.links} link(s)` : ""} to ${target}\n`);
		return { files: total.files, bytes: total.bytes };
	} catch (err) {
		if (madeTarget && !matched) await rmdir(target).catch(() => {});
		throw err;
	} finally {
		await store.close();
	}
}

/** Checks a snapshot: that it reads to its end and that every piece it names is stored. With `full`, every piece is read back too. */
export async function verifySnapshot(
	input: { destination: DestinationConfig; key: string; repo: string; snapshot: string; full: boolean },
	say: (text: string) => void,
	openTarget: (config: DestinationConfig) => Promise<Store> = openStore,
): Promise<{ chunks: number }> {
	if (!SNAPSHOT_NAME.test(input.snapshot)) throw new Error("Bad snapshot name.");
	const store = await openTarget(input.destination);
	try {
		const wanted = new Set<string>();
		let files = 0;
		for await (const entry of snapshotEntries(store, input.key, input.repo, input.snapshot)) {
			if (entry.t !== "f") continue;
			files++;
			for (const id of entry.c ?? []) wanted.add(id);
		}
		say(`Snapshot ${input.snapshot} reads to its end: ${files} file(s) in ${wanted.size} piece(s)\n`);
		const stored = await chunkIds(store, input.repo);
		const missing = [...wanted].filter((id) => !stored.has(id));
		if (missing.length > 0) throw new BackupIntegrityError(`${missing.length} piece(s) this snapshot needs are missing from the destination.`);
		say("Every piece is stored\n");
		if (input.full) {
			const idKey = chunkIdKey(input.key);
			const reads = new Pool(PARALLEL);
			let done = 0;
			let lastProgress = Date.now();
			for (const id of wanted) {
				await reads.add(async () => {
					await openChunk(input.key, idKey, id, await store.get(chunkKey(input.repo, id)));
					done++;
				});
				if (Date.now() - lastProgress > PROGRESS_MS) {
					lastProgress = Date.now();
					say(`  ${done} of ${wanted.size} piece(s) read back\n`);
				}
			}
			await reads.drain();
			say("Every piece decrypts and matches its id\n");
		}
		return { chunks: wanted.size };
	} finally {
		await store.close();
	}
}

/**
 * Deletes the named snapshots, then every piece no remaining snapshot needs. If any remaining snapshot cannot be read,
 * no piece is deleted, because it might be one of its.
 */
export async function pruneRepo(
	input: { destination: DestinationConfig; key: string; repo: string; remove: string[] },
	say: (text: string) => void,
	openTarget: (config: DestinationConfig) => Promise<Store> = openStore,
): Promise<{ snapshots: number; chunks: number; freed: number }> {
	for (const name of input.remove) if (!SNAPSHOT_NAME.test(name)) throw new Error("Bad snapshot name.");
	const store = await openTarget(input.destination);
	try {
		for (const name of input.remove) {
			await store.delete(snapshotKey(input.repo, name));
			say(`Deleted snapshot ${name}\n`);
		}
		const remaining = await listSnapshots(store, input.repo);
		const needed = new Set<string>();
		for (const name of remaining) {
			try {
				for await (const entry of snapshotEntries(store, input.key, input.repo, name)) for (const id of entry.c ?? []) needed.add(id);
			} catch (err) {
				throw new Error(
					`Snapshot ${name} cannot be read (${(err as Error).message}), so no piece was deleted: it may need them. Check that snapshot, and delete it if it is broken.`,
				);
			}
		}
		const chunks = await store.list(`${input.repo}/chunks/`);
		const unused = chunks.filter((c) => {
			const id = c.key.slice(c.key.lastIndexOf("/") + 1);
			return CHUNK_ID.test(id) && !needed.has(id);
		});
		const deletes = new Pool(PARALLEL);
		for (const c of unused) await deletes.add(() => store.delete(c.key));
		await deletes.drain();
		const freed = unused.reduce((n, c) => n + c.size, 0);
		say(
			unused.length > 0
				? `Deleted ${unused.length} piece(s) no snapshot needs, ${formatBytes(freed)}. ${remaining.length} snapshot(s) remain.\n`
				: `No piece became unused. ${remaining.length} snapshot(s) remain.\n`,
		);
		return { snapshots: remaining.length, chunks: unused.length, freed };
	} finally {
		await store.close();
	}
}

/** What a folder of a snapshot holds, for picking what to restore. */
export async function browseSnapshot(
	input: { destination: DestinationConfig; key: string; repo: string; snapshot: string; path: string },
	openTarget: (config: DestinationConfig) => Promise<Store> = openStore,
	limit = 5000,
): Promise<{ entries: SnapshotListEntry[]; truncated: boolean }> {
	if (!SNAPSHOT_NAME.test(input.snapshot)) throw new Error("Bad snapshot name.");
	const dir = input.path.replace(/^\/+|\/+$/g, "");
	if (dir !== "" && !safeRelative(dir)) throw new Error("Bad folder.");
	const store = await openTarget(input.destination);
	try {
		const entries: SnapshotListEntry[] = [];
		let truncated = false;
		let found = dir === "";
		const prefix = dir ? `${dir}/` : "";
		for await (const entry of snapshotEntries(store, input.key, input.repo, input.snapshot)) {
			if (entry.p === dir && entry.t === "d") found = true;
			if (!entry.p.startsWith(prefix) || entry.p.slice(prefix.length).includes("/")) {
				if (found && dir !== "" && comparePaths(entry.p, dir) > 0 && !entry.p.startsWith(prefix)) break;
				continue;
			}
			if (entries.length >= limit) {
				truncated = true;
				continue;
			}
			entries.push({
				name: entry.p.slice(prefix.length),
				type: entry.t === "d" ? "dir" : entry.t === "l" ? "link" : "file",
				size: entry.s ?? 0,
				mtime: entry.mt,
			});
		}
		if (!found) throw new Error(`${dir} is not a folder in this snapshot.`);
		return { entries, truncated };
	} finally {
		await store.close();
	}
}

/** For a restore without the controller: the snapshots of a repository folder, newest last, with what each holds. */
export async function describeSnapshots(
	store: Store,
	key: string,
	repo: string,
): Promise<{ name: string; header: SnapshotHeader; trailer: SnapshotTrailer }[]> {
	const out = [];
	for (const name of await listSnapshots(store, repo)) {
		let header: SnapshotHeader | null = null;
		let trailer: SnapshotTrailer | null = null;
		for await (const line of readSnapshot(store, key, repo, name)) {
			if ("header" in line) header = line.header;
			if ("trailer" in line) trailer = line.trailer;
		}
		if (header && trailer) out.push({ name, header, trailer });
	}
	return out;
}

/** The owner of a folder, for a restore folder made inside it. */
export async function ownerOf(path: string): Promise<{ uid: number; gid: number }> {
	const s = await stat(path);
	return { uid: s.uid, gid: s.gid };
}
