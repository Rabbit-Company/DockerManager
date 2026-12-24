import { timingSafeEqual } from "node:crypto";
import { chmod, chown, lstat, mkdir, mkdtemp, readdir, readlink, rename, rm, utimes } from "node:fs/promises";
import type { Stats } from "node:fs";
import { networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import type { PathState, SyncSourceItem, SyncTargetItem } from "../shared/protocol.ts";
import { below, hostProvidedPath, safeAbsolute } from "../shared/paths.ts";
import type { JobProgress } from "../shared/progress.ts";
import { bytes } from "../shared/units.ts";
import { BackupIntegrityError, decodeKey, decryptStream, encryptStream } from "./backup/crypto.ts";
import { checkRestorePaths, extractFiles } from "./backup/runner.ts";

/**
 * Direct transfers between two agents. The controller asks the target to open a one-time receiver and hands its
 * addresses, a token and a fresh key to the source. The source walks each folder, keeps a signature of every entry, and
 * streams a tar of it, encrypted with the key, to the target. A second pass, once the stack is stopped, sends only the
 * entries whose signature changed and a list of those that are gone. When the target cannot be reached, the same
 * stream goes through the controller in parts.
 */

const SESSION = /^[A-Za-z0-9_-]{16,64}$/;
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/;
/** Largest header: the deletions of one item. */
const MAX_HEADER = 64 * 1024 * 1024;
/** Size of one part sent through the controller, below its request body limit. */
export const RELAY_PART = 16 * 1024 * 1024;
const RECEIVER_IDLE_MS = 30 * 60_000;
const MANIFEST_TTL_MS = 6 * 3_600_000;
const TOKEN_HEADER = "X-RabbitHop-Token";
export const LAST_HEADER = "X-RabbitHop-Last";

export interface SyncRuntime {
	volumeMountpoint(name: string): Promise<string>;
}

/** How an agent reaches the controller, for transfers that go through it. */
export interface ControllerLink {
	controller: string;
	hostId: number;
	secret: string;
}

interface Header {
	session: string;
	seq: number;
	item: string;
	phase: 1 | 2;
	deletions: string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** A stream that yields `head` and then everything `reader` yields. */
function prefixed(head: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> {
	let sent = head.length === 0;
	return new ReadableStream({
		async pull(controller) {
			if (!sent) {
				sent = true;
				controller.enqueue(head);
				return;
			}
			const { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

/** A path inside an item as tar names it: relative, without "." or ".." segments. */
function relativeEntry(path: unknown): path is string {
	if (typeof path !== "string" || path.length === 0 || path.length > 4096 || path.includes("\0") || path.startsWith("/")) return false;
	return path.split("/").every((part) => part.length > 0 && part !== "." && part !== "..");
}

// The sender

/** A signature of each entry by its path relative to the item: anything that changes its content or metadata changes it. */
export type Manifest = Map<string, string>;

const signature = async (path: string): Promise<string | null> => {
	const info = await lstat(path, { bigint: true }).catch(() => null);
	if (!info) return null;
	const type = info.isDirectory() ? "d" : info.isFile() ? "f" : info.isSymbolicLink() ? "l" : "o";
	const link = type === "l" ? await readlink(path).catch(() => "") : "";
	return `${type}|${info.mode}|${info.uid}|${info.gid}|${type === "d" ? 0 : info.size}|${info.mtimeNs}|${info.ctimeNs}|${link}`;
};

/** Walks a folder, or takes one file, without following symbolic links. Entries that vanish during the walk are left out. */
export async function walk(root: string, file: boolean): Promise<{ manifest: Manifest; size: number }> {
	const manifest: Manifest = new Map();
	let size = 0;
	const add = async (path: string, rel: string): Promise<string | null> => {
		const sig = await signature(path);
		if (sig === null) return null;
		manifest.set(rel, sig);
		const fields = sig.split("|");
		if (fields[0] === "f") size += Number(fields[4]);
		return fields[0]!;
	};
	if (file) {
		if ((await add(root, basename(root))) !== "f") throw new Error(`${root} is not a regular file.`);
		return { manifest, size };
	}
	if ((await add(root, ".")) !== "d") throw new Error(`${root} is not a folder.`);
	const pending = [""];
	while (pending.length > 0) {
		const rel = pending.pop()!;
		const names = await readdir(rel === "" ? root : join(root, rel)).catch(() => [] as string[]);
		for (const name of names.sort()) {
			const child = rel === "" ? name : `${rel}/${name}`;
			if ((await add(join(root, child), child)) === "d") pending.push(child);
		}
	}
	return { manifest, size };
}

/** What changed since `before`: entries to send, in walk order so folders come before what they hold, and entries to remove first. */
export function changes(before: Manifest, now: Manifest): { send: string[]; remove: string[] } {
	const send: string[] = [];
	const remove: string[] = [];
	for (const [rel, sig] of now) {
		const old = before.get(rel);
		if (old === sig) continue;
		send.push(rel);
		// A folder that became a file, or the other way round, is removed before the new one is written.
		if (old !== undefined && old[0] !== sig[0]) remove.push(rel);
	}
	for (const rel of before.keys()) if (!now.has(rel)) remove.push(rel);
	return { send, remove: remove.filter((rel) => rel !== ".") };
}

/**
 * The changed entries of a folder and every folder above them, parents first. The target unpacks changes apart and
 * moves them into place, so each folder it creates there needs its real owner and mode from the archive.
 */
export function withParents(names: string[]): string[] {
	const all = new Set<string>(["."]);
	for (const name of names) {
		const parts = name.split("/");
		for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join("/"));
	}
	const depth = (name: string) => (name === "." ? 0 : name.split("/").length);
	return [...all].sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
}

interface Sent {
	manifests: Map<string, Manifest>;
	seq: number;
	expires: number;
}

/** What each transfer has sent, kept between the copy while running and the final pass. */
const sentState = new Map<string, Sent>();

export function forgetSent(session: string): void {
	sentState.delete(session);
}

function sentFor(session: string): Sent {
	const now = Date.now();
	for (const [key, value] of sentState) if (value.expires < now) sentState.delete(key);
	let state = sentState.get(session);
	if (!state) {
		state = { manifests: new Map(), seq: 0, expires: 0 };
		sentState.set(session, state);
	}
	state.expires = now + MANIFEST_TTL_MS;
	return state;
}

export interface SyncTransport {
	/** Where the data goes, for the output. */
	label: string;
	send(seq: number, body: ReadableStream<Uint8Array>): Promise<unknown>;
}

export function directTransport(url: string, session: string, token: string): SyncTransport {
	return {
		label: `directly to ${new URL(url).host}`,
		async send(_seq, body) {
			const res = await fetch(`${url}/sync/${session}`, {
				method: "POST",
				headers: { [TOKEN_HEADER]: token, "Content-Type": "application/octet-stream" },
				body,
				duplex: "half",
			} as RequestInit);
			const reply = (await res.json().catch(() => ({}))) as { error?: string };
			if (!res.ok) throw new Error(reply.error ?? `The target answered ${res.status}.`);
			return reply;
		},
	};
}

function relayUrl(link: ControllerLink, session: string, seq: number, part: number, last?: boolean): string {
	const url = new URL(`/api/agent/relay/${session}/${seq}/${part}`, link.controller);
	url.searchParams.set("host", String(link.hostId));
	if (last !== undefined) url.searchParams.set("last", last ? "1" : "0");
	return url.toString();
}

const authorization = (link: ControllerLink) => ({ Authorization: `Bearer ${link.hostId}.${link.secret}` });

export function relayTransport(link: ControllerLink, session: string): SyncTransport {
	return {
		label: "through the controller",
		async send(seq, body) {
			const reader = body.getReader();
			for (let part = 0, done = false; !done; part++) {
				const chunks: Uint8Array[] = [];
				let size = 0;
				while (size < RELAY_PART) {
					const next = await reader.read();
					if (next.done) {
						done = true;
						break;
					}
					chunks.push(next.value);
					size += next.value.length;
				}
				const res = await fetch(relayUrl(link, session, seq, part, done), {
					method: "POST",
					headers: { ...authorization(link), "Content-Type": "application/octet-stream" },
					body: concat(chunks),
				});
				const reply = (await res.json().catch(() => ({}))) as { error?: string; message?: string; result?: unknown };
				if (!res.ok) throw new Error(reply.message ?? reply.error ?? `The controller answered ${res.status}.`);
				if (done) return reply.result;
			}
		},
	};
}

/** The first address of the target that answers with this transfer's token, or the controller when none does. */
export async function chooseTransport(urls: string[], session: string, token: string, link: ControllerLink | null): Promise<SyncTransport> {
	const reachable = await Promise.all(
		urls.map(async (url) => {
			try {
				const res = await fetch(`${url}/sync/${session}`, { headers: { [TOKEN_HEADER]: token }, signal: AbortSignal.timeout(3000) });
				return res.status === 204 ? url : null;
			} catch {
				return null;
			}
		}),
	);
	const url = reachable.find((candidate) => candidate !== null);
	if (url) return directTransport(url, session, token);
	if (!link) throw new Error("The target cannot be reached.");
	return relayTransport(link, session);
}

async function itemRoot(runtime: SyncRuntime, item: SyncSourceItem | SyncTargetItem): Promise<string> {
	if (item.kind === "volume") {
		if (!VOLUME.test(item.volume ?? "")) throw new Error(`${item.id} names no volume.`);
		return runtime.volumeMountpoint(item.volume!);
	}
	if (!safeAbsolute(item.path ?? "") || hostProvidedPath(item.path!)) throw new Error(`${item.id} has no safe path.`);
	return item.path!;
}

function tarStream(
	root: string,
	file: boolean,
	names: string[] | null,
): { stream: ReadableStream<Uint8Array>; exited: Promise<{ code: number; errors: string }>; kill: () => void } {
	const args = ["tar", "--numeric-owner", "-C", file ? dirname(root) : root, "-cf", "-"];
	const list = names === null ? null : names.map((name) => (file || name === "." ? name : `./${name}`));
	const proc = Bun.spawn(list === null ? [...args, file ? basename(root) : "."] : [...args, "--no-recursion", "--null", "-T", "-"], {
		stdin: list === null ? "ignore" : "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	if (list !== null) {
		const stdin = proc.stdin as import("bun").FileSink;
		stdin.write(list.map((name) => `${name}\0`).join(""));
		void stdin.end();
	}
	const errors = new Response(proc.stderr).text();
	return {
		stream: proc.stdout,
		exited: proc.exited.then(async (code) => ({ code, errors: (await errors).trim().slice(0, 500) })),
		kill: () => proc.kill(),
	};
}

export interface SendInput {
	session: string;
	key: string;
	phase: 1 | 2;
	items: SyncSourceItem[];
}

/**
 * Sends each item. The first phase sends everything and keeps what it saw; the second sends what changed since then.
 * Files that change while the first phase reads them are sent again by the second.
 */
export async function sendItems(
	runtime: SyncRuntime,
	transport: SyncTransport,
	input: SendInput,
	say: (text: string) => void,
	progress: (progress: JobProgress) => void = () => {},
): Promise<{ bytes: number }> {
	decodeKey(input.key);
	const state = sentFor(input.session);
	// Everything is walked first, so the size of the whole send is known before the first byte goes.
	const planned: {
		item: SyncSourceItem;
		root: string;
		file: boolean;
		manifest: Manifest;
		names: string[] | null;
		changed: number;
		deletions: string[];
		size: number;
	}[] = [];
	for (const item of input.items) {
		const root = await itemRoot(runtime, item);
		const file = item.kind === "file";
		const { manifest, size } = await walk(root, file);
		if (input.phase === 1) {
			planned.push({ item, root, file, manifest, names: null, changed: 0, deletions: [], size });
			continue;
		}
		const before = state.manifests.get(item.id);
		if (!before) throw new Error(`The first copy of ${item.label} is missing on this host. Start the transfer again.`);
		const changed = changes(before, manifest);
		if (changed.send.length === 0 && changed.remove.length === 0) {
			say(`${item.label}: nothing changed\n`);
			continue;
		}
		const changedSize = changed.send.reduce((sum, rel) => sum + (manifest.get(rel)?.[0] === "f" ? Number(manifest.get(rel)!.split("|")[4]) : 0), 0);
		planned.push({
			item,
			root,
			file,
			manifest,
			names: file ? changed.send : withParents(changed.send),
			changed: changed.send.length,
			deletions: changed.remove,
			size: changedSize,
		});
	}
	const grand = planned.reduce((sum, entry) => sum + entry.size, 0);
	let total = 0;
	for (const [index, { item, root, file, manifest, names, changed, deletions, size }] of planned.entries()) {
		if (input.phase === 2) say(`${item.label}: ${changed} changed, ${deletions.length} removed, ${bytes(size)}, sending ${transport.label}\n`);
		else say(`${item.label}: ${manifest.size} entries, ${bytes(size)}, sending ${transport.label}\n`);
		const part: [number, number] = [index + 1, planned.length];
		const label = input.phase === 2 ? `Changes to ${item.label}` : item.label;
		progress({ done: total, total: grand, unit: "bytes", label, part });
		const started = Date.now();
		const header: Header = { session: input.session, seq: ++state.seq, item: item.id, phase: input.phase, deletions };
		const head = encoder.encode(JSON.stringify(header));
		const length = new Uint8Array(4);
		new DataView(length.buffer).setUint32(0, head.length);
		const tar = tarStream(root, file, names);
		let sent = 0;
		const counted = tar.stream.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					sent += chunk.length;
					progress({ done: total + sent, total: grand, unit: "bytes", label, part });
					controller.enqueue(chunk);
				},
			}),
		);
		const body = prefixed(concat([length, head]), counted.getReader()).pipeThrough(encryptStream(input.key));
		try {
			await transport.send(header.seq, body);
		} catch (err) {
			tar.kill();
			throw err;
		}
		const { code, errors } = await tar.exited;
		if (code > 1) throw new Error(`tar failed with exit code ${code} for ${item.label}: ${errors}`);
		// Exit code 1 means files changed or vanished while tar read them. The final pass sends those again.
		if (code === 1)
			say(`  ${errors.split("\n")[0] || "Some files changed while they were read."}${input.phase === 1 ? " The final pass sends them again." : ""}\n`);
		state.manifests.set(item.id, manifest);
		total += sent;
		const seconds = (Date.now() - started) / 1000;
		say(`  ${bytes(sent)} in ${seconds < 1 ? "under a second" : `${Math.round(seconds)}s`}\n`);
	}
	return { bytes: total };
}

// The receiver

interface ReceiverItem extends SyncTargetItem {
	/** The first phase may clear what is there: a fresh volume, or a folder inside the new stack folder. */
	replace: boolean;
	copied: boolean;
}

interface Receiver {
	session: string;
	key: string;
	token: Buffer;
	items: Map<string, ReceiverItem>;
	seq: number;
	busy: boolean;
	failed: string | null;
	server: ReturnType<typeof Bun.serve> | null;
	timer: ReturnType<typeof setTimeout> | null;
}

const receivers = new Map<string, Receiver>();

export interface OpenInput {
	session: string;
	key: string;
	token: string;
	/** The new stack folder, written by the stage step. */
	directory: string;
	items: SyncTargetItem[];
}

/** Addresses other hosts may reach this one at, without loopback and container bridges. */
export function localAddresses(): string[] {
	const found: string[] = [];
	for (const [name, entries] of Object.entries(networkInterfaces())) {
		if (/^(docker|br-|veth|cni|podman|flannel|cali|virbr|lxc|tailscale|wg)/.test(name)) continue;
		for (const entry of entries ?? []) if (entry.family === "IPv4" && !entry.internal) found.push(entry.address);
	}
	return found;
}

/** Opens a receiver for one transfer. Its paths must be free, as the controller checked, unless they are new. */
export async function openReceiver(
	runtime: SyncRuntime,
	input: OpenInput,
	listen: { hostname: string; addresses: () => string[] } = { hostname: "0.0.0.0", addresses: localAddresses },
): Promise<{ port: number; addresses: string[] }> {
	if (!SESSION.test(input.session)) throw new Error("Bad transfer session.");
	if (receivers.has(input.session)) throw new Error("This transfer is already open.");
	decodeKey(input.key);
	if (typeof input.token !== "string" || input.token.length < 32 || input.token.length > 128) throw new Error("Bad transfer token.");
	if (!safeAbsolute(input.directory)) throw new Error("Bad stack folder.");
	if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 500) throw new Error("Bad transfer items.");
	const items = new Map<string, ReceiverItem>();
	const paths: string[] = [];
	for (const raw of input.items) {
		const item = raw as SyncTargetItem;
		if (typeof item.id !== "string" || item.id.length > 4200 || items.has(item.id)) throw new Error("Bad transfer item.");
		if (item.kind !== "bind" && item.kind !== "file" && item.kind !== "volume") throw new Error(`${item.id} has an unknown kind.`);
		if (item.kind === "volume") {
			if (!VOLUME.test(item.volume ?? "")) throw new Error(`${item.id} names no volume.`);
			items.set(item.id, { id: item.id, kind: "volume", volume: item.volume, replace: true, copied: false });
			continue;
		}
		if (!safeAbsolute(item.path ?? "") || hostProvidedPath(item.path!)) throw new Error(`${item.id} has no safe path.`);
		const inside = below(input.directory, item.path!) !== null;
		items.set(item.id, { id: item.id, kind: item.kind, path: item.path, replace: inside, copied: false });
		if (!inside) paths.push(item.path!);
	}
	const states = new Map((await checkRestorePaths(paths)).map((entry) => [entry.path, entry.state] as [string, PathState]));
	for (const item of items.values()) {
		if (item.replace) continue;
		const state = states.get(item.path!);
		if (state !== "missing" && !(state === "empty" && item.kind === "bind")) throw new Error(`${item.path} is not free on this host (${state}).`);
	}
	const receiver: Receiver = {
		session: input.session,
		key: input.key,
		token: Buffer.from(input.token),
		items,
		seq: 0,
		busy: false,
		failed: null,
		server: null,
		timer: null,
	};
	receivers.set(input.session, receiver);
	touch(receiver);
	try {
		receiver.server = Bun.serve({
			port: 0,
			hostname: listen.hostname,
			idleTimeout: 255,
			maxRequestBodySize: Number.MAX_SAFE_INTEGER,
			fetch: (req) => serve(runtime, receiver, req),
		});
	} catch (err) {
		closeReceiver(input.session);
		throw err;
	}
	return { port: receiver.server.port!, addresses: listen.addresses() };
}

export function closeReceiver(session: string): void {
	const receiver = receivers.get(session);
	if (!receiver) return;
	receivers.delete(session);
	if (receiver.timer) clearTimeout(receiver.timer);
	void receiver.server?.stop(true);
}

function touch(receiver: Receiver): void {
	if (receiver.timer) clearTimeout(receiver.timer);
	receiver.timer = setTimeout(() => closeReceiver(receiver.session), RECEIVER_IDLE_MS);
	receiver.timer.unref?.();
}

async function serve(runtime: SyncRuntime, receiver: Receiver, req: Request): Promise<Response> {
	const url = new URL(req.url);
	if (url.pathname !== `/sync/${receiver.session}`) return Response.json({ error: "Not found." }, { status: 404 });
	const token = Buffer.from(req.headers.get(TOKEN_HEADER) ?? "");
	if (token.length !== receiver.token.length || !timingSafeEqual(token, receiver.token)) return Response.json({ error: "Wrong token." }, { status: 403 });
	if (req.method === "GET") return new Response(null, { status: 204 });
	if (req.method !== "POST" || !req.body) return Response.json({ error: "Send the data with POST." }, { status: 405 });
	try {
		return Response.json(await receive(runtime, receiver.session, req.body));
	} catch (err) {
		return Response.json({ error: (err as Error).message }, { status: 400 });
	}
}

/** Reads data that came through the controller, part after part. */
export function relayStream(link: ControllerLink, session: string, seq: number): ReadableStream<Uint8Array> {
	let part = 0;
	let last = false;
	let current: ReadableStreamDefaultReader<Uint8Array> | null = null;
	return new ReadableStream({
		async pull(controller) {
			for (;;) {
				if (!current) {
					if (last) {
						controller.close();
						return;
					}
					const res = await fetch(relayUrl(link, session, seq, part++), { headers: authorization(link) });
					if (!res.ok) throw new Error(`The controller answered ${res.status} for part ${part - 1}.`);
					last = res.headers.get(LAST_HEADER) === "1";
					if (!res.body) continue;
					current = res.body.getReader();
				}
				const next = await current.read();
				if (next.done) {
					current = null;
					continue;
				}
				controller.enqueue(next.value);
				return;
			}
		},
		cancel(reason) {
			return current?.cancel(reason);
		},
	});
}

/** Removes an entry inside `root` without following a symbolic link on the way there. */
async function removeInside(root: string, rel: string): Promise<void> {
	const parts = rel.split("/");
	let at = root;
	for (const part of parts.slice(0, -1)) {
		at = join(at, part);
		const info = await lstat(at).catch(() => null);
		if (!info) return;
		if (!info.isDirectory()) return;
	}
	await rm(join(at, parts.at(-1)!), { recursive: true, force: true });
}

async function copyMetadata(info: Stats, path: string): Promise<void> {
	// An agent without root cannot give files away, and keeps them as its own.
	await chown(path, info.uid, info.gid).catch(() => {});
	await chmod(path, info.mode & 0o7777);
	await utimes(path, info.atime, info.mtime);
}

/**
 * Moves what a later pass unpacked apart into place, one entry at a time. A folder on the target is only entered
 * when it is a real folder, so a link there, even one an earlier pass wrote, is replaced and never written through.
 */
async function mergeInto(from: string, to: string): Promise<void> {
	for (const name of await readdir(from)) {
		const source = join(from, name);
		const target = join(to, name);
		const info = await lstat(source);
		const existing = await lstat(target).catch(() => null);
		if (info.isDirectory() && existing?.isDirectory()) {
			// Read only folders still give up their entries.
			await chmod(source, 0o700);
			await mergeInto(source, target);
			await copyMetadata(info, target);
			continue;
		}
		if (existing) await rm(target, { recursive: true, force: true });
		await rename(source, target);
	}
}

/** Applies one item's data from the source. Any failure ends the transfer, so nothing more is written. */
export async function receive(runtime: SyncRuntime, session: string, stream: ReadableStream<Uint8Array>): Promise<{ item: string; bytes: number }> {
	const receiver = receivers.get(session);
	if (!receiver) throw new Error("This transfer is not open on the target.");
	if (receiver.failed) throw new Error(`This transfer already failed on the target: ${receiver.failed}`);
	if (receiver.busy) throw new Error("The target is still writing other data of this transfer.");
	receiver.busy = true;
	touch(receiver);
	// Only data sealed with this transfer's key can end it; anything else is turned away and the transfer goes on.
	let authentic = false;
	try {
		const reader = stream.pipeThrough(decryptStream(receiver.key)).getReader();
		let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(0);
		const fill = async (size: number) => {
			while (buffer.length < size) {
				const next = await reader.read();
				if (next.done) throw new Error("The data ended before its header.");
				buffer = concat([buffer, next.value]);
			}
		};
		await fill(4);
		const length = new DataView(buffer.buffer, buffer.byteOffset, 4).getUint32(0);
		if (length > MAX_HEADER) throw new Error("The header is too large.");
		await fill(4 + length);
		authentic = true;
		const header = JSON.parse(decoder.decode(buffer.subarray(4, 4 + length))) as Header;
		const rest = buffer.slice(4 + length);
		if (header.session !== session || !Number.isSafeInteger(header.seq) || header.seq <= receiver.seq) throw new Error("This data was already received.");
		receiver.seq = header.seq;
		const item = receiver.items.get(header.item);
		if (!item) throw new Error("The data is for something this transfer does not include.");
		if (header.phase !== 1 && header.phase !== 2) throw new Error("Unknown transfer phase.");
		if (header.phase === 2 && !item.copied) throw new Error(`${item.id} changed before its first copy arrived.`);
		if (!Array.isArray(header.deletions) || !header.deletions.every(relativeEntry)) throw new Error("A removed path is not inside its folder.");
		const tar = prefixed(rest, reader);
		let received = 0;
		const counted = tar.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					received += chunk.length;
					controller.enqueue(chunk);
				},
			}),
		);
		if (item.kind === "file") {
			const path = item.path!;
			await mkdir(dirname(path), { recursive: true });
			const staging = await mkdtemp(join(dirname(path), `.${basename(path)}.dm-sync-`));
			try {
				await extractFiles(counted, staging);
				const names = await readdir(staging);
				if (names.length !== 1 || !(await lstat(join(staging, names[0]!))).isFile()) throw new Error(`The data for ${path} is not one file.`);
				const existing = await lstat(path).catch(() => null);
				if (existing && !existing.isFile()) throw new Error(`${path} is no longer a file.`);
				await rename(join(staging, names[0]!), path);
			} finally {
				await rm(staging, { recursive: true, force: true });
			}
		} else {
			const root = await itemRoot(runtime, item);
			if (header.phase === 1) {
				const existing = await lstat(root).catch(() => null);
				if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) throw new Error(`${root} is not a folder.`);
				const names = existing ? await readdir(root) : [];
				if (names.length > 0) {
					if (!item.replace) throw new Error(`${root} is no longer empty.`);
					for (const name of names) await rm(join(root, name), { recursive: true, force: true });
				}
				await extractFiles(counted, root);
			} else {
				const existing = await lstat(root).catch(() => null);
				if (!existing || existing.isSymbolicLink() || !existing.isDirectory()) throw new Error(`${root} is not a folder.`);
				for (const rel of [...header.deletions].sort((a, b) => b.split("/").length - a.split("/").length)) await removeInside(root, rel);
				// Unpacked apart inside the folder, on the same filesystem, then moved into place without following links.
				const staging = await mkdtemp(join(root, ".rabbithop-sync-"));
				try {
					await extractFiles(counted, staging);
					const info = await lstat(staging);
					await chmod(staging, 0o700);
					await mergeInto(staging, root);
					await rm(staging, { recursive: true, force: true });
					await copyMetadata(info, root);
				} finally {
					await rm(staging, { recursive: true, force: true });
				}
			}
		}
		item.copied = true;
		return { item: item.id, bytes: received };
	} catch (err) {
		const error =
			err instanceof BackupIntegrityError
				? new Error(authentic ? "The data ended early or was changed on the way." : "The data was changed on the way or sealed with another key.")
				: (err as Error);
		if (authentic) receiver.failed = error.message;
		throw error;
	} finally {
		receiver.busy = false;
	}
}
