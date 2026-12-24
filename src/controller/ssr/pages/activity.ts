import { describePart, describeProgress, duration, percent } from "../../../shared/progress.ts";
import type { Activity } from "../../activity.ts";
import { ago } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";

function bar(entry: Pick<Activity, "progress">, cls: string): SafeHtml {
	const share = percent(entry.progress);
	return share === null
		? html`<progress class="${cls}" max="100" aria-label="Working"></progress>`
		: html`<progress class="${cls}" max="100" value="${share}" aria-label="${share}% done"></progress>`;
}

function item(entry: Activity, now: number): SafeHtml {
	const running = entry.status === "running";
	const step = describePart(entry.progress) || entry.step || "Starting";
	return html`<li
		class="activity-item is-${entry.status}"
		data-activity-key="${entry.key}"
		data-activity-status="${entry.status}"
		data-activity-title="${entry.title}"
		data-activity-href="${entry.href}"
		data-activity-finished="${entry.finishedAt ?? ""}"
	>
		<div class="activity-top">
			<span class="activity-dot" aria-hidden="true"></span>
			<a class="activity-title" href="${entry.href}">${entry.title}</a>
			${
				running
					? html`<span class="activity-when" data-activity-started="${entry.startedAt}" title="Running for">${duration((now - entry.startedAt) / 1000)}</span>`
					: html`<span class="activity-when">${ago(entry.finishedAt, now)}</span>`
			}
		</div>
		${
			running
				? html`<div class="activity-step" title="${entry.step ?? ""}">${step}</div>
						${bar(entry, "activity-bar")} ${entry.progress ? html`<div class="activity-meta">${describeProgress(entry.progress, entry.rate)}</div>` : ""}`
				: html`<div class="activity-step">
						${entry.status === "ok" ? "Finished" : "Failed"} after ${duration(((entry.finishedAt ?? now) - entry.startedAt) / 1000)}
					</div>`
		}
	</li>`;
}

/** The list of running and recently finished jobs, as the header menu and the activity page show it. */
export function activityPanel(list: Activity[], now = Date.now()): SafeHtml {
	const running = list.filter((entry) => entry.status === "running").length;
	const finished = list.length - running;
	return html`<div class="activity-content" data-activity-running="${running}">
		<div class="activity-head">
			<strong>Activity</strong>
			<span class="muted small">${running > 0 ? `${running} running` : "Nothing running"}</span>
		</div>
		${
			list.length > 0
				? html`<ul class="activity-list">
						${list.map((entry) => item(entry, now))}
					</ul>`
				: ""
		}
		<p class="activity-empty" data-activity-empty ${list.length > 0 ? "hidden" : ""}>
			Backups, transfers, restores, deploys and other jobs show up here while they run, with their progress.
		</p>
		<div class="activity-foot">
			<a href="/activity">Open the activity page</a>
			${finished > 0 ? html`<button class="link small" type="button" data-activity-clear>Clear finished</button>` : ""}
		</div>
	</div>`;
}

export function activityPage(list: Activity[]): SafeHtml {
	return html`<section class="panel narrow activity-page" data-activity-panel>${activityPanel(list)}</section>
		<p class="muted small narrow-note">Finished jobs stay here for 30 minutes. Open a job for its full output.</p>`;
}

/** A progress bar above a job's output, filled in while it runs. */
export function jobProgress(key: string, entry: Activity | null, running: boolean): SafeHtml {
	const show = running && entry?.progress;
	return html`<div class="job-progress" data-job-progress="${key}" ${show ? "" : "hidden"}>
		<div class="job-progress-top">
			<span data-job-progress-label>${(entry && describePart(entry.progress)) || "Working"}</span>
			<strong data-job-progress-percent>${entry && percent(entry.progress) !== null ? `${percent(entry.progress)}%` : ""}</strong>
		</div>
		${bar({ progress: entry?.progress ?? null }, "job-progress-bar")}
		<div class="job-progress-meta" data-job-progress-meta>${entry ? describeProgress(entry.progress, entry.rate) : ""}</div>
	</div>`;
}
