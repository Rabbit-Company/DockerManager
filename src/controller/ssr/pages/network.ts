import type { NetCheck } from "../../../shared/protocol.ts";
import { describePart, percent } from "../../../shared/progress.ts";
import type { Activity } from "../../activity.ts";
import type { HostNetwork, PathResult } from "../../network.ts";
import { ago } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";

export interface NetworkView {
	hosts: { id: number; name: string; online: boolean; network: HostNetwork | null }[];
	path: (from: number, to: number) => PathResult | null;
	busy: boolean;
	job: Activity | null;
	csrf: string;
}

/** Below this a direct path works, but a large transfer will take a while. */
const SLOW_MBPS = 100;

export function speed(mbps: number): string {
	return mbps >= 1000 ? `${(mbps / 1000).toFixed(mbps >= 10_000 ? 0 : 1)} Gbit/s` : `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbit/s`;
}

const ms = (value: number | null) => (value === null ? "" : `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`);

function checkRow(check: NetCheck): SafeHtml {
	return html`<li class="net-check ${check.ok ? "ok" : "bad"}" title="${check.target} | ${check.detail}">
		<span class="net-dot" aria-hidden="true"></span>
		<span class="net-name">${check.name}<span class="net-target">${check.target}</span></span>
		<span class="net-value">${check.ok ? ms(check.ms) : "Failed"}</span>
		${check.ok ? "" : html`<span class="net-detail">${check.detail}</span>`}
	</li>`;
}

function checkButton(csrf: string, hostId: number | null, label: string, busy: boolean, primary = false): SafeHtml {
	return html`<form method="post" action="/network/check" class="inline">
		<input type="hidden" name="_csrf" value="${csrf}" />
		${hostId === null ? "" : html`<input type="hidden" name="host" value="${hostId}" />`}
		<button class="button ${primary ? "primary" : "small"}" type="submit" ${busy ? "disabled" : ""}>${label}</button>
	</form>`;
}

function hostCard(host: NetworkView["hosts"][number], view: NetworkView): SafeHtml {
	const net = host.network;
	const failed = net ? [net.controller, ...net.internet].filter((check) => check && !check.ok).length : 0;
	const tone = !net ? "idle" : net.error || failed > 0 ? "bad" : "ok";
	return html`<article class="panel net-host is-${tone}">
		<header class="net-host-head">
			<span class="net-dot" aria-hidden="true"></span>
			<a class="net-host-name" href="/hosts/${host.id}">${host.name}</a>
			${checkButton(view.csrf, host.id, "Check", view.busy || !host.online)}
		</header>
		<p class="net-host-sub muted small">
			${host.online ? "Online" : "Offline"}${net ? ` | checked ${ago(net.checkedAt)}` : " | not checked yet"}
			${net && !net.error ? (failed === 0 ? " | all good" : ` | ${failed} failed`) : ""}
		</p>
		${net?.error ? html`<p class="net-error">${net.error}</p>` : ""}
		${
			net && !net.error
				? html`<h3 class="net-group">Controller</h3>
						<ul class="net-checks">
							<li class="net-check ${net.link === null ? "bad" : "ok"}" title="A message to the agent and back over its connection">
								<span class="net-dot" aria-hidden="true"></span>
								<span class="net-name">Live link<span class="net-target">the agent's connection</span></span>
								<span class="net-value">${net.link === null ? "Failed" : ms(net.link)}</span>
							</li>
							${net.controller ? checkRow(net.controller) : ""}
						</ul>
						<h3 class="net-group">Internet</h3>
						<ul class="net-checks">
							${net.internet.map(checkRow)}
						</ul>`
				: ""
		}
	</article>`;
}

function pathCell(result: PathResult | null): SafeHtml {
	if (!result) return html`<td class="net-cell none"><span>Not checked</span></td>`;
	if (!result.ok) {
		return html`<td class="net-cell bad" title="${`${result.error ?? "No answer"} | checked ${ago(result.checkedAt)}`}">
			<strong>No direct path</strong><span>Through the controller</span>
		</td>`;
	}
	const slow = result.mbps !== null && result.mbps < SLOW_MBPS;
	return html`<td
		class="net-cell ${slow ? "slow" : "good"}"
		title="${`Reached ${result.address}${result.error ? ` | ${result.error}` : ""} | checked ${ago(result.checkedAt)}`}"
	>
		<strong>${result.mbps === null ? "Reached" : speed(result.mbps)}</strong><span>${ms(result.ms)}</span>
	</td>`;
}

function pathGrid(view: NetworkView): SafeHtml {
	const hosts = view.hosts;
	if (hosts.length < 2) {
		return html`<p class="muted">Add a second host to check the paths between agents.</p>`;
	}
	return html`<div class="table-wrap net-grid-wrap">
			<table class="net-grid">
				<thead>
					<tr>
						<th scope="col" class="net-corner"><span>From</span><span>To</span></th>
						${hosts.map((host) => html`<th scope="col">${host.name}</th>`)}
					</tr>
				</thead>
				<tbody>
					${hosts.map(
						(from) =>
							html`<tr>
								<th scope="row">${from.name}</th>
								${hosts.map((to) => (from.id === to.id ? html`<td class="net-cell self" aria-label="Same host"></td>` : pathCell(view.path(from.id, to.id))))}
							</tr>`,
					)}
				</tbody>
			</table>
		</div>
		<ul class="net-legend">
			<li><span class="net-swatch good"></span>Direct</li>
			<li><span class="net-swatch slow"></span>Direct, under ${SLOW_MBPS} Mbit/s</li>
			<li><span class="net-swatch bad"></span>No direct path: transfers go through the controller</li>
			<li><span class="net-swatch none"></span>Not checked</li>
		</ul>`;
}

function runPanel(view: NetworkView): SafeHtml {
	const job = view.busy ? view.job : null;
	const share = percent(job?.progress ?? null);
	return html`<section class="panel net-run" data-live="network-run">
		<div class="net-run-text">
			<h2>Connectivity</h2>
			<p class="muted">
				How each agent reaches the controller, the internet and the other agents. Transfers between hosts go directly along the paths below, or through the
				controller where there is none. Speeds are measured in the direction of the transfer over 5 seconds, leaving out the first while the connection speeds
				up.
			</p>
		</div>
		${checkButton(view.csrf, null, view.busy ? "Checking..." : "Run all checks", view.busy, true)}
		${
			job
				? html`<div class="net-run-progress">
						${share === null ? html`<progress class="job-progress-bar" max="100"></progress>` : html`<progress class="job-progress-bar" max="100" value="${share}"></progress>`}
						<span class="muted small">${describePart(job.progress) || job.step || "Starting"}</span>
					</div>`
				: ""
		}
	</section>`;
}

export function networkPage(view: NetworkView): SafeHtml {
	return html`${runPanel(view)}
		<h2 class="section-title">Agents</h2>
		<div class="net-hosts" data-live="network-hosts">
			${view.hosts.length > 0 ? view.hosts.map((host) => hostCard(host, view)) : html`<p class="muted">No hosts have joined yet.</p>`}
		</div>
		<h2 class="section-title">Between agents</h2>
		<section class="panel net-paths" data-live="network-paths">${pathGrid(view)}</section>`;
}
