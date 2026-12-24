import { describePart, describeProgress, duration, percent, type JobProgress } from "../shared/progress.ts";

export type ActivityMessage = { type: "activity" };
export type JobProgressMessage = { type: "job.progress"; job: string; progress: JobProgress; rate: number | null };

/** Finished jobs this browser was told to hide, by the time they finished before. Kept per browser, not per account. */
const CLEARED_KEY = "rabbithop.activity.cleared";
const REFRESH_DELAY = 300;

function clearedBefore(): number {
	try {
		return Number(localStorage.getItem(CLEARED_KEY)) || 0;
	} catch {
		return 0;
	}
}

function panels(): HTMLElement[] {
	return [...document.querySelectorAll<HTMLElement>("[data-activity-panel]")];
}

/** Hides what was cleared, and keeps the badge on the header button in step with the list. */
function apply(): void {
	const before = clearedBefore();
	for (const panel of panels()) {
		let shown = 0;
		let finished = 0;
		for (const item of panel.querySelectorAll<HTMLElement>("[data-activity-key]")) {
			const at = Number(item.dataset.activityFinished) || 0;
			const hide = at > 0 && at <= before;
			item.hidden = hide;
			if (!hide) shown++;
			if (!hide && at > 0) finished++;
		}
		const empty = panel.querySelector<HTMLElement>("[data-activity-empty]");
		if (empty) empty.hidden = shown > 0;
		const clear = panel.querySelector<HTMLElement>("[data-activity-clear]");
		if (clear) clear.hidden = finished === 0;
	}
	const running = Number(document.querySelector<HTMLElement>("[data-activity-panel] [data-activity-running]")?.dataset.activityRunning) || 0;
	const count = document.querySelector<HTMLElement>("[data-activity-count]");
	if (count) {
		count.textContent = String(running);
		count.hidden = running === 0;
	}
	document.querySelector("[data-activity-button]")?.classList.toggle("busy", running > 0);
}

function statuses(): Map<string, string> {
	const map = new Map<string, string>();
	for (const item of document.querySelectorAll<HTMLElement>("[data-activity-panel] [data-activity-key]")) {
		map.set(item.dataset.activityKey ?? "", item.dataset.activityStatus ?? "");
	}
	return map;
}

function toast(item: HTMLElement): void {
	const href = item.dataset.activityHref ?? "";
	// The job's own page says it ended, and reloads to show how.
	if (href === location.pathname) return;
	const stack = document.querySelector<HTMLElement>("[data-toasts]");
	if (!stack) return;
	const ok = item.dataset.activityStatus === "ok";
	const note = document.createElement("div");
	note.className = `flash flash-${ok ? "ok" : "error"}`;
	const link = document.createElement("a");
	link.href = href;
	link.textContent = item.dataset.activityTitle ?? "A job";
	note.append(link, ok ? " finished." : " failed.");
	stack.append(note);
}

/**
 * The activity menu in the header, and the activity page. The server only says the list changed; the list is fetched
 * again, so every account sees just the jobs on hosts it may see, drawn by the same code as the first page.
 */
export function activityCenter(): { message(m: ActivityMessage): void; opened(): void } | null {
	if (panels().length === 0) return null;
	let known = statuses();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let busy = false;

	const refresh = async () => {
		if (busy) return schedule();
		busy = true;
		try {
			const response = await fetch("/activity/panel", { credentials: "same-origin", headers: { Accept: "text/html" } });
			if (!response.ok || response.redirected) return;
			const text = await response.text();
			for (const panel of panels()) panel.innerHTML = text;
			// Each job is announced once, though the menu and the page may both list it.
			const told = new Set<string>();
			for (const item of document.querySelectorAll<HTMLElement>("[data-activity-panel] [data-activity-key]")) {
				const key = item.dataset.activityKey ?? "";
				if (told.has(key) || known.get(key) !== "running" || item.dataset.activityStatus === "running") continue;
				told.add(key);
				toast(item);
			}
			known = statuses();
			apply();
		} catch {
		} finally {
			busy = false;
		}
	};
	const schedule = () => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => void refresh(), REFRESH_DELAY);
	};

	document.addEventListener("click", (event) => {
		const button = (event.target as Element).closest("[data-activity-clear]");
		if (!button) return;
		event.preventDefault();
		try {
			localStorage.setItem(CLEARED_KEY, String(Date.now()));
		} catch {}
		apply();
	});

	// How long each running job has run, counted here between announcements.
	setInterval(() => {
		for (const el of document.querySelectorAll<HTMLElement>("[data-activity-started]")) {
			el.textContent = duration((Date.now() - Number(el.dataset.activityStarted)) / 1000);
		}
	}, 1000);

	apply();
	return {
		message: schedule,
		// Jobs may have started or ended while the socket was down.
		opened: schedule,
	};
}

/** The progress bar above a job's output. */
export function jobProgress(): { message(m: JobProgressMessage): void; ended(): void } | null {
	const root = document.querySelector<HTMLElement>("[data-job-progress]");
	if (!root) return null;
	const key = root.dataset.jobProgress ?? "";
	const label = root.querySelector<HTMLElement>("[data-job-progress-label]")!;
	const share = root.querySelector<HTMLElement>("[data-job-progress-percent]")!;
	const bar = root.querySelector<HTMLProgressElement>("progress")!;
	const meta = root.querySelector<HTMLElement>("[data-job-progress-meta]")!;
	return {
		message(m) {
			if (m.job !== key) return;
			const value = percent(m.progress);
			root.hidden = false;
			label.textContent = describePart(m.progress) || "Working";
			share.textContent = value === null ? "" : `${value}%`;
			if (value === null) bar.removeAttribute("value");
			else bar.value = value;
			meta.textContent = describeProgress(m.progress, m.rate);
		},
		ended() {
			root.hidden = true;
		},
	};
}
