import { pageDisplay } from "./prefs.ts";
import { outputTime } from "../shared/output-time.ts";
import { AnsiParser, renderSegments } from "./ansi.ts";
import type { LogWindowResult } from "../shared/protocol.ts";
import { CHART_WINDOW_EVENT, initialWindow, startCharts, type ChartWindowDetail, type LiveSample } from "./charts.ts";
import { copyText, selectText } from "./copy.ts";
import { jobOutput, type JobMessage } from "./job.ts";
import { activityCenter, jobProgress, type ActivityMessage, type JobProgressMessage } from "./activity.ts";
import { updateLiveValues } from "./live-metrics.ts";
import { dockerTime, LogTimeFormatter } from "./log-time.ts";
import { firewallEditor } from "./firewall.ts";
import { uploadForms } from "./upload.ts";
import { upsCharts } from "./ups-charts.ts";

type Incoming =
	| { type: "auth.ok" }
	| ({ type: "metrics" } & LiveSample)
	| JobMessage
	| ActivityMessage
	| JobProgressMessage
	| { type: "changed"; topic: string }
	| { type: "logs.opened"; stream: string }
	| { type: "logs"; stream: string; data: string }
	| { type: "logs.end"; stream: string | null; error: string | null; result?: LogWindowResult };

const MAX_LOG_CHARS = 400_000;
/** A window read keeps its first lines, so it may hold more text than the followed log before any leaves. */
const MAX_WINDOW_LOG_CHARS = 4_000_000;
/** How long a chart's window has to rest before its logs are read. */
const WINDOW_DELAY = 250;

class Live {
	private ws: WebSocket | null = null;
	private ready = false;
	private attempt = 0;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshing = false;
	private onOpen: (() => void)[] = [];
	readonly handlers: ((message: Incoming) => void)[] = [];

	constructor(private readonly topics: string[]) {}

	start(): void {
		this.ready = false;
		const url = new URL("/ws", location.href);
		url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
		const ws = new WebSocket(url);
		this.ws = ws;
		ws.addEventListener("open", () => {
			ws.send(JSON.stringify({ type: "auth", csrf: document.body.dataset.socketCsrf ?? "" }));
		});
		ws.addEventListener("message", (event) => {
			let message: Incoming;
			try {
				message = JSON.parse(String(event.data)) as Incoming;
			} catch {
				return;
			}
			if (message.type === "auth.ok") {
				this.ready = true;
				this.attempt = 0;
				setConn("live");
				ws.send(JSON.stringify({ type: "watch", topics: this.topics }));
				for (const fn of this.onOpen) fn();
				return;
			}
			if (message.type === "changed") this.scheduleRefresh();
			for (const handler of this.handlers) handler(message);
		});
		ws.addEventListener("close", (event) => {
			this.ws = null;
			this.ready = false;
			setConn("down");
			if (event.code === 4003) return;
			const wait = Math.min(15_000, 500 * 2 ** this.attempt++);
			setTimeout(() => this.start(), wait);
		});
	}

	send(message: unknown): void {
		if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
	}

	whenOpen(fn: () => void): void {
		this.onOpen.push(fn);
		if (this.ready) fn();
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => void this.refresh(), 400);
	}

	/** Fetches the page again and swaps every element marked data-live, so all rendering stays on the server. */
	private async refresh(): Promise<void> {
		if (this.refreshing) return this.scheduleRefresh();
		this.refreshing = true;
		try {
			const response = await fetch(location.href, { headers: { Accept: "text/html" }, credentials: "same-origin" });
			if (!response.ok || response.redirected) return;
			const doc = new DOMParser().parseFromString(await response.text(), "text/html");
			const active = document.activeElement;
			for (const fresh of doc.querySelectorAll<HTMLElement>("[data-live]")) {
				const current = document.querySelector<HTMLElement>(`[data-live="${CSS.escape(fresh.dataset.live ?? "")}"]`);
				if (!current || current.contains(active)) continue;
				if (current.innerHTML !== fresh.innerHTML) current.replaceWith(document.importNode(fresh, true));
			}
		} catch {
		} finally {
			this.refreshing = false;
		}
	}
}

