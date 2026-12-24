import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { safeAbsolute } from "../../shared/paths.ts";
import type { BackupItem, BackupMode, BackupResult, BackupResultItem, DestinationConfig, DumpEngine, MountSummary, PathState } from "../../shared/protocol.ts";
import { bytes } from "../../shared/units.ts";
import type { JobProgress } from "../../shared/progress.ts";
import { counter, measure } from "../measure.ts";
import { decryptStream, encryptStream } from "./crypto.ts";
import { openStore, type Store } from "./stores.ts";
import { composeReferences, hostProvidedPath } from "./inventory.ts";
import { isSqlite, sqliteFiles, sqliteSnapshot } from "./sqlite.ts";
import { RuntimeError } from "../docker.ts";

export const MANIFEST = "manifest.json.dmbak";

/**
 * What is at each path a transfer would restore to. Only a missing path or an empty folder is free: a restore never
 * replaces data on the new host. An empty folder that is a mount point is refused too, because a restore swaps the
 * folder itself and cannot do that to a mounted disk.
 */
export async function checkRestorePaths(paths: string[]): Promise<{ path: string; state: PathState }[]> {
	return Promise.all(paths.map(async (path) => ({ path, state: await restorePathState(path) })));
}

async function restorePathState(path: string): Promise<PathState> {
	if (!safeAbsolute(path) || hostProvidedPath(path)) return "unsafe";
	const info = await lstat(path).catch(() => null);
	if (!info) return "missing";
	if (!info.isDirectory() || (await readdir(path)).length > 0) return "used";
	return (await stat(dirname(path))).dev !== info.dev ? "mount" : "empty";
}

const gzip = () => new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
const gunzip = () => new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>;
const FORMAT = 2;
const STACK_FILE_NAMES = [".env", "compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

/** What the runner needs from the container runtime, so tests can stand in for it. */
export interface BackupRuntime {
	projectMounts(project: string): Promise<{ id: string; name: string; service: string | null; image: string; state: string; mounts: MountSummary[] }[]>;
	volumeMountpoint(name: string, create?: boolean): Promise<string>;
	action(id: string, action: "start" | "stop"): Promise<void>;
	/** The CLI that runs `exec`, docker or podman. */
	cli(): Promise<string>;
	socket: string;
}

export function detectEngine(image: string): DumpEngine | null {
	const name = image.split("@")[0]!.split(":")[0]!.split("/").pop() ?? "";
	if (/^(postgres|postgis|timescaledb|timescaledb-ha|pgvector)$/.test(name)) return "postgres";
	if (/^(mariadb|mysql|percona-server|percona)$/.test(name)) return "mysql";
	if (/^(mongo|mongodb-community-server)$/.test(name)) return "mongo";
	return null;
}

export const DUMP_COMMANDS: Record<DumpEngine, string> = {
	postgres: 'exec pg_dumpall --clean --if-exists -U "${POSTGRES_USER:-postgres}"',
	mysql:
		'P="${MARIADB_ROOT_PASSWORD:-$MYSQL_ROOT_PASSWORD}"; if command -v mariadb-dump >/dev/null 2>&1; then exec mariadb-dump --all-databases --single-transaction --routines --events -uroot -p"$P"; else exec mysqldump --all-databases --single-transaction --routines --events -uroot -p"$P"; fi',
	mongo:
		'if [ -n "$MONGO_INITDB_ROOT_USERNAME" ]; then exec mongodump --archive --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin; else exec mongodump --archive --quiet; fi',
};

export function fileName(item: { id: string; kind: string }): string {
	const tail = item.id.slice(item.id.indexOf(":") + 1);
	const readable = tail.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 60) || "item";
	const hash = new Bun.CryptoHasher("sha256").update(item.id).digest("hex").slice(0, 8);
	if (item.kind === "files") return "stack-files.tar.gz.dmbak";
	if (item.kind === "dump") return `dump-${readable}.gz.dmbak`;
	if (item.kind === "sqlite") return `sqlite-${readable}-${hash}.db.gz.dmbak`;
	return `${item.kind}-${readable}-${hash}.tar.gz.dmbak`;
}

