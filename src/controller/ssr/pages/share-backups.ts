import type { SnapshotListEntry } from "../../../shared/protocol.ts";
import { bytes } from "../../../shared/units.ts";
import type { Destination } from "../../db/backups.ts";
import type { ShareBackup, ShareBackupTask, SharePlan } from "../../db/share-backups.ts";
import type { Share } from "../../db/shares.ts";
import { SCHEDULE_PRESETS } from "../../lib/schedule.ts";
import { ago, dateTime } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { statusBadge } from "./backups.ts";
import { jobOutputPanel } from "./jobs.ts";

function took(startedAt: string, finishedAt: string | null): string {
	if (!finishedAt) return "still running";
	const s = Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000));
	return s < 120 ? `${s} s` : s < 7200 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}

const csrfField = (csrf: string) => html`<input type="hidden" name="_csrf" value="${csrf}" />`;

const TASK_LABEL = { restore: "Restore", verify: "Check", prune: "Delete" } as const;

export function shareBackupsPage(input: {
	hostId: number;
	share: Share;
	plan: SharePlan | null;
	destinations: Destination[];
	backups: ShareBackup[];
	tasks: ShareBackupTask[];
	csrf: string;
	busy: boolean;
	admin: boolean;
}): SafeHtml {
	const { share, plan } = input;
	const base = `/hosts/${input.hostId}/shares/${share.id}/backups`;
	const destinationName = (id: number) => input.destinations.find((d) => d.id === id)?.name ?? "removed";
	if (input.destinations.length === 0) {
		return html`<section class="empty">
			<h2>Add a backup destination first</h2>
			<p>S3 storage such as AWS, Cloudflare R2, Backblaze B2 or Wasabi, a folder, an SMB share or an NFS export. Backups are encrypted on the host.</p>
			${input.admin ? html`<a class="button primary" href="/backups/destinations/new">Add destination</a>` : ""}
		</section>`;
	}
	const schedule = plan?.schedule ?? "0 3 * * *";
	const preset = SCHEDULE_PRESETS.some(([c]) => c === schedule) ? schedule : "custom";
	const disabled = input.admin ? "" : "disabled";
	return html`<section class="panel stack">
			<h2>Incremental backups of ${share.name}</h2>
			<p class="muted">
				Each backup is a full snapshot of <span class="mono">${share.path}</span>, but only files that are new or changed since the last snapshot are read and
				uploaded. Files are cut into pieces, encrypted on the host and stored once, so unchanged data and copies of the same file take no extra space. Old
				snapshots are removed by the plan below, and with them the pieces no other snapshot needs.
			</p>
			<p class="muted small">
				Kept: files, folders, links, owners, permissions and modified times. Not kept: extended attributes and ACLs, so a restored Time Machine backup may have
				to be started again on the Mac. Another filesystem mounted inside the share is left out.
			</p>
		</section>
		<form method="post" action="${base}" class="stack">
			${csrfField(input.csrf)}
			<section class="panel stack">
				<h2>Where and when</h2>
				<label
					>Destination
					<select name="destination" ${disabled}>
						${input.destinations.map((d) => html`<option value="${d.id}" ${plan?.destinationId === d.id ? "selected" : ""}>${d.name}</option>`)}
					</select></label
				>
				<label
					>Schedule
					<select name="preset" ${disabled}>
						${SCHEDULE_PRESETS.map(([c, label]) => html`<option value="${c}" ${preset === c ? "selected" : ""}>${label}</option>`)}
						<option value="custom" ${preset === "custom" ? "selected" : ""}>Custom cron expression</option>
					</select></label
				>
				<label
					>Custom schedule
					<input name="cron" value="${preset === "custom" ? schedule : ""}" placeholder="15 1 * * MON-FRI" spellcheck="false" autocomplete="off" ${disabled} />
					<small>Used when the schedule is Custom. Five fields in the controller's time zone, or @daily and the like.</small></label
				>
				<div class="field-row three">
					<label>Keep daily <input name="keep_daily" type="number" min="0" max="365" value="${plan?.keepDaily ?? 7}" ${disabled} /></label>
					<label>Keep weekly <input name="keep_weekly" type="number" min="0" max="520" value="${plan?.keepWeekly ?? 4}" ${disabled} /></label>
					<label>Keep monthly <input name="keep_monthly" type="number" min="0" max="240" value="${plan?.keepMonthly ?? 6}" ${disabled} /></label>
				</div>
				${
					share.recycle
						? html`<label class="check"
								><input type="checkbox" name="include_recycle" value="1" ${plan?.includeRecycle ? "checked" : ""} ${disabled} /> Include the recycle bin (<span
									class="mono"
									>.recycle</span
								>)</label
							>`
						: ""
				}
				<label class="check"
					><input type="checkbox" name="enabled" value="1" ${plan === null || plan.enabled ? "checked" : ""} ${disabled} /> Run on this schedule</label
				>
				${plan?.enabled && plan.nextRunAt ? html`<p class="muted small">Next backup ${dateTime(plan.nextRunAt)}.</p>` : ""}
				<p class="muted small">
					The first backup uploads the whole share and can take a long time over a home connection. If it stops, the next one goes on from where it was.
				</p>
			</section>
			${
				input.admin
					? html`<div class="actions">
							<button class="button" type="submit" name="intent" value="save">Save plan</button>
							<button class="button primary" type="submit" name="intent" value="run" ${input.busy ? "disabled" : ""}>Back up now</button>
							${input.busy ? html`<span class="muted small">A backup, restore or check of this share is running.</span>` : ""}
						</div>`
					: html`<p class="muted small">Only admins can change the plan or start a backup.</p>`
			}
		</form>
		<section class="group">
			<h2 class="group-title">Snapshots <span class="muted">${input.backups.filter((b) => b.status === "ok").length}</span></h2>
			${
				input.backups.length === 0
					? html`<p class="empty-inline">No backup yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Started</th>
										<th>Result</th>
										<th class="right">Files</th>
										<th class="right">Size</th>
										<th class="right">New</th>
										<th class="hide-sm">Destination</th>
										<th class="hide-sm">How</th>
									</tr>
								</thead>
								<tbody>
									${input.backups.map(
										(b) =>
											html`<tr>
												<td><a class="strong" href="${base}/${b.id}" title="${dateTime(b.startedAt)}">${ago(b.startedAt)}</a></td>
												<td>${statusBadge(b.status)}${b.changed > 0 ? html` <span class="small warn-text">${b.changed} changed while read</span>` : ""}</td>
												<td class="right nowrap">${b.status === "ok" ? b.files : ""}</td>
												<td class="right nowrap">${b.status === "ok" ? bytes(b.bytes) : ""}</td>
												<td class="right nowrap">${b.status === "ok" ? bytes(b.newBytes) : ""}</td>
												<td class="hide-sm">${destinationName(b.destinationId)}</td>
												<td class="hide-sm small">${b.trigger === "schedule" ? "scheduled" : (b.username ?? "by hand")}</td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
			}
		</section>
		${
			input.tasks.length > 0
				? html`<section class="panel">
						<h2>Restores and checks</h2>
						<ul class="timeline">
							${input.tasks.map(
								(t) =>
									html`<li>
										<div class="timeline-head">
											<a class="strong" href="${base}/${t.backupId}/tasks/${t.id}">${TASK_LABEL[t.kind]}</a> ${statusBadge(t.status)}
											<span class="muted small">${t.detail}, ${ago(t.startedAt)}${t.username ? ` by ${t.username}` : ""}</span>
										</div>
									</li>`,
							)}
						</ul>
					</section>`
				: ""
		}`;
}

export function shareBackupPage(input: {
	hostId: number;
	share: Share;
	backup: ShareBackup;
	destination: Destination | null;
	live: { output: string; total: number } | null;
	csrf: string;
	admin: boolean;
	busy: boolean;
}): SafeHtml {
	const { share, backup } = input;
	const base = `/hosts/${input.hostId}/shares/${share.id}/backups/${backup.id}`;
	const usable = backup.status === "ok" && !backup.deletedAt && backup.snapshot !== null;
	return html`<section class="summary cols-4" aria-label="Summary">
			<div class="summary-item"><span>Result</span>${backup.deletedAt ? html`<span class="badge badge-idle">deleted</span>` : statusBadge(backup.status)}</div>
			<div class="summary-item">
				<span>Snapshot</span><strong>${backup.status === "ok" ? `${backup.files} file(s), ${bytes(backup.bytes)}` : "none"}</strong>
				${backup.status === "ok" ? html`<span class="muted small">${bytes(backup.newBytes)} new, stored as ${bytes(backup.stored)}</span>` : ""}
			</div>
			<div class="summary-item">
				<span>Started</span><strong title="${dateTime(backup.startedAt)}">${ago(backup.startedAt)}</strong
				><span class="muted small">took ${took(backup.startedAt, backup.finishedAt)}</span>
			</div>
			<div class="summary-item"><span>Destination</span><strong>${input.destination?.name ?? "removed"}</strong><span class="path">${backup.repo}</span></div>
		</section>
		${backup.changed > 0 ? html`<p class="warn-text small">${backup.changed} file(s) changed while they were read, so their copy may be from the middle of a write.</p>` : ""}
		${
			usable && input.admin
				? html`<div class="actions">
							<a class="button primary" href="${base}/browse">Browse and restore</a>
							<form method="post" action="${base}/verify" class="inline">
								${csrfField(input.csrf)}<button class="button" type="submit" ${input.busy ? "disabled" : ""}>Check</button>
							</form>
							<form method="post" action="${base}/verify" class="inline">
								${csrfField(input.csrf)}<input type="hidden" name="full" value="1" /><button
									class="button"
									type="submit"
									title="Downloads every piece. Object storage may charge for the traffic."
									${input.busy ? "disabled" : ""}
								>
									Read everything back
								</button>
							</form>
							<form method="post" action="${base}/delete" class="inline">
								${csrfField(input.csrf)}<button class="button danger" type="submit" ${input.busy ? "disabled" : ""}>Delete snapshot</button>
							</form>
						</div>
						<p class="muted small">
							Check makes sure the snapshot reads to its end and every piece it needs is stored. Read everything back also downloads and decrypts each piece.
							Snapshot file: <span class="mono">${backup.snapshot}</span>
						</p>`
				: ""
		}
		${jobOutputPanel({
			key: `sharebackup:${backup.id}`,
			output: input.live?.output ?? backup.output,
			total: input.live?.total ?? backup.output.length,
			running: backup.status === "running",
			back: { href: `/hosts/${input.hostId}/shares/${share.id}/backups`, label: "Back to backups" },
		})}`;
}

/** The folders above a path in a snapshot, as links. */
function trail(base: string, path: string): SafeHtml {
	const parts = path ? path.split("/") : [];
	return html`<nav class="small" aria-label="Folder">
		<a href="${base}/browse">${"Share"}</a>${parts.map(
			(part, i) => html` / <a href="${base}/browse?path=${encodeURIComponent(parts.slice(0, i + 1).join("/"))}">${part}</a>`,
		)}
	</nav>`;
}

export function snapshotBrowsePage(input: {
	hostId: number;
	share: Share;
	backup: ShareBackup;
	path: string;
	entries: SnapshotListEntry[] | null;
	truncated: boolean;
	error: string | null;
}): SafeHtml {
	const base = `/hosts/${input.hostId}/shares/${input.share.id}/backups/${input.backup.id}`;
	const child = (name: string) => (input.path ? `${input.path}/${name}` : name);
	const restore = (path: string) => `${base}/restore${path ? `?path=${encodeURIComponent(path)}` : ""}`;
	return html`<section class="panel stack">
		<div class="logs-head">
			<h2>Snapshot of ${dateTime(input.backup.startedAt)}</h2>
			<a class="button small primary" href="${restore(input.path)}">${input.path ? "Restore this folder" : "Restore everything"}</a>
		</div>
		${trail(base, input.path)} ${input.error ? html`<p class="flash flash-error" role="alert">${input.error}</p>` : ""}
		${
			input.entries === null
				? ""
				: input.entries.length === 0
					? html`<p class="empty-inline">This folder is empty.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Name</th>
										<th class="right">Size</th>
										<th class="hide-sm">Modified</th>
										<th><span class="visually-hidden">Actions</span></th>
									</tr>
								</thead>
								<tbody>
									${input.entries.map(
										(e) =>
											html`<tr>
												<td>
													${
														e.type === "dir"
															? html`<a class="strong" href="${base}/browse?path=${encodeURIComponent(child(e.name))}">${e.name}/</a>`
															: html`<span>${e.name}</span>${e.type === "link" ? html` <span class="muted small">link</span>` : ""}`
													}
												</td>
												<td class="right nowrap">${e.type === "file" ? bytes(e.size) : ""}</td>
												<td class="hide-sm small" title="${dateTime(new Date(e.mtime).toISOString())}">${ago(new Date(e.mtime).toISOString())}</td>
												<td><a class="button small" href="${restore(child(e.name))}">Restore</a></td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
		}
		${input.truncated ? html`<p class="muted small">This folder holds more entries than are listed. Restore the whole folder to get all of them.</p>` : ""}
		<div class="actions"><a class="button" href="${base}">Back to the snapshot</a></div>
	</section>`;
}

export function snapshotRestorePage(input: {
	hostId: number;
	share: Share;
	backup: ShareBackup;
	path: string;
	folderName: string;
	csrf: string;
	error?: string | null;
	values?: { where: string; name: string; target: string };
}): SafeHtml {
	const base = `/hosts/${input.hostId}/shares/${input.share.id}/backups/${input.backup.id}`;
	const where = input.values?.where ?? "share";
	return html`<section class="panel narrow stack">
		<h2>Restore ${input.path ? html`<span class="mono">${input.path}</span>` : "everything"}</h2>
		<p>
			From the snapshot of <strong>${dateTime(input.backup.startedAt)}</strong>. Files are written to a new folder, so nothing in the share is replaced. Move
			them where they belong afterwards.
		</p>
		${input.error ? html`<p class="flash flash-error" role="alert">${input.error}</p>` : ""}
		<form method="post" action="${base}/restore" class="stack">
			${csrfField(input.csrf)}
			<input type="hidden" name="path" value="${input.path}" />
			<fieldset class="kinds">
				<legend>Restore to</legend>
				<label class="kind-option"
					><input type="radio" name="where" value="share" ${where === "share" ? "checked" : ""} /><span
						><strong>A new folder in the share</strong><small>Users of the share see it right away. It belongs to the share's owner.</small></span
					></label
				>
				<label class="kind-option"
					><input type="radio" name="where" value="host" ${where === "host" ? "checked" : ""} /><span
						><strong>Another folder on the host</strong><small>An absolute path that does not exist yet or is empty, such as a new disk.</small></span
					></label
				>
			</fieldset>
			<label
				>Folder name in the share
				<input name="name" value="${input.values?.name ?? input.folderName}" autocomplete="off" />
				<small>Made in <span class="mono">${input.share.path}</span>.</small></label
			>
			<label
				>Folder on the host
				<input class="mono" name="target" value="${input.values?.target ?? ""}" placeholder="/srv/restore" autocomplete="off" spellcheck="false" />
				<small>Used when restoring to another folder on the host.</small></label
			>
			<div class="actions">
				<button class="button primary" type="submit">Restore</button>
				<a
					class="button"
					href="${base}/browse${input.path.includes("/") ? `?path=${encodeURIComponent(input.path.slice(0, input.path.lastIndexOf("/")))}` : ""}"
					>Cancel</a
				>
			</div>
		</form>
	</section>`;
}

export function shareTaskPage(input: {
	hostId: number;
	share: Share;
	backup: ShareBackup;
	task: ShareBackupTask;
	live: { output: string; total: number } | null;
}): SafeHtml {
	const { task } = input;
	return html`<section class="summary cols-4" aria-label="Summary">
			<div class="summary-item"><span>Result</span>${statusBadge(task.status)}</div>
			<div class="summary-item"><span>Action</span><strong>${TASK_LABEL[task.kind]}</strong><span class="muted small">${task.detail}</span></div>
			<div class="summary-item"><span>Started</span><strong>${ago(task.startedAt)}${task.username ? ` by ${task.username}` : ""}</strong></div>
			<div class="summary-item"><span>Took</span><strong>${took(task.startedAt, task.finishedAt)}</strong></div>
		</section>
		${jobOutputPanel({
			key: `sharetask:${task.id}`,
			output: input.live?.output ?? task.output,
			total: input.live?.total ?? task.output.length,
			running: task.status === "running",
			back: {
				href:
					task.kind === "prune"
						? `/hosts/${input.hostId}/shares/${input.share.id}/backups`
						: `/hosts/${input.hostId}/shares/${input.share.id}/backups/${input.backup.id}`,
				label: task.kind === "prune" ? "Back to backups" : "Back to the snapshot",
			},
		})}`;
}