function setConn(state: "live" | "down"): void {
	const el = document.querySelector<HTMLElement>("[data-conn]");
	if (!el) return;
	el.dataset.state = state;
	const text = el.querySelector<HTMLElement>("[data-conn-text]");
	if (text) text.textContent = state === "live" ? "Live" : "Reconnecting";
}

function logs(live: Live): void {
	const root = document.querySelector<HTMLElement>("[data-logs]");
	if (!root) return;
	const output = root.querySelector<HTMLElement>("[data-logs-output]")!;
	const tailSelect = root.querySelector<HTMLSelectElement>("[data-logs-tail]")!;
	const followButton = root.querySelector<HTMLButtonElement>("[data-logs-follow]")!;
	const hint = root.querySelector<HTMLElement>("[data-logs-hint]");
	const windowBar = root.querySelector<HTMLElement>("[data-logs-window]");
	const windowText = root.querySelector<HTMLElement>("[data-logs-window-text]");
	const filterInput = root.querySelector<HTMLInputElement>("[data-logs-filter]");
	const filtered = root.querySelector<HTMLElement>("[data-logs-filtered]");
	const filterCount = root.querySelector<HTMLElement>("[data-logs-filter-count]");
	const host = Number(root.dataset.host);
	const container = root.dataset.container ?? "";
	const containerName = root.dataset.containerName || container.slice(0, 12);
	let stream: string | null = null;
	let follow = true;
	let started = false;
	/** The span of a zoomed chart, in whole seconds, while the panel shows its logs instead of following. */
	let span: { since: number; until: number } | null = null;
	let spanTimer: ReturnType<typeof setTimeout> | undefined;
	let filterTimer: ReturnType<typeof setTimeout> | undefined;
	/** A page opened on a zoomed window, such as from an alert, reads that window at once instead of following first. */
	const charts = document.querySelector<HTMLElement>("[data-charts]");
	const linked = charts && Number(charts.dataset.host) === host ? initialWindow(charts) : null;
	if (linked) span = { since: Math.max(1, Math.floor(linked.min)), until: Math.ceil(linked.max) };
	const { timeZone, clock: hours } = pageDisplay();
	const clock = (seconds: number) => outputTime(new Date(seconds * 1000), { timeZone, clock: hours });
	let times = new LogTimeFormatter(timeZone, hours);
	const colors = new AnsiParser(true);
	let shown = 0;

	const clear = (text = "") => {
		output.textContent = text;
		shown = text.length;
		colors.reset();
		showFilter();
	};

	/** The lines that hold the filter text, in any case, or null without a filter. */
	const query = () => filterInput?.value.trim().toLowerCase() ?? "";
	const matching = (): { lines: string[]; total: number } | null => {
		const q = query();
		if (!q) return null;
		const all = (output.textContent ?? "").split("\n");
		if (all.at(-1) === "") all.pop();
		return { lines: all.filter((line) => line.toLowerCase().includes(q)), total: all.length };
	};

	/** With a filter, shows the matching lines, without colors and with the text marked, in place of the whole log. */
	const showFilter = () => {
		clearTimeout(filterTimer);
		filterTimer = undefined;
		if (!filtered) return;
		const result = matching();
		output.hidden = result !== null;
		filtered.hidden = result === null;
		if (filterCount) filterCount.hidden = result === null;
		if (!result) {
			filtered.replaceChildren();
			return;
		}
		const atBottom = filtered.scrollHeight - filtered.scrollTop - filtered.clientHeight < 40;
		const q = query();
		const fragment = document.createDocumentFragment();
		for (const line of result.lines) {
			const lower = line.toLowerCase();
			let at = 0;
			let found: number;
			while ((found = lower.indexOf(q, at)) !== -1) {
				if (found > at) fragment.append(line.slice(at, found));
				const mark = document.createElement("mark");
				mark.textContent = line.slice(found, found + q.length);
				fragment.append(mark);
				at = found + q.length;
			}
			fragment.append(`${line.slice(at)}\n`);
		}
		filtered.replaceChildren(fragment);
		if (filterCount)
			filterCount.textContent = `${result.lines.length} of ${result.total} ${result.total === 1 ? "line" : "lines"} contain "${filterInput!.value.trim()}".`;
		if (!span && follow && atBottom) filtered.scrollTop = filtered.scrollHeight;
	};

	/** New lines update the filtered view a few times a second at most, so a busy log stays cheap. */
	const refreshFilter = () => {
		if (query() && filterTimer === undefined) filterTimer = setTimeout(showFilter, 300);
	};

	/** Saves what the panel shows, the filtered lines when there is a filter, as a .log file. */
	const download = () => {
		const result = matching();
		const text = result ? result.lines.join("\n") + (result.lines.length > 0 ? "\n" : "") : (output.textContent ?? "");
		const stamp = (seconds: number) => clock(seconds).replace(/[: ]/g, "-");
		const when = span ? `${stamp(span.since)}_to_${stamp(span.until)}` : `live-${stamp(Math.floor(Date.now() / 1000))}`;
		const name = `${containerName.replace(/[^A-Za-z0-9_.-]/g, "_")}-${when}${result ? "-filtered" : ""}.log`;
		const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
		const a = document.createElement("a");
		a.href = url;
		a.download = name;
		document.body.append(a);
		a.click();
		a.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	};

	/** Adds log text with its terminal colors. Past the limit, whole nodes leave from the top so the colors stay intact. */
	const append = (text: string, plain = false) => {
		const atBottom = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
		if (!started) {
			clear();
			started = true;
		}
		if (plain) output.append(text);
		else output.append(renderSegments(document, colors.push(text)));
		shown += text.length;
		const limit = span ? MAX_WINDOW_LOG_CHARS : MAX_LOG_CHARS;
		if (shown > limit) {
			while (output.firstChild && shown > limit / 2) {
				const first = output.firstChild;
				const length = first.textContent?.length ?? 0;
				const excess = shown - limit / 2;
				if (first instanceof Text && length > excess) {
					const end = first.data.indexOf("\n", excess);
					const cut = end === -1 ? length : end + 1;
					first.data = first.data.slice(cut);
					shown -= cut;
					if (cut === length) first.remove();
					break;
				}
				shown -= length;
				first.remove();
			}
		}
		if (!span && follow && atBottom) output.scrollTop = output.scrollHeight;
		refreshFilter();
	};

	/** Shows whether the panel follows the log or shows a chart's window. */
	const showMode = () => {
		hint?.toggleAttribute("hidden", span !== null);
		windowBar?.toggleAttribute("hidden", span === null);
		followButton.hidden = span !== null;
		if (span && windowText) {
			const from = clock(span.since);
			const to = clock(span.until);
			windowText.textContent = `Logs from ${from} to ${to.slice(0, 10) === from.slice(0, 10) ? to.slice(11) : to}, the window zoomed in the charts.`;
		}
	};

	/** Opens the log again: following it, or reading the chart's window. */
	const open = () => {
		if (stream) live.send({ type: "logs.close", stream });
		stream = null;
		started = false;
		times = new LogTimeFormatter(timeZone, hours);
		showMode();
		const limit = Number(tailSelect.value);
		if (span) {
			clear("Loading the logs of this window...");
			live.send({ type: "logs.window", host, container, since: span.since, until: span.until, limit });
		} else {
			clear("Connecting...");
			live.send({ type: "logs.open", host, container, tail: limit });
		}
	};

	/** The closing line of a window read: why it ended, and why it may be empty. */
	const windowEnd = (result: LogWindowResult | undefined): string => {
		if (!result) return "[end of the window]";
		if (result.truncated) return `[the first ${result.lines} lines of this window. Zoom in further or choose more lines to see the rest.]`;
		if (result.lines > 0) return `[end of the window, ${result.lines} ${result.lines === 1 ? "line" : "lines"}]`;
		if (result.earliest === null) return "[no log lines in this window. The container has no log lines kept at all.]";
		const earliest = result.earliest ? dockerTime(`${result.earliest} `)?.date : undefined;
		if (!earliest || !span || earliest.getTime() / 1000 <= span.since) return "[no log lines in this window]";
		return `[no log lines in this window. The oldest line kept is from ${outputTime(earliest, { timeZone, clock: hours })}. Older lines were rotated away, or belonged to a container this one replaced.]`;
	};

	live.handlers.push((message) => {
		if (message.type === "logs.opened") {
			stream = message.stream;
			if (!started) clear();
			started = true;
		} else if (message.type === "logs" && message.stream === stream) {
			const text = times.push(message.data);
			if (text) append(text);
		} else if (message.type === "logs.end" && (message.stream === stream || message.stream === null)) {
			const pending = times.flush();
			if (pending) append(pending);
			colors.reset();
			if (span) {
				if (!started || shown === 0) clear();
				started = true;
				const ending = message.error ? `[the logs of this window could not be read: ${message.error}]` : windowEnd(message.result);
				append(`${shown > 0 && !output.textContent?.endsWith("\n") ? "\n" : ""}${ending}\n`, true);
			} else {
				append(
					`\n${outputTime(new Date(), { timeZone, clock: hours })} [${message.error ? `log stream ended: ${message.error}` : "log stream ended"}]\n`,
					true,
				);
			}
			stream = null;
		}
	});

	/** A chart was zoomed or reset. Waits for it to rest, so panning reads the log once at the end. */
	document.addEventListener(CHART_WINDOW_EVENT, (event) => {
		const detail = (event as CustomEvent<ChartWindowDetail>).detail;
		if (detail.host !== host) return;
		clearTimeout(spanTimer);
		spanTimer = setTimeout(() => {
			const next = detail.window ? { since: Math.max(1, Math.floor(detail.window.min)), until: Math.ceil(detail.window.max) } : null;
			if (next && next.until <= next.since) return;
			if (next?.since === span?.since && next?.until === span?.until) return;
			span = next;
			open();
		}, WINDOW_DELAY);
	});

	live.whenOpen(open);
	tailSelect.addEventListener("change", open);
	followButton.addEventListener("click", () => {
		follow = !follow;
		followButton.setAttribute("aria-pressed", String(follow));
		followButton.textContent = follow ? "Following" : "Paused";
		if (follow) {
			output.scrollTop = output.scrollHeight;
			if (filtered) filtered.scrollTop = filtered.scrollHeight;
		}
	});
	root.querySelector("[data-logs-live]")?.addEventListener("click", () => {
		clearTimeout(spanTimer);
		span = null;
		open();
	});
	root.querySelector("[data-logs-clear]")?.addEventListener("click", () => clear());
	root.querySelector("[data-logs-download]")?.addEventListener("click", download);
	filterInput?.addEventListener("input", () => {
		clearTimeout(filterTimer);
		filterTimer = setTimeout(showFilter, 150);
	});
	addEventListener("pagehide", () => {
		if (stream) live.send({ type: "logs.close", stream });
	});
}

