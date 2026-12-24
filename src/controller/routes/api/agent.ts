import type { Web } from "@rabbit-company/web";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseBrowserMessage } from "../../../shared/protocol.ts";
import { isContainerRef } from "../../../shared/validate.ts";
import { clientIp, NO_STORE, sessionFromRequest } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit } from "../../db/audit.ts";
import { enrollHost, getHost, verifyAgent } from "../../db/hosts.ts";
import type { Hub, Socket } from "../../hub.ts";
import type { Relay } from "../../relay.ts";
import { logger } from "../../lib/logger.ts";
import { can, canSeeHost, mayWatch, sessionAccess, type Access } from "../../permissions.ts";
import type { AppContext, AppState } from "../../types.ts";

export interface SocketData extends Record<string, unknown> {
	url: string;
	query: URLSearchParams;
	clientIp?: string;
}

interface BunSocket extends Socket {
	data: SocketData & {
		kind?: "agent" | "browser";
		hostId?: number;
		topics?: Set<string>;
		sessionCsrf?: string;
		sessionTimer?: ReturnType<typeof setInterval>;
		access?: Access;
		watchSeq?: number;
	};
	subscribe(topic: string): void;
	unsubscribe(topic: string): void;
}

export const AGENT_SOCKET = "/api/agent/ws";
export const BROWSER_SOCKET = "/ws";

const browserSessions = new Map<string, Set<BunSocket>>();

export function closeBrowserSession(csrf: string): void {
	const sockets = browserSessions.get(csrf);
	browserSessions.delete(csrf);
	for (const socket of sockets ?? []) socket.close(4003, "session ended");
}

/**
 * Drops the live connections of sessions whose account changed. The pages connect again on their own and follow only
 * what the new access allows; open logs and consoles end.
 */
export function reconnectBrowserSessions(csrfs: string[]): void {
	for (const csrf of csrfs) {
		const sockets = browserSessions.get(csrf);
		browserSessions.delete(csrf);
		for (const socket of sockets ?? []) socket.close(4001, "access changed");
	}
}

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status, headers: { "Cache-Control": NO_STORE } });
}

/** Reads "Bearer <host id>.<secret>" and checks it belongs to the host named in the address. */
export async function agentFromRequest(req: Request): Promise<number | null> {
	const header = req.headers.get("Authorization") ?? "";
	const match = /^Bearer (\d{1,15})\.([A-Za-z0-9_-]{20,128})$/.exec(header);
	if (!match) return null;
	const hostId = Number(match[1]);
	if (new URL(req.url).searchParams.get("host") !== match[1]) return null;
	return (await verifyAgent(hostId, match[2]!)) ? hostId : null;
}

function sameSite(req: Request): boolean {
	const origin = req.headers.get("Origin");
	if (origin === null) return false;
	try {
		return new URL(origin).host === new URL(req.url).host || origin === config.server.domain;
	} catch {
		return false;
	}
}

/** The command that updates an installed agent to the version this controller serves. The script finds the architecture itself. */
export function agentUpdateCommand(domain = config.server.domain): string {
	return `curl -fsSL ${domain}/install.sh | sudo sh -s -- --update`;
}

