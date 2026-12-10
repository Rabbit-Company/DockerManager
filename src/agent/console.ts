import type { RuntimeClient } from "./docker.ts";

/** Starts the best shell the image has. Images without /bin/sh report that in the console and end. */
export const CONSOLE_COMMAND = ["/bin/sh", "-c", "if [ -x /bin/bash ]; then exec /bin/bash; elif [ -x /bin/ash ]; then exec /bin/ash; else exec /bin/sh; fi"];

export interface ConsoleHandle {
	write(data: string): void;
	resize(cols: number, rows: number): Promise<void>;
	close(): void;
}

type Engine = Pick<RuntimeClient, "socket" | "apiPath" | "postJson" | "json">;

/** Reads the HTTP status line and headers of a hijacked connection. Returns null until the blank line arrived. */
export function parseUpgrade(buffer: Uint8Array): { status: number; rest: Uint8Array } | null {
	for (let i = 0; i + 3 < buffer.length; i++) {
		if (buffer[i] === 13 && buffer[i + 1] === 10 && buffer[i + 2] === 13 && buffer[i + 3] === 10) {
			const head = new TextDecoder().decode(buffer.subarray(0, i));
			const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
			return { status, rest: buffer.slice(i + 4) };
		}
	}
	return null;
}

/**
 * An interactive shell in a container through the engine's exec API. The start
 * request takes over the connection, after which it carries raw terminal bytes
 * both ways, as Docker and Podman do with a TTY.
 */
export async function openExecConsole(
	engine: Engine,
	container: string,
	size: { cols: number; rows: number },
	onData: (text: string) => void,
	onEnd: (error: string | null) => void,
): Promise<ConsoleHandle> {
	const exec = await engine.postJson<{ Id: string }>(`/containers/${encodeURIComponent(container)}/exec`, {
		AttachStdin: true,
		AttachStdout: true,
		AttachStderr: true,
		Tty: true,
		Cmd: CONSOLE_COMMAND,
		Env: ["TERM=xterm-256color"],
	});
	const execId = encodeURIComponent(exec.Id);
	const body = JSON.stringify({ Detach: false, Tty: true });
	const request =
		`POST ${engine.apiPath(`/exec/${execId}/start`)} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n` +
		`Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;

	const decoder = new TextDecoder();
	let head: Uint8Array = new Uint8Array(0);
	let upgraded = false;
	let ended = false;
	let pending: Uint8Array[] = [];
	let settle: { resolve(): void; reject(err: Error): void } | null = null;
	const ready = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));

	const finish = async (error: string | null) => {
		if (ended) return;
		ended = true;
		if (!upgraded) {
			settle?.reject(new Error(error ?? "The container closed the console before it started."));
			return;
		}
		if (error === null) {
			try {
				const info = await engine.json<{ ExitCode?: number | null }>(`/exec/${execId}/json`);
				if (typeof info.ExitCode === "number") onData(`\r\n[The shell exited with code ${info.ExitCode}.]\r\n`);
			} catch {}
		}
		onEnd(error);
	};

	const socket = await Bun.connect({
		unix: engine.socket,
		socket: {
			data(_socket, chunk: Uint8Array) {
				if (upgraded) {
					onData(decoder.decode(chunk, { stream: true }));
					return;
				}
				const merged = new Uint8Array(head.length + chunk.length);
				merged.set(head);
				merged.set(chunk, head.length);
				head = merged;
				const parsed = parseUpgrade(head);
				if (!parsed) {
					if (head.length > 16_384) void finish("The engine sent an answer that could not be read.");
					return;
				}
				if (parsed.status !== 101 && parsed.status !== 200) {
					const text = new TextDecoder().decode(parsed.rest);
					let message = `Starting the shell failed with ${parsed.status}.`;
					try {
						message = (JSON.parse(text) as { message?: string }).message ?? message;
					} catch {}
					void finish(message);
					_socket.end();
					return;
				}
				upgraded = true;
				settle?.resolve();
				if (parsed.rest.length > 0) onData(decoder.decode(parsed.rest, { stream: true }));
			},
			drain(s) {
				const queued = pending;
				pending = [];
				for (const part of queued) send(s, part);
			},
			close() {
				void finish(null);
			},
			error(_socket, err) {
				void finish(err.message);
			},
		},
	});

	function send(s: typeof socket, bytes: Uint8Array): void {
		if (pending.length > 0) {
			pending.push(bytes);
			return;
		}
		const written = s.write(bytes);
		if (written < bytes.length) pending.push(bytes.subarray(Math.max(0, written)));
	}

	socket.write(request);
	await ready;
	const handle: ConsoleHandle = {
		write(data) {
			if (!ended) send(socket, new TextEncoder().encode(data));
		},
		async resize(cols, rows) {
			if (ended) return;
			try {
				await engine.postJson(`/exec/${execId}/resize`, {}, { h: rows, w: cols });
			} catch {}
		},
		close() {
			socket.end();
		},
	};
	await handle.resize(size.cols, size.rows);
	return handle;
}
