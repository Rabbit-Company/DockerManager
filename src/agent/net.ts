import { timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect } from "node:net";
import type { NetCheck, ProbeResult } from "../shared/protocol.ts";
import { localAddresses } from "./sync.ts";

const TIMEOUT_MS = 5000;
const TOKEN_HEADER = "x-rabbithop-net";
/** A listener that is not closed goes away by itself after this long. */
const LISTEN_MS = 120_000;
const MAX_LISTENERS = 4;
/** How long the speed sample runs, and the most it sends. */
const SAMPLE_MS = 5000;
/** A connection speeds up over its first round trips, so the start of the sample is left out of the speed. */
const WARM_UP_MS = 1000;
/** Only a stop for a runaway sample: at 25 Gbit/s, 5 seconds stay under it. */
const SAMPLE_MAX = 16 * 1024 * 1024 * 1024;
const CHUNK = new Uint8Array(256 * 1024);

const elapsed = (start: number) => Math.round((performance.now() - start) * 10) / 10;

function reason(err: unknown): string {
	const e = err as { name?: string; code?: string; message?: string; cause?: { code?: string } };
	if (e?.name === "TimeoutError" || e?.name === "AbortError") return "No answer within 5 seconds";
	const code = e?.code ?? e?.cause?.code;
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "The name does not resolve";
	if (code === "ECONNREFUSED") return "Connection refused";
	if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "No route to the host";
	if (code === "ECONNRESET") return "The connection was reset";
	return (e?.message ?? String(err)).slice(0, 200);
}

function withTimeout<T>(work: Promise<T>, ms = TIMEOUT_MS): Promise<T> {
	let timer: ReturnType<typeof setTimeout>;
	return Promise.race([
		work,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })), ms);
		}),
	]).finally(() => clearTimeout(timer));
}

export async function dnsCheck(name: string, host: string): Promise<NetCheck> {
	const start = performance.now();
	try {
		const found = await withTimeout(lookup(host));
		return { name, target: host, ok: true, ms: elapsed(start), detail: `Resolves to ${found.address}` };
	} catch (err) {
		return { name, target: host, ok: false, ms: null, detail: reason(err) };
	}
}

export function tcpCheck(name: string, host: string, port: number): Promise<NetCheck> {
	const start = performance.now();
	const target = `${host}:${port}`;
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		const done = (check: NetCheck) => {
			socket.destroy();
			resolve(check);
		};
		socket.setTimeout(TIMEOUT_MS, () => done({ name, target, ok: false, ms: null, detail: reason({ name: "TimeoutError" }) }));
		socket.once("connect", () => done({ name, target, ok: true, ms: elapsed(start), detail: "Connected" }));
		socket.once("error", (err) => done({ name, target, ok: false, ms: null, detail: reason(err) }));
	});
}

/** Any answer counts: a registry that wants a sign in still shows the way there is open, with working TLS. */
export async function httpsCheck(name: string, url: string, read?: (res: Response) => Promise<string>): Promise<NetCheck> {
	const target = new URL(url).host;
	const start = performance.now();
	try {
		const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { "User-Agent": "RabbitHop-agent" } });
		const ms = elapsed(start);
		const detail = read ? await read(res) : `HTTP ${res.status}`;
		if (!read) await res.body?.cancel();
		return { name, target, ok: true, ms, detail };
	} catch (err) {
		return { name, target, ok: false, ms: null, detail: reason(err) };
	}
}

/** A route out by address, then names, then the registries and sites hosts pull from. */
export async function internetChecks(): Promise<NetCheck[]> {
	const route = await tcpCheck("Internet by address", "1.1.1.1", 443);
	const checks = await Promise.all([
		route.ok ? route : tcpCheck("Internet by address", "8.8.8.8", 443),
		dnsCheck("Name lookup", "github.com"),
		httpsCheck("Docker Hub", "https://registry-1.docker.io/v2/"),
		httpsCheck("GitHub registry", "https://ghcr.io/v2/"),
		httpsCheck("GitHub", "https://github.com/"),
	]);
	return checks;
}

/** The address this agent uses for the controller, by plain HTTP, as transfers through the controller do. */
export function controllerCheck(controller: string): Promise<NetCheck> {
	return httpsCheck("Controller by HTTP", new URL("/health", controller).toString(), async (res) => {
		const body = (await res.json().catch(() => null)) as { version?: string } | null;
		if (!res.ok) return `HTTP ${res.status}`;
		return body?.version ? `HTTP ${res.status} | controller ${body.version}` : `HTTP ${res.status}`;
	});
}

interface Listener {
	server: ReturnType<typeof Bun.serve>;
	token: Buffer;
	timer: ReturnType<typeof setTimeout>;
}

const listeners = new Map<string, Listener>();

function tokenOk(listener: Listener, given: string | null): boolean {
	const bytes = Buffer.from(given ?? "");
	return bytes.length === listener.token.length && timingSafeEqual(bytes, listener.token);
}