/** The volumes, folders and databases of a compose project that a backup can hold. */
export async function listItems(runtime: BackupRuntime, project: string, directory: string | null, file: string): Promise<BackupItem[]> {
	if (!directory) throw new Error("This stack has no folder on the host. Deploy it before making a complete backup.");
	const items = new Map<string, BackupItem>();
	items.set("files", { id: "files", kind: "files", label: `Stack files (${file} and .env)`, path: directory });
	const containers = await runtime.projectMounts(project);
	if (containers.length === 0) throw new Error("This stack has no containers. Deploy it before making a complete backup.");
	const requirements = new Set<string>();
	const addPath = async (path: string, label: string) => {
		if (dirname(path) === directory && (STACK_FILE_NAMES.includes(basename(path)) || basename(path) === file)) return;
		const info = await lstat(path).catch(() => null);
		if (!info || (!info.isDirectory() && !info.isFile())) throw new Error(`${label} is missing or cannot be read: ${path}`);
		const kind = info.isDirectory() ? "bind" : "file";
		const relativePath = relative(directory, path);
		items.set(`${kind}:${path}`, {
			id: `${kind}:${path}`,
			kind,
			label,
			path,
			// Empty for the stack folder itself, such as a build context of ".", so a restore to another folder finds it too.
			...(relativePath === "" || (!relativePath.startsWith("..") && !isAbsolute(relativePath)) ? { relativePath } : {}),
		});
	};
	for (const c of containers) {
		const engine = detectEngine(c.image);
		if (engine)
			items.set(`dump:${c.service ?? c.name}`, {
				id: `dump:${c.service ?? c.name}`,
				kind: "dump",
				label: `${engine === "mysql" ? "MariaDB or MySQL" : engine === "mongo" ? "MongoDB" : "PostgreSQL"} dump of ${c.service ?? c.name}`,
				container: c.name,
				engine,
			});
		for (const m of c.mounts) {
			if (m.type === "volume" && m.name) {
				items.set(`volume:${m.name}`, { id: `volume:${m.name}`, kind: "volume", label: `Volume ${m.name}`, path: m.source || undefined });
			} else if (m.type === "bind" && m.source) {
				if (hostProvidedPath(m.source)) requirements.add(`Host-provided mount ${m.source} → ${m.destination}`);
				else await addPath(m.source, `Host path ${m.source}`);
			}
		}
	}
	const compose = await composeReferences(directory, file);
	for (const requirement of compose.requirements) requirements.add(requirement);
	for (const ref of compose.references) {
		if (ref.path === resolve(directory, file) || ref.path === resolve(directory, ".env")) continue;
		await addPath(ref.path, ref.label);
	}
	const scanned = new Set<string>();
	for (const item of [...items.values()]) {
		if (item.kind !== "volume" && item.kind !== "bind" && item.kind !== "file") continue;
		const source =
			item.kind === "volume"
				? await runtime.volumeMountpoint(item.id.slice("volume:".length)).catch((error: unknown) => {
						if (error instanceof RuntimeError && error.status === 404) return null;
						throw error;
					})
				: item.path;
		if (!source) continue;
		const databases = item.kind === "file" ? ((await isSqlite(source)) ? [source] : []) : await sqliteFiles(source);
		for (const path of databases) {
			if (scanned.has(path)) continue;
			scanned.add(path);
			items.set(`sqlite:${path}`, { id: `sqlite:${path}`, kind: "sqlite", label: `SQLite snapshot of ${basename(path)}`, path });
		}
	}
	if (requirements.size > 0) {
		const owner = items.get("files") ?? [...items.values()][0];
		if (owner) owner.requirements = [...requirements];
	}
	const order = { files: 0, volume: 1, bind: 2, file: 3, dump: 4, sqlite: 4 };
	return [...items.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.label.localeCompare(b.label));
}

