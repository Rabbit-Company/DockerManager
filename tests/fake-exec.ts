import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";

interface Conn {
	buffer: Uint8Array;
	/** Set once a start request took the connection over. */
	exec: string | null;
}

/**
 * Just enough of the engine's exec API on a raw unix socket, because a started
 * exec takes over the HTTP connection, which Bun.serve cannot do. The "shell"
 * echoes what it gets and exits on "exit\r".
 */
export class FakeExecEngine {
	readonly dir = mkdtempSync(join(tmpdir(), "dm-exec-"));
	readonly socket = join(this.dir, "engine.sock");
	readonly sizes: { cols: number; rows: number }[] = [];
	readonly commands: string[][] = [];
	/** Containers that answer a start with this error instead of a shell. */
	failing = new Map<string, string>();
	private readonly server: ReturnType<typeof Bun.listen<Conn>>;
	private next = 1;
	private readonly owners = new Map<string, string>();

	constructor() {
		this.server = Bun.listen<Conn>({
			unix: this.socket,
			socket: {
				open: (s) => {
					s.data = { buffer: new Uint8Array(0), exec: null };
				},
				data: (s, chunk) => this.receive(s, chunk),
			},
		});
	}

	private reply(s: Socket<Conn>, status: number, body: unknown): void {
		const text = body === null ? "" : JSON.stringify(body);
		s.write(`HTTP/1.1 ${status} X\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
	}

	private receive(s: Socket<Conn>, chunk: Uint8Array): void {
		if (s.data.exec) {
			const text = new TextDecoder().decode(chunk);
			if (text.includes("exit\r")) {
				s.end();
				return;
			}
			s.write(`echo:${text}`);
			return;
		}
		const merged = new Uint8Array(s.data.buffer.length + chunk.length);
		merged.set(s.data.buffer);
		merged.set(chunk, s.data.buffer.length);
		s.data.buffer = merged;
		for (;;) {
			const raw = new TextDecoder().decode(s.data.buffer);
			const end = raw.indexOf("\r\n\r\n");
			if (end < 0) return;
			const head = raw.slice(0, end);
			const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0);
			if (raw.length < end + 4 + length) return;
			const body = raw.slice(end + 4, end + 4 + length);
			s.data.buffer = s.data.buffer.slice(Buffer.byteLength(raw.slice(0, end + 4 + length)));
			const [method, target] = head.split(" ") as [string, string];
			const url = new URL(target.replace(/^\/v[\d.]+/, ""), "http://x");
			let m: RegExpExecArray | null;
			if (method === "POST" && (m = /^\/containers\/([^/]+)\/exec$/.exec(url.pathname))) {
				const id = `exec${this.next++}`;
				this.owners.set(id, decodeURIComponent(m[1]!));
				this.commands.push((JSON.parse(body) as { Cmd: string[] }).Cmd);
				this.reply(s, 201, { Id: id });
			} else if (method === "POST" && (m = /^\/exec\/([^/]+)\/start$/.exec(url.pathname))) {
				const error = this.failing.get(this.owners.get(m[1]!) ?? "");
				if (error) {
					this.reply(s, 409, { message: error });
					continue;
				}
				s.write("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n$ ");
				s.data.exec = m[1]!;
				return;
			} else if (method === "POST" && /^\/exec\/[^/]+\/resize$/.test(url.pathname)) {
				this.sizes.push({ cols: Number(url.searchParams.get("w")), rows: Number(url.searchParams.get("h")) });
				this.reply(s, 200, null);
			} else if (method === "GET" && /^\/exec\/[^/]+\/json$/.test(url.pathname)) {
				this.reply(s, 200, { ExitCode: 0 });
			} else {
				this.reply(s, 404, { message: "page not found" });
			}
		}
	}

	stop(): void {
		this.server.stop(true);
		rmSync(this.dir, { recursive: true, force: true });
	}
}