function copyButtons(): void {
	document.addEventListener("click", (event) => {
		const button = (event.target as HTMLElement).closest<HTMLButtonElement>("[data-copy]");
		if (!button) return;
		const source = document.getElementById(button.dataset.copy ?? "");
		if (!source) return;
		void copyText(source.textContent ?? "", { clipboard: navigator.clipboard, secure: window.isSecureContext, document }).then((copied) => {
			if (!copied) selectText(source, document);
			button.textContent = copied ? "Copied" : "Press Ctrl+C";
			setTimeout(() => (button.textContent = "Copy"), copied ? 1500 : 4000);
		});
	});
}

/** Moves server-rendered messages into a fixed stack without changing the page layout. */
function toasts(): void {
	const stack = document.querySelector<HTMLElement>("[data-toasts]");
	if (!stack) return;
	const mount = (toast: HTMLElement) => {
		if (toast.dataset.toastReady) return;
		toast.dataset.toastReady = "true";
		if (!toast.hasAttribute("role")) toast.setAttribute("role", toast.classList.contains("flash-error") ? "alert" : "status");

		const content = document.createElement("div");
		content.className = "toast-content";
		content.append(...toast.childNodes);
		const close = document.createElement("button");
		close.className = "toast-close";
		close.type = "button";
		close.setAttribute("aria-label", "Dismiss message");
		close.textContent = "×";
		const progress = document.createElement("span");
		progress.className = "toast-progress";
		progress.setAttribute("aria-hidden", "true");
		progress.addEventListener("animationend", () => toast.remove());
		close.addEventListener("click", () => toast.remove());
		toast.append(content, close, progress);
		stack.append(toast);
	};

	for (const toast of document.querySelectorAll<HTMLElement>(".flash")) mount(toast);
	new MutationObserver((records) => {
		for (const record of records) {
			for (const node of record.addedNodes) {
				if (!(node instanceof HTMLElement)) continue;
				if (node.matches(".flash")) mount(node);
				for (const toast of node.querySelectorAll<HTMLElement>(".flash")) mount(toast);
			}
		}
	}).observe(document.body, { childList: true, subtree: true });
}

