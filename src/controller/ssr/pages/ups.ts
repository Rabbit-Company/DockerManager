import { NUT_PORT } from "../../../shared/nut.ts";
import { DEFAULT_UPS_POLICY, type PowerState, type UpsPolicy, type UpsReading } from "../../../shared/ups.ts";
import type { HostPower, UpsDevice } from "../../db/ups.ts";
import type { UpsStatus } from "../../ups.ts";
import type { Range } from "../../db/metrics.ts";
import type { UpsOutage } from "../../db/ups-history.ts";
import { ago, dateTime } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { rangeRow } from "./metrics.ts";

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

export interface UpsForm {
	name: string;
	address: string;
	port: string;
	ups: string;
	username: string;
	password: string;
}

export const EMPTY_UPS_FORM: UpsForm = { name: "", address: "", port: String(NUT_PORT), ups: "", username: "", password: "" };

function timeLeft(seconds: number | null): string {
	if (seconds === null) return "unknown";
	return seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}

/** On line power, on battery or low, as a badge. */
export function powerBadge(r: UpsReading | null, error: string | null): SafeHtml {
	if (error && !r) return html`<span class="badge badge-idle">no reading</span>`;
	if (!r) return html`<span class="badge badge-idle">waiting</span>`;
	if (r.forcedShutdown) return html`<span class="badge badge-bad">forced shutdown</span>`;
	if (r.onBattery) return html`<span class="badge badge-${r.lowBattery ? "bad" : "warn"}">on battery${r.lowBattery ? ", low" : ""}</span>`;
	return html`<span class="badge badge-ok">on line power</span>`;
}

function battery(r: UpsReading | null): string {
	if (!r) return "unknown";
	return `${r.charge === null ? "unknown" : `${r.charge}%`}, ${timeLeft(r.runtimeSeconds)} left`;
}

function upsFields(form: UpsForm, editing: boolean): SafeHtml {
	return html`<label>Name <input name="name" required maxlength="64" value="${form.name}" placeholder="Rack UPS" /></label>
		<label
			>NUT server address
			<input name="address" required maxlength="253" value="${form.address}" placeholder="10.0.0.5" autocomplete="off" />
		</label>
		<label>Port <input name="port" type="number" min="1" max="65535" required value="${form.port}" /></label>
		<label
			>UPS name on the server
			<input name="ups" maxlength="64" value="${form.ups}" placeholder="${editing ? "" : "Leave empty to take the first one"}" autocomplete="off" />
		</label>
		<label>Username <input name="username" maxlength="128" value="${form.username}" autocomplete="off" /></label>
		<label
			>Password
			<input
				name="password"
				type="password"
				maxlength="128"
				value=""
				autocomplete="new-password"
				placeholder="${editing ? "Leave empty to keep the saved one" : ""}"
			/>
		</label>
		<p class="muted small">
			A username and password are only needed when the NUT server asks for them to read the UPS. They are stored encrypted and sent to the hosts the UPS powers.
		</p>`;
}