export function installScript(domain = config.server.domain): string {
	return `#!/bin/sh
# Installs the agent as a systemd service and connects it to ${domain}
#   sh -s -- --token <join token>   install and enroll
#   sh -s -- --update               replace the binary of an installed agent and restart it, keeping its enrollment
set -eu
URL="${domain}"
TOKEN=""
UPDATE=no
ROOT="\${DM_ROOT:-}"
while [ $# -gt 0 ]; do
	case "$1" in
		--token) TOKEN="$2"; shift 2 ;;
		--url) URL="$2"; shift 2 ;;
		--update) UPDATE=yes; shift ;;
		*) echo "Unknown option $1" >&2; exit 2 ;;
	esac
done
[ "$UPDATE" = yes ] || [ -n "$TOKEN" ] || { echo "Missing --token" >&2; exit 2; }
[ -n "$ROOT" ] || [ "$(id -u)" -eq 0 ] || { echo "Run this as root" >&2; exit 1; }
command -v systemctl >/dev/null || { echo "systemd is required" >&2; exit 1; }
case "$(uname -m)" in
	x86_64|amd64) ARCH=x64 ;;
	aarch64|arm64) ARCH=arm64 ;;
	*) echo "Unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
case "$URL" in https://*) ;; *) echo "Warning: $URL is not HTTPS. Use it only on a trusted network." >&2 ;; esac
BIN="$ROOT/usr/local/bin/rabbithop-agent"
UNIT="$ROOT/etc/systemd/system/rabbithop-agent.service"
write_unit() {
	mkdir -p "$(dirname "$UNIT")"
	cat > "$UNIT" <<'UNIT'
[Unit]
Description=RabbitHop agent
After=network-online.target docker.service podman.socket
Wants=network-online.target

[Service]
ExecStart=/usr/local/bin/rabbithop-agent run
Restart=always
RestartSec=5
Environment=AGENT_STATE=/etc/rabbithop/agent.json

[Install]
WantedBy=multi-user.target
UNIT
}
# Before RabbitHop the project was called DockerManager. Move such an agent to the new names, keeping its enrollment.
OLD_UNIT="$ROOT/etc/systemd/system/dockermanager-agent.service"
if [ -f "$OLD_UNIT" ]; then
	echo "Moving the DockerManager agent to RabbitHop"
	systemctl disable --now dockermanager-agent >/dev/null 2>&1 || true
	[ -f "$ROOT/usr/local/bin/dockermanager-agent" ] && [ ! -f "$BIN" ] && cp -p "$ROOT/usr/local/bin/dockermanager-agent" "$BIN"
	rm -f "$OLD_UNIT" "$ROOT/usr/local/bin/dockermanager-agent"
	write_unit
	systemctl daemon-reload
	systemctl enable rabbithop-agent >/dev/null
fi
# The agent's files move one by one: a controller on the same host has its own settings in these folders and may have made the new one first.
# This also runs without the old unit, to repair a host where an earlier run left the files behind.
OLD_CONF="$ROOT/etc/dockermanager"
NEW_CONF="$ROOT/etc/rabbithop"
if [ -f "$OLD_CONF/agent.json" ] && [ ! -f "$NEW_CONF/agent.json" ]; then
	echo "Moving the agent's enrollment to /etc/rabbithop"
	if [ ! -d "$NEW_CONF" ]; then mkdir -p "$NEW_CONF"; chmod 700 "$NEW_CONF"; fi
	for file in "$OLD_CONF"/*.json; do
		if [ -f "$file" ] && [ ! -e "$NEW_CONF/$(basename "$file")" ]; then mv "$file" "$NEW_CONF/"; fi
	done
	rmdir "$OLD_CONF" 2>/dev/null || true
fi
if [ "$UPDATE" = yes ]; then
	[ -f "$UNIT" ] && [ -f "$BIN" ] || { echo "The agent is not installed here. Use the join command from the controller instead." >&2; exit 1; }
	BEFORE="$("$BIN" version 2>/dev/null || echo unknown)"
fi
mkdir -p "$(dirname "$BIN")"
curl -fsSL "$URL/downloads/agent-linux-$ARCH" -o "$BIN.tmp"
chmod 755 "$BIN.tmp"
# A running program cannot be overwritten, but it can be replaced.
mv "$BIN.tmp" "$BIN"
if [ "$UPDATE" = yes ]; then
	systemctl restart rabbithop-agent
	echo "The agent is updated from $BEFORE to $("$BIN" version 2>/dev/null || echo unknown) and running again."
	exit 0
fi
"$BIN" enroll --url "$URL" --token "$TOKEN"
write_unit
systemctl daemon-reload
systemctl enable rabbithop-agent >/dev/null
systemctl restart rabbithop-agent
echo "The agent is running. Check it with: systemctl status rabbithop-agent"
`;
}