/** Counts down to a time in the page, then reloads it, such as the firewall's time to keep new rules. */
function countdowns(): void {
	const nodes = [...document.querySelectorAll<HTMLElement>("[data-countdown-until]")];
	if (nodes.length === 0) return;
	const tick = () => {
		for (const node of nodes) {
			const left = Math.round((Number(node.dataset.countdownUntil) - Date.now()) / 1000);
			node.textContent = `${Math.max(0, left)} s`;
			if (left < -2) {
				location.reload();
				return;
			}
		}
		setTimeout(tick, 1000);
	};
	tick();
}

function navToggle(): void {
	const button = document.querySelector<HTMLButtonElement>("[data-nav-toggle]");
	if (!button) return;
	button.addEventListener("click", () => {
		const open = document.body.classList.toggle("nav-open");
		button.setAttribute("aria-expanded", String(open));
	});
}

function menus(): void {
	const close = (except?: Element) => {
		for (const menu of document.querySelectorAll<HTMLDetailsElement>("details[data-menu][open]")) if (menu !== except) menu.open = false;
	};
	document.addEventListener("click", (e) => close((e.target as Element).closest("details[data-menu]") ?? undefined));
	document.addEventListener("keydown", (e) => {
		if (e.key !== "Escape") return;
		const open = document.querySelector<HTMLDetailsElement>("details[data-menu][open]");
		if (!open) return;
		open.open = false;
		open.querySelector("summary")?.focus();
	});
}

