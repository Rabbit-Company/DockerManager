import type { RunSchedule } from "../../db/schedules.ts";
import type { Deploy, Stack } from "../../db/stacks.ts";
import { describeSchedule, SCHEDULE_PRESETS } from "../../lib/schedule.ts";
import { ago, dateTime } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { deployStatusBadge } from "./stacks.ts";

export interface ScheduleTabInput {
	stack: Stack;
	schedule: RunSchedule | null;
	/** Services of the current version of the compose file. */
	services: string[];
	runs: Deploy[];
	csrf: string;
	/** A job of the stack holds its lock. */
	busy: boolean;
	/** Set when the host's agent is too old to run a single service. */
	agentNote: string | null;
}

export function scheduleTab(input: ScheduleTabInput): SafeHtml {
	const { stack, schedule } = input;
	const base = `/hosts/${stack.hostId}/stacks/${stack.id}/schedule`;
	const cron = schedule?.schedule ?? "0 3 * * *";
	const preset = SCHEDULE_PRESETS.some(([c]) => c === cron) ? cron : "custom";
	const service = schedule?.service ?? input.services[0] ?? "";
	const missing = schedule !== null && !input.services.includes(schedule.service);
	const notDeployed = stack.deployedVersion === null;
	return html`${input.agentNote ? html`<div class="flash flash-error" role="status">${input.agentNote}</div>` : ""}
		<form method="post" action="${base}" class="stack">
			<input type="hidden" name="_csrf" value="${input.csrf}" />
			<div class="columns columns-start">
				<section class="panel stack">
					<h2>What to run</h2>
					<p class="muted small">
						Runs one service until it exits, as <span class="mono">docker compose run --rm</span> would, for jobs such as backups and syncs. Its output, result
						and time taken are kept like a deploy's.
					</p>
					${
						input.services.length === 0
							? html`<p class="muted">The compose file has no services yet.</p>`
							: html`<label
									>Service
									<select name="service">
										${input.services.map((name) => html`<option value="${name}" ${name === service ? "selected" : ""}>${name}</option>`)}
										${missing ? html`<option value="${schedule!.service}" selected>${schedule!.service} (no longer in the compose file)</option>` : ""}
									</select></label
								>`
					}
					<label class="check"
						><input type="checkbox" name="skip_on_deploy" value="1" ${schedule === null || schedule.skipOnDeploy ? "checked" : ""} /> Only run it on this
						schedule or by hand</label
					>
					<p class="muted small">Deploys and updates then leave the service out, so a deploy does not start an extra run. Takes effect with the next deploy.</p>
					<label
						>Time limit
						<input name="timeout" type="number" min="1" max="1440" value="${schedule?.timeoutMinutes ?? 120}" />
						<small>Minutes. A run still going after this is stopped and counts as failed.</small></label
					>
				</section>
				<section class="panel stack">
					<h2>When</h2>
					<label
						>Schedule
						<select name="preset">
							${SCHEDULE_PRESETS.map(([c, label]) => html`<option value="${c}" ${preset === c ? "selected" : ""}>${label}</option>`)}
							<option value="custom" ${preset === "custom" ? "selected" : ""}>Custom cron expression</option>
						</select></label
					>
					<label
						>Custom schedule
						<input name="cron" value="${preset === "custom" ? cron : ""}" placeholder="30 1 * * SUN" spellcheck="false" autocomplete="off" />
						<small>Used when the schedule is Custom. Five fields in the controller's time zone, or @daily and the like.</small></label
					>
					<label class="check"
						><input type="checkbox" name="enabled" value="1" ${schedule === null || schedule.enabled ? "checked" : ""} /> Run on this schedule</label
					>
					${
						schedule?.enabled && schedule.nextRunAt
							? html`<p class="muted small">
									Next run
									${dateTime(schedule.nextRunAt)}${describeSchedule(schedule.schedule) !== schedule.schedule ? `, ${describeSchedule(schedule.schedule).toLowerCase()}` : ""}.
								</p>`
							: schedule && !schedule.enabled
								? html`<p class="muted small">Paused. It only runs by hand.</p>`
								: ""
					}
					<p class="muted small">A run that is due while the host is offline or the stack is busy starts once they are free again.</p>
				</section>
			</div>
			<div class="actions">
				<button class="button" type="submit" name="intent" value="save" ${input.services.length === 0 ? "disabled" : ""}>Save schedule</button>
				<button class="button primary" type="submit" name="intent" value="run" ${input.busy || notDeployed || input.services.length === 0 ? "disabled" : ""}>
					Run now
				</button>
				${
					input.busy
						? html`<span class="muted small">A job of this stack is running.</span>`
						: notDeployed
							? html`<span class="muted small">Deploy the stack once, so its files are on the host.</span>`
							: ""
				}
				${schedule ? html`<button class="button danger push-end" type="submit" name="intent" value="remove">Remove schedule</button>` : ""}
			</div>
		</form>
		<section class="group">
			<h2 class="group-title">Recent runs <span class="muted">${input.runs.length}</span></h2>
			${
				input.runs.length === 0
					? html`<p class="empty-inline">No run yet.</p>`
					: html`<ul class="timeline">
							${input.runs.map(
								(run) =>
									html`<li>
										<div class="timeline-head">
											<a class="strong" href="/hosts/${stack.hostId}/stacks/${stack.id}/deploys/${run.id}" title="${dateTime(run.startedAt)}"
												>${ago(run.startedAt)}</a
											>
											${deployStatusBadge(run.status)}
											<span class="muted small">${run.username ? `by ${run.username}` : "on its schedule"}${tookNote(run)}</span>
										</div>
									</li>`,
							)}
						</ul>`
			}
		</section>`;
}

function tookNote(run: Deploy): string {
	if (!run.finishedAt) return "";
	const seconds = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
	return seconds < 120 ? `, took ${seconds} s` : `, took ${Math.round(seconds / 60)} min`;
}