export function agentRoutes(app: Web<AppState>, hub: Hub, relay?: Relay): void {
	/** Upgrades are only allowed on the two socket paths, each with its own check. */
	app.use(async (ctx: AppContext, next) => {
		if (ctx.req.headers.get("upgrade")?.toLowerCase() !== "websocket") return next();
		const path = new URL(ctx.req.url).pathname;
		if (path === AGENT_SOCKET) {
			const hostId = await agentFromRequest(ctx.req);
			if (hostId === null) return json({ error: "unauthorized", message: "Unknown agent. Enroll it again." }, 401);
			return next();
		}
		if (path === BROWSER_SOCKET) {
			if (!sameSite(ctx.req)) return json({ error: "forbidden", message: "Cross site sockets are not allowed." }, 403);
			const auth = await sessionFromRequest(ctx.req);
			if (!auth || auth.session.mfaPending) return json({ error: "unauthorized", message: "Sign in first." }, 401);
			return next();
		}
		return json({ error: "not_found", message: "No socket here." }, 404);
	});

	app.post("/api/agent/enroll", async (ctx) => {
		let body: { token?: unknown; hostname?: unknown };
		try {
			body = (await ctx.req.json()) as typeof body;
		} catch {
			return json({ error: "bad_request", message: "Send JSON with token and hostname." }, 400);
		}
		const token = typeof body.token === "string" ? body.token.trim() : "";
		const hostname = typeof body.hostname === "string" ? body.hostname.replace(/[^\w.-]/g, "").slice(0, 253) : "";
		const result = token.length > 0 && token.length < 200 ? await enrollHost(token, hostname) : null;
		if (!result) {
			await audit({ userId: null, action: "agent.enroll", target: hostname, ok: false, ip: clientIp(ctx) });
			return json({ error: "invalid_token", message: "This join token is unknown, used or expired. Create a new one in the controller." }, 401);
		}
		hub.disconnect(result.hostId, 4002, "enrolled again");
		await audit({ userId: null, hostId: result.hostId, action: "agent.enroll", target: hostname, ip: clientIp(ctx) });
		return json(result);
	});

	/** One part of a direct transfer between two agents that cannot reach each other. */
	const relayPart = async (ctx: AppContext): Promise<{ hostId: number; session: string; seq: number; part: number } | Response> => {
		const hostId = await agentFromRequest(ctx.req);
		if (hostId === null) return json({ error: "unauthorized", message: "This agent is not enrolled." }, 401);
		const { session = "", seq = "", part = "" } = ctx.params;
		if (!relay || !/^[A-Za-z0-9_-]{16,64}$/.test(session) || !/^[1-9]\d{0,8}$/.test(seq) || !/^(0|[1-9]\d{0,8})$/.test(part))
			return json({ error: "not_found", message: "Unknown transfer." }, 404);
		return { hostId, session, seq: Number(seq), part: Number(part) };
	};
	app.post("/api/agent/relay/:session/:seq/:part", async (ctx) => {
		const at = await relayPart(ctx);
		if (at instanceof Response) return at;
		return relay!.post(at.hostId, at.session, at.seq, at.part, new URL(ctx.req.url).searchParams.get("last") === "1", ctx.req.body);
	});
	app.get("/api/agent/relay/:session/:seq/:part", async (ctx) => {
		const at = await relayPart(ctx);
		if (at instanceof Response) return at;
		return relay!.get(at.hostId, at.session, at.seq, at.part);
	});

	app.get(AGENT_SOCKET, () => json({ error: "upgrade_required", message: "Connect with a WebSocket." }, 426));
	app.get(BROWSER_SOCKET, () => json({ error: "upgrade_required", message: "Connect with a WebSocket." }, 426));

	app.get("/install.sh", () => new Response(installScript(), { headers: { "Content-Type": "text/x-shellscript; charset=utf-8", "Cache-Control": NO_STORE } }));

	app.get("/downloads/:file", (ctx) => {
		const file = ctx.params.file ?? "";
		if (file !== "agent-linux-x64" && file !== "agent-linux-arm64") return json({ error: "not_found", message: "Unknown download." }, 404);
		const path = join(config.agents.downloads, file);
		if (!existsSync(path)) return json({ error: "not_found", message: `${file} is not built on this controller. Run bun run build.` }, 404);
		return new Response(Bun.file(path), {
			headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${file}"`, "Cache-Control": NO_STORE },
		});
	});

	app.websocket<SocketData>({
		idleTimeout: 120,
		maxPayloadLength: 16 * 1024 * 1024,
		open(ws) {
			const socket = ws as unknown as BunSocket;
			if (socket.data.url === AGENT_SOCKET) {
				const hostId = Number(socket.data.query.get("host"));
				socket.data.kind = "agent";
				socket.data.hostId = hostId;
				void getHost(hostId).then((host) => logger.info(`Agent connected: ${host?.name ?? hostId} from ${socket.data.clientIp ?? "unknown"}`));
				hub.attach(hostId, socket);
				return;
			}
			socket.data.kind = "browser";
			socket.data.topics = new Set();
		},
		async message(ws, message) {
			const socket = ws as unknown as BunSocket;
			if (socket.data.kind === "agent") {
				hub.receive(socket.data.hostId!, socket, message as string | Buffer);
				return;
			}
			const msg = parseBrowserMessage(message as string | Buffer);
			if (msg === null) return;
			if (msg.type === "auth") {
				if (socket.data.sessionCsrf) return;
				socket.data.sessionCsrf = msg.csrf;
				let sockets = browserSessions.get(msg.csrf);
				if (!sockets) browserSessions.set(msg.csrf, (sockets = new Set()));
				sockets.add(socket);
				const access = await sessionAccess(msg.csrf);
				if (!browserSessions.get(msg.csrf)?.has(socket)) return;
				if (!access) return socket.close(4003, "session ended");
				socket.data.access = access;
				socket.data.sessionTimer = setInterval(() => {
					void sessionAccess(msg.csrf).then(
						(active) => {
							if (!active) socket.close(4003, "session ended");
							else if (
								active.role !== access.role ||
								active.allHosts !== access.allHosts ||
								[...active.hosts].sort().join() !== [...access.hosts].sort().join()
							)
								socket.close(4001, "access changed");
						},
						() => socket.close(1011, "session check failed"),
					);
				}, 15_000);
				socket.send(JSON.stringify({ type: "auth.ok" }));
				return;
			}
			const access = socket.data.access;
			if (!socket.data.sessionCsrf || !access) return;
			if (msg.type === "watch") {
				const seq = (socket.data.watchSeq = (socket.data.watchSeq ?? 0) + 1);
				const allowed = await Promise.all(msg.topics.map(async (t) => ((await mayWatch(access, t)) ? t : null)));
				if (socket.data.watchSeq !== seq) return;
				const wanted = new Set(allowed.filter((t): t is string => t !== null));
				for (const topic of socket.data.topics!) if (!wanted.has(topic)) socket.unsubscribe(topic);
				for (const topic of wanted) socket.subscribe(topic);
				socket.data.topics = wanted;
			} else if (msg.type === "logs.open") {
				if (!isContainerRef(msg.container) || !canSeeHost(access, msg.host)) return;
				hub.openLogs(msg.host, msg.container, Math.max(0, Math.min(5000, Math.floor(msg.tail))), socket).then(
					(stream) => socket.send(JSON.stringify({ type: "logs.opened", stream })),
					(err: Error) => socket.send(JSON.stringify({ type: "logs.end", stream: null, error: err.message })),
				);
			} else if (msg.type === "logs.window") {
				if (!isContainerRef(msg.container) || !canSeeHost(access, msg.host)) return;
				hub.openLogWindow(msg.host, msg.container, { since: msg.since, until: msg.until, limit: msg.limit }, socket).then(
					(stream) => socket.send(JSON.stringify({ type: "logs.opened", stream })),
					(err: Error) =>
						socket.send(
							JSON.stringify({
								type: "logs.end",
								stream: null,
								error: /Unknown method/.test(err.message) ? "Update the agent on this host to read logs from a time window." : err.message,
							}),
						),
				);
			} else if (msg.type === "logs.close") {
				hub.closeLogs(msg.stream, socket);
			} else if (msg.type === "console.open") {
				if (!isContainerRef(msg.container)) return;
				const current = await sessionAccess(socket.data.sessionCsrf);
				if (!current) return socket.close(4003, "session ended");
				if (!can(current, "operate") || !canSeeHost(current, msg.host)) {
					socket.send(JSON.stringify({ type: "console.end", stream: null, error: "Your account cannot open a shell here." }));
					return;
				}
				const name = hub.snapshot(msg.host)?.containers.find((c) => c.id === msg.container || c.name === msg.container)?.name ?? msg.container.slice(0, 12);
				const entry = { userId: current.userId, hostId: msg.host, target: name, ip: socket.data.clientIp ?? null };
				const started = Date.now();
				hub
					.openConsole(msg.host, msg.container, { cols: msg.cols, rows: msg.rows }, socket, (error) => {
						const minutes = Math.max(1, Math.round((Date.now() - started) / 60_000));
						void audit({ ...entry, action: "container.console.close", detail: error ?? `Open for ${minutes} min.` }).catch(() => {});
					})
					.then(
						(stream) => {
							void audit({ ...entry, action: "container.console" }).catch(() => {});
							socket.send(JSON.stringify({ type: "console.opened", stream }));
						},
						(err: Error) => {
							void audit({ ...entry, action: "container.console", ok: false, detail: err.message }).catch(() => {});
							socket.send(JSON.stringify({ type: "console.end", stream: null, error: err.message }));
						},
					);
			} else if (msg.type === "console.input") {
				hub.consoleInput(msg.stream, socket, msg.data);
			} else if (msg.type === "console.resize") {
				hub.consoleResize(msg.stream, socket, { cols: msg.cols, rows: msg.rows });
			} else if (msg.type === "console.close") {
				hub.closeConsole(msg.stream, socket);
			}
		},
		close(ws) {
			const socket = ws as unknown as BunSocket;
			if (socket.data.kind === "agent") {
				hub.detach(socket.data.hostId!, socket);
				logger.info(`Agent disconnected: host ${socket.data.hostId}`);
			} else {
				if (socket.data.sessionTimer) clearInterval(socket.data.sessionTimer);
				if (socket.data.sessionCsrf) {
					const sockets = browserSessions.get(socket.data.sessionCsrf);
					sockets?.delete(socket);
					if (sockets?.size === 0) browserSessions.delete(socket.data.sessionCsrf);
				}
				hub.browserClosed(socket);
			}
		},
	});
}
