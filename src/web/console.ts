import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";

type Incoming =
	| { type: "auth.ok" }
	| { type: "console.opened"; stream: string }
	| { type: "console.data"; stream: string; data: string }
	| { type: "console.end"; stream: string | null; error?: string | null };

/** xterm adds style elements, which the page's content security policy allows only with its nonce. */
function allowTerminalStyles(): void {
	const nonce = document.querySelector<HTMLMetaElement>('meta[name="style-nonce"]')?.content;
	if (!nonce) return;
	const create = document.createElement.bind(document);
	document.createElement = ((tag: string, options?: ElementCreationOptions) => {
		const element = create(tag, options);
		if (tag.toLowerCase() === "style") (element as HTMLStyleElement).nonce = nonce;
		return element;
	}) as typeof document.createElement;
}

function start(root: HTMLElement): void {
	const host = Number(root.dataset.host);
	const container = root.dataset.container ?? "";
	const screen = root.querySelector<HTMLElement>("[data-console-screen]")!;
	const status = root.querySelector<HTMLElement>("[data-console-status]");
	const reconnect = root.querySelector<HTMLButtonElement>("[data-console-reconnect]");
	const endButton = root.querySelector<HTMLButtonElement>("[data-console-end]");
	const css = getComputedStyle(document.documentElement);

	const term = new Terminal({
		cursorBlink: true,
		fontFamily: css.getPropertyValue("--mono").trim() || "monospace",
		fontSize: 13,
		scrollback: 5000,
		theme: {
			background: "#0a0e14",
			foreground: "#d3dae3",
			cursor: "#d3dae3",
			selectionBackground: "#2a3a52",
			black: "#4a5260",
			red: "#f0716b",
			green: "#8fd16a",
			yellow: "#e6c45c",
			blue: "#5fa8ff",
			magenta: "#d38cf0",
			cyan: "#4fd1d9",
			white: "#c7ced8",
			brightBlack: "#7d8794",
			brightRed: "#ff8f88",
			brightGreen: "#b0ec8a",
			brightYellow: "#ffe07a",
			brightBlue: "#8cc4ff",
			brightMagenta: "#ebaeff",
			brightCyan: "#7fe6ec",
			brightWhite: "#f3f6fa",
		},
	});
	const fit = new FitAddon();
	term.loadAddon(fit);
	term.open(screen);
	fit.fit();

	let ws: WebSocket | null = null;
	let stream: string | null = null;
	let ended = false;

	const setStatus = (state: "connecting" | "open" | "ended", text: string) => {
		root.dataset.state = state;
		if (status) status.textContent = text;
		if (reconnect) reconnect.hidden = state !== "ended";
		if (endButton) endButton.hidden = state === "ended";
		term.options.disableStdin = state !== "open";
	};
	const send = (message: unknown) => {
		if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
	};

	const connect = () => {
		ended = false;
		stream = null;
		setStatus("connecting", "Connecting...");
		const url = new URL("/ws", location.href);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const socket = new WebSocket(url);
		ws = socket;
		socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", csrf: document.body.dataset.socketCsrf ?? "" })));
		socket.addEventListener("message", (event) => {
			let m: Incoming;
			try {
				m = JSON.parse(String(event.data)) as Incoming;
			} catch {
				return;
			}
			if (m.type === "auth.ok") {
				fit.fit();
				send({ type: "console.open", host, container, cols: term.cols, rows: term.rows });
			} else if (m.type === "console.opened") {
				stream = m.stream;
				setStatus("open", "Connected");
				term.focus();
			} else if (m.type === "console.data" && m.stream === stream) {
				term.write(m.data);
			} else if (m.type === "console.end" && (m.stream === stream || m.stream === null)) {
				ended = true;
				stream = null;
				if (m.error) term.write(`\r\n\x1b[31m${m.error}\x1b[0m\r\n`);
				setStatus("ended", m.error ? "Ended with an error" : "Ended");
				socket.close();
			}
		});
		socket.addEventListener("close", () => {
			if (ws !== socket) return;
			ws = null;
			if (!ended) {
				ended = true;
				stream = null;
				term.write("\r\n\x1b[33m[The connection to the controller was lost.]\x1b[0m\r\n");
				setStatus("ended", "Disconnected");
			}
		});
	};

	term.onData((data) => {
		if (stream) send({ type: "console.input", stream, data });
	});
	term.onResize(({ cols, rows }) => {
		if (stream) send({ type: "console.resize", stream, cols, rows });
	});
	new ResizeObserver(() => fit.fit()).observe(screen);
	reconnect?.addEventListener("click", () => {
		term.write("\r\n");
		connect();
	});
	endButton?.addEventListener("click", () => {
		if (stream) send({ type: "console.close", stream });
	});
	window.addEventListener("pagehide", () => {
		if (stream) send({ type: "console.close", stream });
	});
	connect();
}

allowTerminalStyles();
const root = document.querySelector<HTMLElement>("[data-console]");
if (root) start(root);
