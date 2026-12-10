import type { PackageManager, SystemReport } from "../../../shared/protocol.ts";
import type { FinishedUpgrade } from "../../system.ts";
import { ago } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { jobOutputPanel } from "./jobs.ts";

const MANAGER_LABEL: Record<PackageManager, string> = { apt: "APT", dnf: "DNF", yum: "YUM", zypper: "Zypper", pacman: "pacman", apk: "apk" };

function when(ms: number): SafeHtml {
	const iso = new Date(ms).toISOString();
	return html`<span title="${iso}">${ago(iso)}</span>`;
}

export function countSecurity(report: SystemReport): number {
	return report.packages.filter((p) => p.security).length;
}

function summary(report: SystemReport | null): SafeHtml {
	if (!report) return html`Waiting for the agent to report package updates.`;
	const count = report.packages.length;
	const security = countSecurity(report);
	const manager = report.manager ? ` with ${MANAGER_LABEL[report.manager]}` : "";
	return html`Checked ${when(report.checkedAt)}${manager}.
	${count === 0 ? "No updates." : `${count} ${count === 1 ? "update" : "updates"}${security > 0 ? `, ${security} for security` : ""}.`}`;
}

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

/** The System tab of a host: package updates, the upgrade and the reboot. */
export function systemTab(input: { hostId: number; report: SystemReport | null; running: boolean; last: FinishedUpgrade | null; csrf: string }): SafeHtml {
	const { report, hostId, csrf } = input;
	const base = `/hosts/${hostId}/system`;
	const upgrading = input.running || report?.upgrading === true;
	const permitted = report?.permitted !== false;
	const canUpgrade = report !== null && report.manager !== null && permitted && !upgrading && report.packages.length > 0;
	return html`<div class="stack">
		<div class="section-head">
			<p class="muted">${summary(report)}</p>
			<div class="actions">
				<form method="post" action="${base}/check" class="inline">
					${csrfField(csrf)}
					<button class="button" type="submit" ${upgrading ? "disabled" : ""}>Check now</button>
				</form>
				<form method="post" action="${base}/upgrade" class="inline">
					${csrfField(csrf)}
					<button class="button primary" type="submit" ${canUpgrade ? "" : "disabled"}>Upgrade all</button>
				</form>
				${permitted && !upgrading ? html`<a class="button danger" href="${base}/reboot">Reboot</a>` : html`<button class="button danger" type="button" disabled>Reboot</button>`}
			</div>
		</div>
		${
			upgrading
				? html`<section class="panel pending-panel" role="status">
						<h2>An upgrade is running</h2>
						<p>
							Packages are being installed on this host.
							${input.running ? html`<a href="${base}/upgrade">Follow the output</a>.` : "It was started before the agent last connected."}
						</p>
					</section>`
				: ""
		}
		${
			report?.rebootRequired && !upgrading
				? html`<section class="panel pending-panel" role="status">
						<h2>A reboot is needed</h2>
						<p>
							Updates were installed that take effect only after the host restarts, such as a new kernel. Containers with a restart policy come back on their
							own.
						</p>
						${permitted ? html`<div class="actions"><a class="button danger" href="${base}/reboot">Reboot now</a></div>` : ""}
					</section>`
				: ""
		}
		${!permitted ? html`<div class="flash flash-error" role="status">The agent does not run as root, so it can list updates but not install them or reboot.</div>` : ""}
		${report?.error ? html`<div class="flash flash-error" role="status">${report.error}</div>` : ""}
		${
			input.last && !input.running
				? html`<p class="small ${input.last.ok ? "muted" : "warn-text"}">
						The last upgrade ${input.last.ok ? "finished" : "failed"} ${when(input.last.finishedAt)}. <a href="${base}/upgrade">Show the output</a>
					</p>`
				: ""
		}
		${
			report === null || report.packages.length === 0
				? html`<section class="empty">
						<h2>${report === null ? "No report yet" : "The system is up to date"}</h2>
						<p>The agent looks for package updates every six hours without changing anything. Check now refreshes the package lists first.</p>
					</section>`
				: html`<div class="table-wrap">
						<table class="table">
							<thead>
								<tr>
									<th>Package</th>
									<th class="hide-sm">Installed</th>
									<th>Available</th>
									<th class="hide-sm">Repository</th>
								</tr>
							</thead>
							<tbody>
								${report.packages.map(
									(p) =>
										html`<tr>
											<td>
												<span class="strong wrap">${p.name}</span>
												${p.security ? html` <span class="chip chip-warn">security</span>` : ""}
											</td>
											<td class="hide-sm mono small wrap">${p.current ?? html`<span class="muted">unknown</span>`}</td>
											<td class="mono small wrap">${p.available}</td>
											<td class="hide-sm muted small wrap">${p.repo ?? ""}</td>
										</tr>`,
								)}
							</tbody>
						</table>
					</div>`
		}
	</div>`;
}