function main(): void {
	watchDenied();
	toasts();
	copyButtons();
	navToggle();
	menus();
	countdowns();
	uploadForms();
	upsCharts();
	firewallEditor();
	const topics = (document.body.dataset.watch ?? "").split(" ").filter((t) => t.length > 0);
	if (topics.length === 0 && !document.querySelector("[data-logs]")) return;
	const live = new Live(topics);
	const charts = startCharts();
	const center = activityCenter();
	if (center) {
		live.whenOpen(() => center.opened());
		live.handlers.push((message) => {
			if (message.type === "activity") center.message(message);
		});
	}
	const progress = jobProgress();
	if (progress) {
		live.handlers.push((message) => {
			if (message.type === "job.progress") progress.message(message);
			else if (message.type === "job.end") progress.ended();
		});
	}
	const job = jobOutput();
	if (job) {
		live.whenOpen(() => job.opened());
		live.handlers.push((message) => {
			if (message.type === "job.output" || message.type === "job.end") job.message(message);
		});
	}
	live.handlers.push((message) => {
		if (message.type !== "metrics") return;
		updateLiveValues(message);
		charts?.(message);
	});
	logs(live);
	live.start();
}

/** Fields of forms the account may not send stay readable but cannot be changed. */
function lockDenied(): void {
	for (const form of document.querySelectorAll<HTMLFormElement>("form[data-denied]")) {
		for (const control of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")) {
			if (control instanceof HTMLTextAreaElement && control.dataset.editor) continue;
			if (!control.disabled) control.disabled = true;
		}
	}
}

/** Also locks fields that scripts add later, such as the rows of the firewall rule editor. */
function watchDenied(): void {
	lockDenied();
	// Sign in and error pages have no forms to lock, now or after a live refresh.
	if (document.body.classList.contains("bare")) return;
	let queued = false;
	new MutationObserver(() => {
		if (queued) return;
		queued = true;
		queueMicrotask(() => {
			queued = false;
			lockDenied();
		});
	}).observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", main);
else main();