/** Pipes a stream through gzip and encryption into the store, counting bytes and hashing what is stored. */
async function store(
	store: Store,
	key: string,
	source: ReadableStream<Uint8Array>,
	encryptionKey: string,
	onBytes?: (count: number) => void,
): Promise<{ bytes: number; sha256: string }> {
	const writer = await store.writer(key);
	const hash = new Bun.CryptoHasher("sha256");
	let size = 0;
	try {
		const reader = (onBytes ? source.pipeThrough(counter(onBytes)) : source).pipeThrough(gzip()).pipeThrough(encryptStream(encryptionKey)).getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			hash.update(value);
			size += value.length;
			await writer.write(value);
		}
		await writer.end();
	} catch (err) {
		await writer.abort();
		throw err;
	}
	return { bytes: size, sha256: hash.digest("hex") };
}

function spawnOutput(cmd: string[], env: Record<string, string> = {}, cwd?: string) {
	const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const stderr = new Response(proc.stderr).text();
	return { proc, stderr };
}

/** GNU tar exits with 1 when a file changed while it was read, which a live backup can expect. */
async function tarItem(dir: string, names: string[] | null) {
	return spawnOutput(["tar", "--numeric-owner", "-C", dir, "-cf", "-", ...(names ?? ["."])]);
}

export interface RunInput {
	destination: DestinationConfig;
	key: string;
	set: string;
	project: string;
	directory: string | null;
	file?: string;
	items: BackupItem[];
	mode: BackupMode;
	host: string;
}