export function systemUpgradePage(input: {
	hostId: number;
	running: boolean;
	live: { output: string; total: number } | null;
	last: FinishedUpgrade | null;
}): SafeHtml {
	const output = input.live?.output ?? input.last?.output ?? "";
	const total = input.live?.total ?? output.length;
	const status = input.running
		? html`<p class="muted">Installing updates. The upgrade keeps running on the host if you leave this page.</p>`
		: input.last
			? html`<p class="${input.last.ok ? "muted" : "warn-text"}">The upgrade ${input.last.ok ? "finished" : "failed"} ${when(input.last.finishedAt)}.</p>`
			: html`<p class="muted">No upgrade ran since the controller started.</p>`;
	return html`<div class="stack" data-live="system-status">${status}</div>
		${jobOutputPanel({ key: `system:${input.hostId}`, output, total, running: input.running, back: { href: `/hosts/${input.hostId}?tab=system`, label: "Back to System" } })}`;
}

export function rebootPage(input: { hostId: number; hostName: string; csrf: string; running: number }): SafeHtml {
	return html`<section class="panel narrow stack">
		<p>
			Reboot <strong>${input.hostName}</strong> now? The host is unreachable until it is back
			up${input.running > 0 ? `, and its ${input.running} running ${input.running === 1 ? "container stops" : "containers stop"}` : ""}. Containers with a
			restart policy start again on their own, and the agent reconnects.
		</p>
		<form method="post" action="/hosts/${input.hostId}/system/reboot" class="actions">
			${csrfField(input.csrf)}
			<button class="button danger" type="submit">Reboot</button>
			<a class="button" href="/hosts/${input.hostId}?tab=system">Cancel</a>
		</form>
	</section>`;
}

export interface SystemRow {
	hostId: number;
	hostName: string;
	report: SystemReport;
}

/** Hosts with package updates or a pending reboot, for the Updates page. */
export function systemUpdatesGroup(rows: SystemRow[]): SafeHtml {
	if (rows.length === 0) return html``;
	return html`<section class="group">
		<h2 class="group-title">System packages <span class="muted">${rows.length}</span></h2>
		<div class="table-wrap">
			<table class="table">
				<thead>
					<tr>
						<th>Host</th>
						<th>Updates</th>
						<th class="hide-sm">Checked</th>
					</tr>
				</thead>
				<tbody>
					${rows.map((r) => {
						const security = countSecurity(r.report);
						return html`<tr>
							<td><a class="strong" href="/hosts/${r.hostId}?tab=system">${r.hostName}</a></td>
							<td>
								${r.report.packages.length > 0 ? `${r.report.packages.length} ${r.report.packages.length === 1 ? "package" : "packages"}` : ""}
								${security > 0 ? html` <span class="chip chip-warn">${security} security</span>` : ""}
								${r.report.rebootRequired ? html` <span class="chip chip-warn">reboot needed</span>` : ""}
							</td>
							<td class="hide-sm muted">${when(r.report.checkedAt)}</td>
						</tr>`;
					})}
				</tbody>
			</table>
		</div>
	</section>`;
}