/** A short lived port another agent can reach to measure the path between them. Only requests with the token are answered. */
export function openListener(
	id: string,
	token: string,
	listen: { hostname: string; addresses: () => string[] } = { hostname: "0.0.0.0", addresses: localAddresses },
): { port: number; addresses: string[] } {
	if (!/^[a-zA-Z0-9_-]{8,64}$/.test(id)) throw new Error("Bad check id.");
	if (typeof token !== "string" || token.length < 32 || token.length > 128) throw new Error("Bad check token.");
	if (listeners.has(id)) throw new Error("This check is already open.");
	if (listeners.size >= MAX_LISTENERS) throw new Error("Too many network checks are open on this host.");
	const listener: Listener = {
		token: Buffer.from(token),
		timer: setTimeout(() => closeListener(id), LISTEN_MS),
		server: Bun.serve({
			hostname: listen.hostname,
			port: 0,
			maxRequestBodySize: SAMPLE_MAX + CHUNK.length,
			fetch: async (req) => {
				const url = new URL(req.url);
				if (url.pathname !== `/net/${id}` || !tokenOk(listener, req.headers.get(TOKEN_HEADER))) return new Response(null, { status: 404 });
				if (req.method === "GET") return new Response(null, { status: 204 });
				if (req.method !== "POST" || !req.body) return new Response(null, { status: 405 });
				// Counted where the data arrives, from its first byte, and the speed only after the warm up.
				const warm = Math.min(5000, Math.max(0, Number(url.searchParams.get("warm")) || 0));
				let first = 0;
				let received = 0;
				let mark: { at: number; bytes: number } | null = null;
				for await (const chunk of req.body) {
					const now = performance.now();
					if (received === 0) first = now;
					received += (chunk as Uint8Array).length;
					if (!mark && now - first >= warm) mark = { at: now, bytes: received };
				}
				const end = performance.now();
				const steady = mark && end - mark.at >= 100 ? { bytes: received - mark.bytes, ms: end - mark.at } : { bytes: received, ms: end - first };
				const mbps = steady.ms > 0 ? Math.round(((steady.bytes * 8) / (steady.ms / 1000) / 1e6) * 10) / 10 : null;
				return Response.json({ bytes: received, ms: end - first, mbps });
			},
		}),
	};
	listener.timer.unref?.();
	listeners.set(id, listener);
	return { port: listener.server.port!, addresses: listen.addresses() };
}

export function closeListener(id: string): void {
	const listener = listeners.get(id);
	if (!listener) return;
	listeners.delete(id);
	clearTimeout(listener.timer);
	void listener.server.stop(true);
}

async function roundTrip(url: string, token: string): Promise<number | null> {
	const start = performance.now();
	try {
		const res = await fetch(url, { headers: { [TOKEN_HEADER]: token }, signal: AbortSignal.timeout(2500) });
		await res.body?.cancel();
		return res.status === 204 ? elapsed(start) : null;
	} catch {
		return null;
	}
}

/**
 * Sends zeros for a few seconds and lets the other side count them, in the direction a transfer from here would go.
 * The other side leaves the first second out, while the connection speeds up.
 */
async function sample(url: string, token: string, ms = SAMPLE_MS): Promise<number | null> {
	const warm = Math.min(WARM_UP_MS, Math.round(ms / 5));
	const start = performance.now();
	let sent = 0;
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (performance.now() - start >= ms || sent >= SAMPLE_MAX) return controller.close();
			sent += CHUNK.length;
			controller.enqueue(CHUNK);
		},
	});
	const res = await fetch(`${url}?warm=${warm}`, {
		method: "POST",
		headers: { [TOKEN_HEADER]: token, "Content-Type": "application/octet-stream" },
		body,
		duplex: "half",
		signal: AbortSignal.timeout(ms + 10_000),
	} as RequestInit);
	if (!res.ok) return null;
	const reply = (await res.json()) as { mbps?: unknown };
	return typeof reply.mbps === "number" && Number.isFinite(reply.mbps) ? reply.mbps : null;
}

/** Tries each address the other agent gave, and measures the first that answers. */
export async function probe(id: string, urls: string[], token: string, sampleMs = SAMPLE_MS): Promise<ProbeResult> {
	if (!/^[a-zA-Z0-9_-]{8,64}$/.test(id)) throw new Error("Bad check id.");
	const candidates = urls.filter((url) => /^http:\/\/[0-9.]+:\d+$/.test(url)).slice(0, 16);
	if (candidates.length === 0) return { ok: false, url: null, ms: null, mbps: null, error: "The other agent has no address to try." };
	const first = await Promise.all(candidates.map((url) => roundTrip(`${url}/net/${id}`, token)));
	const index = first.findIndex((ms) => ms !== null);
	if (index < 0) return { ok: false, url: null, ms: null, mbps: null, error: `No answer from ${candidates.map((url) => new URL(url).host).join(", ")}` };
	const url = candidates[index]!;
	const target = `${url}/net/${id}`;
	const trips = [first[index]!];
	for (let i = 0; i < 3; i++) {
		const ms = await roundTrip(target, token);
		if (ms !== null) trips.push(ms);
	}
	let mbps: number | null = null;
	let error: string | null = null;
	try {
		mbps = await sample(target, token, sampleMs);
	} catch (err) {
		error = `Reached, but the speed test failed: ${reason(err)}`;
	}
	return { ok: true, url, ms: Math.min(...trips), mbps, error };
}