export function upsListPage(input: {
	csrf: string;
	admin: boolean;
	devices: { device: UpsDevice; status: UpsStatus | null; hosts: string[] }[];
	form: UpsForm;
	error?: string | null;
}): SafeHtml {
	return html`<div class="stack">
		<section class="panel stack">
			<h2>UPS</h2>
			<p class="muted">
				Each UPS is read from a NUT server on port ${NUT_PORT}, such as a UniFi UPS or a NUT server on one of your hosts. Pick the UPS that powers a host on
				that host's Settings tab: its agent then reads the UPS itself and shuts the host down on battery, even while this controller is down.
			</p>
			${
				input.devices.length === 0
					? html`<p class="muted">No UPS yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>UPS</th>
										<th>State</th>
										<th>Battery</th>
										<th>Load</th>
										<th>Powers</th>
										${input.admin ? html`<th></th>` : ""}
									</tr>
								</thead>
								<tbody>
									${input.devices.map(({ device, status, hosts }) => {
										const r = status?.reading ?? null;
										return html`<tr>
											<td>
												<strong><a href="/ups/${device.id}">${device.name}</a></strong>
												<div class="muted small mono">${device.source.ups}@${device.source.address}:${device.source.port}</div>
												${r?.model ? html`<div class="muted small">${r.model}</div>` : ""}
											</td>
											<td>${powerBadge(r, status?.error ?? null)}${status?.error ? html`<div class="muted small">${status.error}</div>` : ""}</td>
											<td>${battery(r)}</td>
											<td>${r?.load === null || !r ? "unknown" : `${r.load}%`}</td>
											<td>${hosts.length === 0 ? html`<span class="muted">no hosts</span>` : hosts.join(", ")}</td>
											${input.admin ? html`<td><a class="button small" href="/ups/${device.id}/edit">Edit</a></td>` : ""}
										</tr>`;
									})}
								</tbody>
							</table>
						</div>`
			}
		</section>
		${
			input.admin
				? html`<section class="panel narrow stack">
						<h2>Add a UPS</h2>
						${input.error ? html`<p class="flash flash-error" role="alert">${input.error}</p>` : ""}
						<form method="post" action="/ups" class="stack">
							${csrfField(input.csrf)} ${upsFields(input.form, false)}
							<div><button class="button primary" type="submit">Add UPS</button></div>
						</form>
					</section>`
				: ""
		}
	</div>`;
}

export function upsEditPage(input: { csrf: string; device: UpsDevice; form: UpsForm; hosts: string[]; error?: string | null }): SafeHtml {
	return html`<div class="stack">
		<section class="panel narrow stack">
			<h2>Edit ${input.device.name}</h2>
			${input.error ? html`<p class="flash flash-error" role="alert">${input.error}</p>` : ""}
			<form method="post" action="/ups/${input.device.id}" class="stack">
				${csrfField(input.csrf)} ${upsFields(input.form, true)}
				<div class="actions">
					<button class="button primary" type="submit">Save</button>
					<a class="button" href="/ups/${input.device.id}">Cancel</a>
				</div>
			</form>
		</section>
		<section class="panel narrow stack danger-zone">
			<h2>Remove UPS</h2>
			<p class="muted">
				${
					input.hosts.length === 0
						? "No host uses it."
						: `${input.hosts.join(", ")} ${input.hosts.length === 1 ? "stops" : "stop"} watching it and will no longer shut down on battery.`
				}
			</p>
			<form method="post" action="/ups/${input.device.id}/delete">
				${csrfField(input.csrf)}
				<button class="button danger" type="submit">Remove UPS</button>
			</form>
		</section>
	</div>`;
}