export async function runBackup(
	runtime: BackupRuntime,
	input: RunInput,
	say: (text: string) => void,
	open: (config: DestinationConfig) => Promise<Store> = openStore,
	progress: (progress: JobProgress) => void = () => {},
): Promise<BackupResult> {
	if (input.destination.kind === "local") {
		const destinationPath = resolve(input.destination.path);
		for (const item of input.items) {
			if (item.kind !== "bind" && item.kind !== "volume") continue;
			const source = item.kind === "volume" ? await runtime.volumeMountpoint(item.id.slice("volume:".length)) : item.path;
			if (source && (destinationPath === resolve(source) || destinationPath.startsWith(`${resolve(source)}/`)))
				throw new Error(`The backup destination is inside ${item.label}. Choose a destination outside the folders being saved.`);
		}
	}
	const target = await open(input.destination);
	const results: BackupResultItem[] = [];
	const stopped: string[] = [];
	try {
		const dumps = input.items.filter((i) => i.kind === "dump" || i.kind === "sqlite");
		const folders = input.items.filter((i) => i.kind !== "dump" && i.kind !== "sqlite");
		for (const item of dumps) {
			if (item.kind === "sqlite") {
				if (!item.path || !(await isSqlite(item.path))) throw new Error(`${item.label} is no longer a SQLite database.`);
				say(`Snapshotting ${item.label}\n`);
				const temporary = await mkdtemp(join(tmpdir(), "dm-sqlite-"));
				try {
					const snapshot = join(temporary, "snapshot.db");
					await sqliteSnapshot(item.path, snapshot);
					const file = fileName(item);
					const saved = await store(target, `${input.set}/${file}`, Bun.file(snapshot).stream(), input.key);
					results.push({
						id: item.id,
						kind: item.kind,
						label: item.label,
						path: item.path,
						file,
						...saved,
						warning: item.warning,
						requirements: item.requirements,
					});
					say(`  ${bytes(saved.bytes)}\n`);
				} finally {
					await rm(temporary, { recursive: true, force: true });
				}
				continue;
			}
			if (!item.container || !item.engine) throw new Error(`${item.label} names no container.`);
			say(`Dumping ${item.label}\n`);
			const cli = await runtime.cli();
			const { proc, stderr } = spawnOutput([cli, "exec", item.container, "sh", "-c", DUMP_COMMANDS[item.engine]], {
				DOCKER_HOST: `unix://${runtime.socket}`,
				CONTAINER_HOST: `unix://${runtime.socket}`,
			});
			const file = fileName(item);
			const saved = await store(target, `${input.set}/${file}`, proc.stdout, input.key);
			const code = await proc.exited;
			if (code !== 0) throw new Error(`The dump of ${item.container} failed with exit code ${code}: ${(await stderr).trim().slice(0, 500)}`);
			results.push({ id: item.id, kind: item.kind, label: item.label, file, ...saved, warning: item.warning, requirements: item.requirements });
			say(`  ${bytes(saved.bytes)}\n`);
		}
		// The size is measured beside the backup, so the share done can be shown once it is known without waiting for it.
		let estimate: number | null = null;
		const paths = await Promise.all(
			folders.map(async (item) =>
				item.kind === "volume"
					? await runtime.volumeMountpoint(item.id.slice("volume:".length)).catch(() => null)
					: item.kind === "files"
						? null
						: (item.path ?? null),
			),
		);
		void measure(paths.filter((path): path is string => path !== null && existsSync(path))).then((size) => (estimate = size));
		let read = 0;
		let part = 0;
		let label = "";
		const report = () => progress({ done: read, total: estimate, unit: "bytes", label, part: [part, folders.length] });
		if (input.mode === "stop" && folders.length > 0) {
			for (const c of await runtime.projectMounts(input.project)) {
				if (c.state !== "running") continue;
				say(`Stopping ${c.name}\n`);
				await runtime.action(c.id, "stop");
				stopped.push(c.id);
			}
		}
		for (const item of folders) {
			const path =
				item.kind === "volume" ? await runtime.volumeMountpoint(item.id.slice("volume:".length)) : item.kind === "files" ? input.directory : item.path;
			if (!path || !existsSync(path)) throw new Error(`${item.label} is missing on this host.`);
			const info = await lstat(path);
			if (item.kind === "file" ? !info.isFile() : !info.isDirectory()) throw new Error(`${item.label} changed type before it could be saved.`);
			say(`Saving ${item.label}\n`);
			part++;
			label = item.label;
			report();
			if (item.kind === "files" && input.file && !/^[A-Za-z0-9._-]{1,128}\.ya?ml$/.test(input.file)) throw new Error("The stack file name is invalid.");
			const names =
				item.kind === "files"
					? [...new Set([...(input.file ? [input.file] : []), ...STACK_FILE_NAMES])].filter((n) => existsSync(join(path, n)))
					: item.kind === "file"
						? [basename(path)]
						: null;
			if (names && names.length === 0) throw new Error("The stack files are missing on the host.");
			const { proc, stderr } = await tarItem(item.kind === "file" ? dirname(path) : path, names);
			const file = fileName(item);
			const saved = await store(target, `${input.set}/${file}`, proc.stdout, input.key, (count) => {
				read += count;
				report();
			});
			const code = await proc.exited;
			const errors = (await stderr).trim();
			if (code > 1 || (code === 1 && input.mode !== "live")) throw new Error(`tar failed with exit code ${code}: ${errors.slice(0, 500)}`);
			const warning = [item.warning, code === 1 ? "Some files changed while they were read." : undefined].filter(Boolean).join(" ") || undefined;
			results.push({
				id: item.id,
				kind: item.kind,
				label: item.label,
				path: item.kind === "volume" ? undefined : path,
				relativePath: item.relativePath,
				requirements: item.requirements,
				file,
				...saved,
				warning,
			});
			say(`  ${bytes(saved.bytes)}${warning ? `, ${warning}` : ""}\n`);
		}
	} catch (err) {
		await target.remove(input.set).catch(() => {});
		await target.close().catch(() => {});
		throw err;
	} finally {
		for (const id of stopped) {
			try {
				await runtime.action(id, "start");
			} catch (err) {
				say(`Could not start ${id.slice(0, 12)} again: ${(err as Error).message}\n`);
			}
		}
		if (stopped.length > 0) say(`Started ${stopped.length} container(s) again\n`);
	}
	const manifest = { format: FORMAT, created: new Date().toISOString(), host: input.host, project: input.project, mode: input.mode, items: results };
	try {
		await store(target, `${input.set}/${MANIFEST}`, new Blob([JSON.stringify(manifest, null, 1)]).stream(), input.key);
	} finally {
		await target.close();
	}
	const total = results.reduce((n, r) => n + r.bytes, 0);
	say(`Backup complete, ${results.length} item(s), ${bytes(total)} stored encrypted\n`);
	return { items: results, bytes: total };
}

