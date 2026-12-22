import { connect, type Socket } from "node:net";

/** Where a UPS is served: a NUT server (upsd) on the network, such as a UniFi UPS, or one on a host. */
export interface NutSource {
	address: string;
	port: number;
	/** The UPS name on that server, as `upsc -l` lists it. */
	ups: string;
	username: string | null;
	password: string | null;
}

export const NUT_PORT = 3493;

/** Problems with a source as typed, or null. Names and credentials go on a protocol line, so no spaces or quotes. */
export function nutSourceProblem(s: NutSource): string | null {
	if (!/^[A-Za-z0-9.:-]{1,253}$/.test(s.address)) return "Enter the NUT server as an IP address or host name.";
	if (!Number.isSafeInteger(s.port) || s.port < 1 || s.port > 65535) return "The port must be 1 to 65535.";
	if (!/^[\w.-]{1,64}$/.test(s.ups)) return "The UPS name may use letters, digits, dot, dash and underscore.";
	if ((s.username === null) !== (s.password === null)) return "Give both a username and a password, or neither.";
	for (const v of [s.username, s.password]) if (v !== null && !/^[^\s"\\]{1,128}$/.test(v)) return "Username and password may not contain spaces or quotes.";
	return null;
}

/** Reads one NUT reply value: "quoted", with \" and \\ escapes. */
function unquote(text: string): string {
	const m = /^"((?:[^"\\]|\\.)*)"/.exec(text);
	return m ? m[1]!.replace(/\\(.)/g, "$1") : text;
}

/** Talks the NUT network protocol (RFC 9271): line requests, line answers. One connection per use. */
class NutConnection {
	private buffer = "";
	private waiting: ((line: string) => void) | null = null;
	private failed: Error | null = null;
	private failWaiting: ((err: Error) => void) | null = null;

	private constructor(private readonly socket: Socket) {
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			this.buffer += chunk;
			if (this.buffer.length > 1_000_000) this.fail(new Error("The NUT server sent too much."));
			this.flush();
		});
		socket.on("error", (err) => this.fail(err));
		socket.on("close", () => this.fail(new Error("The NUT server closed the connection.")));
	}

	static open(address: string, port: number, timeoutMs: number): Promise<NutConnection> {
		return new Promise((resolve, reject) => {
			const socket = connect({ host: address, port });
			const timer = setTimeout(() => {
				socket.destroy();
				reject(new Error(`No answer from ${address}:${port}.`));
			}, timeoutMs);
			socket.once("connect", () => {
				clearTimeout(timer);
				resolve(new NutConnection(socket));
			});
			socket.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`Cannot reach ${address}:${port}: ${err.message}`));
			});
		});
	}

	private fail(err: Error): void {
		this.failed ??= err;
		this.failWaiting?.(this.failed);
		this.waiting = null;
		this.failWaiting = null;
	}

	private flush(): void {
		const at = this.buffer.indexOf("\n");
		if (at < 0 || !this.waiting) return;
		const line = this.buffer.slice(0, at).replace(/\r$/, "");
		this.buffer = this.buffer.slice(at + 1);
		const done = this.waiting;
		this.waiting = null;
		this.failWaiting = null;
		done(line);
	}

	line(timeoutMs: number): Promise<string> {
		if (this.failed && !this.buffer.includes("\n")) return Promise.reject(this.failed);
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiting = null;
				reject(new Error("The NUT server stopped answering."));
			}, timeoutMs);
			this.waiting = (line) => {
				clearTimeout(timer);
				resolve(line);
			};
			this.failWaiting = (err) => {
				clearTimeout(timer);
				reject(err);
			};
			this.flush();
		});
	}

	send(text: string): void {
		this.socket.write(`${text}\n`);
	}

	/** Sends a command that answers OK, or throws the server's ERR. */
	async ok(text: string, timeoutMs: number): Promise<void> {
		this.send(text);
		const answer = await this.line(timeoutMs);
		if (!answer.startsWith("OK")) throw new Error(nutError(answer));
	}

	/** Sends a LIST command and returns the lines between BEGIN and END. */
	async list(what: string, timeoutMs: number): Promise<string[]> {
		this.send(`LIST ${what}`);
		const first = await this.line(timeoutMs);
		if (first !== `BEGIN LIST ${what}`) throw new Error(nutError(first));
		const out: string[] = [];
		for (;;) {
			const line = await this.line(timeoutMs);
			if (line === `END LIST ${what}`) return out;
			if (out.length > 5000) throw new Error("The NUT server sent too long a list.");
			out.push(line);
		}
	}

	close(): void {
		try {
			this.socket.write("LOGOUT\n");
		} catch {}
		this.socket.destroy();
	}
}

const ERRORS: Record<string, string> = {
	"ACCESS-DENIED": "the NUT server refused access: check the username and password",
	"UNKNOWN-UPS": "the NUT server has no UPS by that name",
	"DATA-STALE": "the NUT server has no fresh data from the UPS",
	"DRIVER-NOT-CONNECTED": "the NUT server lost its UPS driver",
	"INVALID-USERNAME": "the username is not valid",
	"INVALID-PASSWORD": "the password is not valid",
};

function nutError(answer: string): string {
	const code = /^ERR (\S+)/.exec(answer)?.[1];
	return code ? `NUT: ${ERRORS[code] ?? code}.` : `NUT answered: ${answer.slice(0, 100)}`;
}

async function withNut<T>(
	source: Pick<NutSource, "address" | "port" | "username" | "password">,
	timeoutMs: number,
	use: (c: NutConnection) => Promise<T>,
): Promise<T> {
	const c = await NutConnection.open(source.address, source.port, timeoutMs);
	try {
		if (source.username !== null && source.password !== null) {
			await c.ok(`USERNAME ${source.username}`, timeoutMs);
			await c.ok(`PASSWORD ${source.password}`, timeoutMs);
		}
		return await use(c);
	} finally {
		c.close();
	}
}

/** All variables of a UPS, such as ups.status and battery.charge. */
export function readNut(source: NutSource, timeoutMs = 5000): Promise<Map<string, string>> {
	return withNut(source, timeoutMs, async (c) => {
		const vars = new Map<string, string>();
		const prefix = `VAR ${source.ups} `;
		for (const line of await c.list(`VAR ${source.ups}`, timeoutMs)) {
			if (!line.startsWith(prefix)) continue;
			const rest = line.slice(prefix.length);
			const space = rest.indexOf(" ");
			if (space > 0) vars.set(rest.slice(0, space), unquote(rest.slice(space + 1)));
		}
		return vars;
	});
}

/** The UPS names a NUT server serves, for when the name was left empty. */
export function listNut(source: Omit<NutSource, "ups">, timeoutMs = 5000): Promise<string[]> {
	return withNut(source, timeoutMs, async (c) =>
		(await c.list("UPS", timeoutMs)).map((line) => /^UPS (\S+)/.exec(line)?.[1]).filter((n): n is string => n !== undefined && /^[\w.-]{1,64}$/.test(n)),
	);
}