/** Host Settings: which UPS powers the host and when it shuts down, with what its agent sees. */
export function powerPanel(input: {
	hostId: number;
	csrf: string;
	admin: boolean;
	devices: UpsDevice[];
	power: HostPower | null;
	state: PowerState | null;
}): SafeHtml {
	const policy: UpsPolicy = input.power?.policy ?? DEFAULT_UPS_POLICY;
	const s = input.state;
	const seen = s
		? html`<dl class="facts">
					<div>
						<dt>The host sees</dt>
						<dd>${powerBadge(s.reading, s.error)} ${s.reading ? battery(s.reading) : ""}</dd>
					</div>
					${
						s.error
							? html`<div>
									<dt>Problem</dt>
									<dd class="warn-text">${s.error}</dd>
								</div>`
							: ""
					}
				</dl>
				${
					s.shutdownAt
						? html`<p class="warn-text" role="alert">
								<strong>This host shuts down at ${dateTime(s.shutdownAt).split(" ").slice(1).join(" ")} unless the power comes back.</strong>
							</p>`
						: ""
				}`
		: input.power
			? html`<p class="muted small">The agent has not reported the UPS yet. Agents older than this controller cannot watch one.</p>`
			: "";
	if (!input.admin)
		return html`<section class="panel narrow stack">
			<h2>Power</h2>
			<p>${input.power ? `On UPS ${input.devices.find((d) => d.id === input.power!.deviceId)?.name ?? "?"}.` : "No UPS powers this host."}</p>
			${seen}
		</section>`;
	if (input.devices.length === 0)
		return html`<section class="panel narrow stack">
			<h2>Power</h2>
			<p class="muted">To shut this host down cleanly on battery, <a href="/ups">add the UPS</a> that powers it first.</p>
		</section>`;
	return html`<section class="panel narrow stack">
		<h2>Power</h2>
		${seen}
		<form method="post" action="/hosts/${input.hostId}/power" class="stack">
			${csrfField(input.csrf)}
			<label
				>UPS that powers this host
				<select name="device">
					<option value="">None</option>
					${input.devices.map((d) => html`<option value="${d.id}" ${input.power?.deviceId === d.id ? "selected" : ""}>${d.name}</option>`)}
				</select>
			</label>
			<p class="muted small">On battery, shut down at whichever comes first. 0 turns a limit off.</p>
			<label>Battery charge at or below (%) <input name="charge" type="number" min="0" max="95" required value="${policy.chargePercent}" /></label>
			<label>Runtime left at or below (minutes) <input name="runtime" type="number" min="0" max="240" required value="${policy.runtimeMinutes}" /></label>
			<label>On battery for (minutes) <input name="battery" type="number" min="0" max="1440" required value="${policy.batteryMinutes}" /></label>
			<p class="muted small">
				The UPS server's low battery or forced shutdown always counts. The host waits 30 seconds in case the power comes back, then turns off. Give hosts that
				others depend on, such as a NAS, lower limits so they go last. To power back on by itself, set the BIOS to turn on after a power loss.
			</p>
			<div><button class="button primary" type="submit">Save power</button></div>
		</form>
	</section>`;
}

function duration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return "under a minute";
	if (minutes < 90) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return `${hours} h ${minutes % 60} min`;
}

function outageRows(outages: UpsOutage[], now: number): SafeHtml {
	if (outages.length === 0) return html`<p class="muted">No power cuts recorded yet.</p>`;
	return html`<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th>Started</th>
					<th>Lasted</th>
					<th>Lowest charge</th>
					<th>Least runtime left</th>
					<th>Hosts shut down</th>
				</tr>
			</thead>
			<tbody>
				${outages.map((o) => {
					const end = o.endedMs ?? (o.lastMs < now - 120_000 ? o.lastMs : null);
					return html`<tr>
						<td class="nowrap">${dateTime(o.startedMs, false)}</td>
						<td class="nowrap">
							${
								o.endedMs === null && end === null
									? html`<span class="badge badge-warn">on battery now</span> ${duration(now - o.startedMs)}`
									: o.endedMs === null
										? html`at least ${duration(end! - o.startedMs)}
												<div class="muted small">The controller stopped seeing the UPS then.</div>`
										: duration(o.endedMs - o.startedMs)
							}
						</td>
						<td>${o.minCharge === null ? "unknown" : `${Math.round(o.minCharge)}%`}</td>
						<td>${timeLeft(o.minRuntime)}</td>
						<td>${o.shutdowns.length === 0 ? html`<span class="muted">none</span>` : o.shutdowns.join(", ")}</td>
					</tr>`;
				})}
			</tbody>
		</table>
	</div>`;
}

const UPS_CHARTS = [
	{ key: "charge", title: "Battery charge" },
	{ key: "runtime", title: "Runtime left" },
	{ key: "load", title: "Load" },
] as const;