async function readManifest(target: Store, set: string, key: string): Promise<{ items: BackupResultItem[]; project: string }> {
	const text = await new Response(target.read(`${set}/${MANIFEST}`).pipeThrough(decryptStream(key)).pipeThrough(gunzip())).text();
	const manifest = JSON.parse(text) as { format: number; items: BackupResultItem[]; project: string };
	if (manifest.format !== 1 && manifest.format !== FORMAT) throw new Error(`This backup has format ${manifest.format}, which this agent cannot read.`);
	return manifest;
}

/** Decrypts every file and checks it against the hash taken when it was written, without restoring anything. */
export async function verifyBackup(
	input: { destination: DestinationConfig; key: string; set: string },
	say: (text: string) => void,
	open = openStore,
	progress: (progress: JobProgress) => void = () => {},
): Promise<void> {
	const target = await open(input.destination);
	try {
		const manifest = await readManifest(target, input.set, input.key);
		const total = manifest.items.reduce((sum, item) => sum + item.bytes, 0);
		let done = 0;
		for (const [index, item] of manifest.items.entries()) {
			const part: [number, number] = [index + 1, manifest.items.length];
			progress({ done, total, unit: "bytes", label: `Checking ${item.label}`, part });
			await verifyItem(target, input.set, input.key, item, (count) => {
				done += count;
				progress({ done, total, unit: "bytes", label: `Checking ${item.label}`, part });
			});
			say(`${item.label}: ok\n`);
		}
		say("Every file decrypts and matches.\n");
	} finally {
		await target.close();
	}
}

async function verifyItem(target: Store, set: string, key: string, item: BackupResultItem, onBytes?: (count: number) => void): Promise<void> {
	const hash = new Bun.CryptoHasher("sha256");
	let size = 0;
	const source = target.read(`${set}/${item.file}`);
	const tapped = source.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				hash.update(chunk);
				size += chunk.length;
				onBytes?.(chunk.length);
				controller.enqueue(chunk);
			},
		}),
	);
	const reader = tapped.pipeThrough(decryptStream(key)).pipeThrough(gunzip()).getReader();
	for (;;) if ((await reader.read()).done) break;
	if (hash.digest("hex") !== item.sha256 || size !== item.bytes) throw new Error(`${item.label} does not match what was written.`);
}

/** Unpacks an archive into a private staging folder. */
export async function extractFiles(stream: ReadableStream<Uint8Array>, dir: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	const proc = Bun.spawn(["tar", "--numeric-owner", "-C", dir, "-xpf", "-"], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
	const stderr = new Response(proc.stderr).text();
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		proc.stdin.write(value);
		await proc.stdin.flush();
	}
	await proc.stdin.end();
	const code = await proc.exited;
	if (code !== 0) throw new Error(`tar failed with exit code ${code}: ${(await stderr).trim().slice(0, 500)}`);
}

interface RestoreReplacement {
	path: string;
	prepared: string;
	old: string;
	movedOld: boolean;
	installed: boolean;
}

/** Reverses installed replacements in the order opposite to their installation. */
async function rollback(replacements: RestoreReplacement[]): Promise<void> {
	const failures: string[] = [];
	for (const replacement of [...replacements].reverse()) {
		try {
			if (replacement.installed) await rm(replacement.path, { recursive: true, force: true });
			if (replacement.movedOld) await rename(replacement.old, replacement.path);
		} catch (err) {
			failures.push(`${replacement.path}: ${(err as Error).message}`);
		}
	}
	if (failures.length > 0) throw new Error(`Restore rollback needs manual attention: ${failures.join("; ")}`);
}

export async function restoreBackup(
	runtime: BackupRuntime,
	input: {
		destination: DestinationConfig;
		key: string;
		set: string;
		project: string;
		directory: string | null;
		items: string[];
		mappings?: Record<string, string>;
	},
	say: (text: string) => void,
	open = openStore,
	progress: (progress: JobProgress) => void = () => {},
): Promise<void> {
	const target = await open(input.destination);
	const stopped: string[] = [];
	try {
		const manifest = await readManifest(target, input.set, input.key);
		const chosen = manifest.items.filter((i) => input.items.includes(i.id));
		if (chosen.length === 0) throw new Error("None of the chosen items are in this backup.");
		const dumps = chosen.filter((i) => i.kind === "dump" || i.kind === "sqlite");
		const folders = chosen.filter((i) => i.kind !== "dump" && i.kind !== "sqlite");
		const paths = new Map<string, string>();
		for (const item of folders) {
			if (item.kind === "volume") continue;
			const mapped = input.mappings?.[item.id];
			if (mapped !== undefined && item.kind !== "bind" && item.kind !== "file") throw new Error(`${item.label} cannot be mapped to another path.`);
			const path =
				mapped ??
				(item.kind === "files"
					? input.directory
					: item.relativePath !== undefined && input.directory
						? resolve(input.directory, item.relativePath)
						: item.path);
			if (!path || !isAbsolute(path) || normalize(path) !== path || path === "/" || path.includes("\0"))
				throw new Error(`${item.label} needs a safe absolute restore path.`);
			if ([...paths.values()].includes(path)) throw new Error(`Two backup items would restore to ${path}.`);
			const existing = await lstat(path).catch(() => null);
			if (existing?.isSymbolicLink()) throw new Error(`${item.label} would replace a symbolic link at ${path}. Choose a regular path.`);
			if (existing && (item.kind === "file" ? !existing.isFile() : !existing.isDirectory()))
				throw new Error(`${item.label} has a different file type at ${path}.`);
			paths.set(item.id, path);
		}
		say(`Checking ${chosen.length} archive(s) before stopping containers\n`);
		const total = chosen.reduce((sum, item) => sum + item.bytes, 0);
		let done = 0;
		for (const [index, item] of chosen.entries()) {
			const part: [number, number] = [index + 1, chosen.length];
			progress({ done, total, unit: "bytes", label: `Checking ${item.label}`, part });
			await verifyItem(target, input.set, input.key, item, (count) => {
				done += count;
				progress({ done, total, unit: "bytes", label: `Checking ${item.label}`, part });
			});
		}
		const folderTotal = folders.reduce((sum, item) => sum + item.bytes, 0);
		let unpacked = 0;
		const stages: string[] = [];
		const replacements: RestoreReplacement[] = [];
		try {
			for (const item of folders) {
				const path = item.kind === "volume" ? await runtime.volumeMountpoint(item.id.slice("volume:".length), true) : paths.get(item.id);
				if (!path) throw new Error(`${item.label} has no destination on this host.`);
				await mkdir(dirname(path), { recursive: true });
				const staging = await mkdtemp(`${path}.dm-restore-`);
				stages.push(staging);
				say(`Preparing ${item.label} for ${path}\n`);
				const part: [number, number] = [folders.indexOf(item) + 1, folders.length];
				const label = `Unpacking ${item.label}`;
				progress({ done: unpacked, total: folderTotal, unit: "bytes", label, part });
				await extractFiles(
					target
						.read(`${input.set}/${item.file}`)
						.pipeThrough(
							counter((count) => {
								unpacked += count;
								progress({ done: unpacked, total: folderTotal, unit: "bytes", label, part });
							}),
						)
						.pipeThrough(decryptStream(input.key))
						.pipeThrough(gunzip()),
					staging,
				);
				const add = (destination: string, prepared: string) => {
					replacements.push({ path: destination, prepared, old: `${destination}.dm-old-${crypto.randomUUID()}`, movedOld: false, installed: false });
				};
				if (item.kind === "files") {
					for (const name of await readdir(staging)) {
						if (!(STACK_FILE_NAMES.includes(name) || /^[A-Za-z0-9._-]{1,128}\.ya?ml$/.test(name)) || !(await lstat(join(staging, name))).isFile())
							throw new Error(`The stack files archive has an unexpected entry: ${name}`);
						add(join(path, name), join(staging, name));
					}
				} else if (item.kind === "file") {
					const name = basename(item.path ?? item.id.slice("file:".length));
					if (!(await lstat(join(staging, name)).catch(() => null))?.isFile()) throw new Error(`The archive does not contain ${name}.`);
					add(path, join(staging, name));
				} else add(path, staging);
			}
			const destinations = new Set<string>();
			for (const replacement of replacements) {
				if (destinations.has(replacement.path)) throw new Error(`Two backup items would restore to ${replacement.path}.`);
				destinations.add(replacement.path);
			}
			replacements.sort((a, b) => b.path.split("/").length - a.path.split("/").length);
			for (const c of await runtime.projectMounts(input.project)) {
				if (c.state !== "running" || folders.length === 0) continue;
				say(`Stopping ${c.name}\n`);
				await runtime.action(c.id, "stop");
				stopped.push(c.id);
			}
			try {
				for (const replacement of replacements) {
					await mkdir(dirname(replacement.path), { recursive: true });
					if (existsSync(replacement.path)) {
						await rename(replacement.path, replacement.old);
						replacement.movedOld = true;
					}
					await rename(replacement.prepared, replacement.path);
					replacement.installed = true;
				}
			} catch (err) {
				try {
					await rollback(replacements);
				} catch (rollbackError) {
					throw new Error(`${(err as Error).message}. ${(rollbackError as Error).message}`);
				}
				throw err;
			}
			for (const replacement of replacements)
				if (replacement.movedOld)
					await rm(replacement.old, { recursive: true, force: true }).catch((err: Error) =>
						say(`Could not remove old copy ${replacement.old}: ${err.message}\n`),
					);
		} finally {
			for (const staging of stages) await rm(staging, { recursive: true, force: true }).catch(() => {});
		}
		for (const item of dumps)
			say(
				`${item.label} is kept in the backup. ${item.kind === "sqlite" ? "Place its decrypted .db file after stopping the application" : "Load it by hand, see the README"}, so a restore never replaces a running database by surprise.\n`,
			);
		say("Restore complete.\n");
	} finally {
		for (const id of stopped) {
			try {
				await runtime.action(id, "start");
			} catch (err) {
				say(`Could not start ${id.slice(0, 12)} again: ${(err as Error).message}\n`);
			}
		}
		if (stopped.length > 0) say(`Started ${stopped.length} container(s) again\n`);
		await target.close();
	}
}

export async function deleteBackup(input: { destination: DestinationConfig; set: string }, open = openStore): Promise<void> {
	const target = await open(input.destination);
	try {
		await target.remove(input.set);
	} finally {
		await target.close();
	}
}

/** Writes, reads back and deletes a small file, so a destination is known to work before the first backup. */
export async function testDestination(config: DestinationConfig, open = openStore): Promise<string> {
	const target = await open(config);
	const key = `.rabbithop-test-${Date.now().toString(36)}`;
	try {
		const writer = await target.writer(key);
		await writer.write(new TextEncoder().encode("ok"));
		await writer.end();
		const back = await new Response(target.read(key)).text();
		if (back !== "ok") throw new Error("A test file read back different from what was written.");
		await target.remove(key);
		return config.kind === "local" ? `Wrote and read a test file in ${config.path}.` : "Wrote, read and deleted a test file.";
	} finally {
		await target.close();
	}
}