/** One UPS: its state now, charts of charge, runtime and load, power cuts and how the battery holds up. */
export function upsDetailPage(input: {
	device: UpsDevice;
	status: UpsStatus | null;
	hosts: string[];
	range: Range;
	outages: UpsOutage[];
	hint: { dropPercent: number; since: number } | null;
	admin: boolean;
	now?: number;
}): SafeHtml {
	const { device, status } = input;
	const r = status?.reading ?? null;
	const now = input.now ?? Date.now();
	const hint = input.hint;
	return html`<div class="stack">
		<section class="panel stack">
			<div class="actions">
				<h2>${device.name}</h2>
				${input.admin ? html`<a class="button small push-end" href="/ups/${device.id}/edit">Edit</a>` : ""}
			</div>
			<dl class="facts">
				<div>
					<dt>State</dt>
					<dd>${powerBadge(r, status?.error ?? null)}${status?.error ? html` <span class="muted small">${status.error}</span>` : ""}</dd>
				</div>
				<div>
					<dt>Battery</dt>
					<dd>${battery(r)}</dd>
				</div>
				<div>
					<dt>Load</dt>
					<dd>${r?.load === null || !r ? "unknown" : `${r.load}%`}</dd>
				</div>
				<div>
					<dt>Model</dt>
					<dd>${r?.model ?? "unknown"}</dd>
				</div>
				<div>
					<dt>NUT server</dt>
					<dd class="mono">${device.source.ups}@${device.source.address}:${device.source.port}</dd>
				</div>
				<div>
					<dt>Powers</dt>
					<dd>${input.hosts.length === 0 ? html`<span class="muted">no hosts</span>` : input.hosts.join(", ")}</dd>
				</div>
			</dl>
			${
				hint && hint.dropPercent >= 20
					? html`<p class="warn-text">
							At full charge and the same load, the UPS now expects about ${hint.dropPercent}% less runtime than in its first weeks here (since
							${dateTime(hint.since * 1000).slice(0, 10)}). The battery may be wearing out; most last 3 to 5 years.
						</p>`
					: hint
						? html`<p class="muted small">
								The battery holds up: at full charge the UPS expects ${hint.dropPercent <= 0 ? "as much" : `${hint.dropPercent}% less`} runtime than in its
								first weeks here, at the same load.
							</p>`
						: ""
			}
		</section>
		<section class="panel charts" data-ups-charts data-ups="${device.id}" data-range="${input.range}">
			<div class="charts-head">
				<h2>History</h2>
				<div class="charts-tools">${rangeRow(`/ups/${device.id}`, input.range)}</div>
			</div>
			<p class="charts-hint muted small">Shaded: on battery. Drag across a chart to zoom in, double click to reset.</p>
			<div class="chart-grid">
				${UPS_CHARTS.map(
					(c) =>
						html`<figure class="chart" data-chart="${c.key}">
							<figcaption><span class="chart-title">${c.title}</span></figcaption>
							<div class="chart-plot" data-chart-plot><p class="chart-empty muted">Loading...</p></div>
						</figure>`,
				)}
			</div>
		</section>
		<section class="panel stack">
			<h2>Power cuts</h2>
			${outageRows(input.outages, now)}
			<p class="muted small">As the controller saw them, reading the UPS every 10 seconds. Cuts while the controller was down are missing.</p>
		</section>
	</div>`;
}

/** The dashboard's line per UPS, loud while one runs on battery. */
export function upsStrip(list: { id: number; name: string; status: UpsStatus | null }[]): SafeHtml {
	if (list.length === 0) return html``;
	const onBattery = list.some((u) => u.status?.reading?.onBattery);
	return html`<section class="panel ups-strip${onBattery ? " ups-strip-alert" : ""}">
		<h2><a href="/ups">UPS</a></h2>
		<ul class="ups-list">
			${list.map((u) => {
				const r = u.status?.reading ?? null;
				return html`<li>
					<a href="/ups/${u.id}"><strong>${u.name}</strong></a> ${powerBadge(r, u.status?.error ?? null)}
					<span class="muted">${r ? battery(r) : (u.status?.error ?? "")}</span>
					${r?.onBattery && u.status?.onBatterySince ? html`<span class="muted small">since ${ago(u.status.onBatterySince)}</span>` : ""}
				</li>`;
			})}
		</ul>
	</section>`;
}
