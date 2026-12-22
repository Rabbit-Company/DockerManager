import { SPINDOWN_MINUTES, type BlockDisk, type DormantArray, type MdArray } from "../../../shared/protocol.ts";
import {
	defaultMountPoint,
	diskOfMember,
	levelInfo,
	LEVELS,
	usableBytes,
	wastedBytes,
	type ArrayFilesystem,
	type CreateArrayParams,
	type RaidLevel,
} from "../../../shared/raid.ts";
import { bytes, rate } from "../../../shared/units.ts";
import type { FinishedDiskJob } from "../../disks.ts";
import { ago } from "../format.ts";
import { html, type SafeHtml } from "../html.ts";
import { jobOutputPanel } from "./jobs.ts";

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

function codeField(): SafeHtml {
	return html`<label
		>Code from your authenticator app
		<input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9 ]{6,7}" />
	</label>`;
}

function errorBox(error: string | null | undefined): SafeHtml {
	return error ? html`<p class="flash flash-error" role="alert">${error}</p>` : html``;
}

/** "Samsung SSD 870 EVO 1TB, S6PNNX0T, 932 GB, SATA SSD" */
export function diskLine(disk: BlockDisk): string {
	const kind = disk.transport === "nvme" ? "NVMe" : `${disk.transport?.toUpperCase() ?? ""} ${disk.rotational ? "HDD" : "SSD"}`.trim();
	return [disk.model ?? "unknown model", disk.serial, bytes(disk.sizeBytes), kind].filter(Boolean).join(", ");
}

/** The last characters of a disk's serial a person types to confirm it, or its device name when it has no serial. */
export function serialHint(disk: Pick<BlockDisk, "serial" | "name">): string {
	return disk.serial ? disk.serial.slice(-4) : disk.name;
}

export interface ArrayForm {
	name: string;
	level: RaidLevel;
	filesystem: ArrayFilesystem;
	mountPoint: string;
	disks: string[];
}

export const EMPTY_FORM: ArrayForm = { name: "", level: "raid1", filesystem: "ext4", mountPoint: "", disks: [] };

export function newArrayPage(input: { hostId: number; csrf: string; free: BlockDisk[]; xfs: boolean; form: ArrayForm; error?: string | null }): SafeHtml {
	const f = input.form;
	return html`<form method="post" action="/hosts/${input.hostId}/disks/review" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)}
		<section class="panel stack">
			<h2>Disks</h2>
			<p class="muted">
				Only free disks are listed: no partitions, no filesystem, not part of an array and not mounted. Everything on the picked disks is erased.
			</p>
			${
				input.free.length === 0
					? html`<p class="muted">No free disks on this host.</p>`
					: html`<fieldset class="kinds">
							<legend>Disks for the array</legend>
							${input.free.map(
								(disk) =>
									html`<label class="kind-option"
										><input type="checkbox" name="disk" value="${disk.name}" ${f.disks.includes(disk.name) ? "checked" : ""} /><span
											><strong>${disk.path}</strong
											><small>${diskLine(disk)}</small>${disk.removable ? html`<small class="warn-text">Removable</small>` : ""}</span
										></label
									>`,
							)}
						</fieldset>`
			}
		</section>
		<section class="panel stack">
			<h2>Level</h2>
			<fieldset class="kinds">
				<legend>RAID level</legend>
				${LEVELS.map(
					(l) =>
						html`<label class="kind-option"
							><input type="radio" name="level" value="${l.level}" ${l.level === f.level ? "checked" : ""} /><span
								><strong>${l.label}</strong><small>${l.summary}</small
								><small>Needs ${l.minDisks} or more disks. Survives the loss of ${l.survives}.</small></span
							></label
						>`,
				)}
			</fieldset>
		</section>
		<section class="panel stack">
			<h2>Filesystem and place</h2>
			<div class="field-row">
				<label
					>Name
					<input name="name" value="${f.name}" required maxlength="24" pattern="[a-z0-9][a-z0-9_-]*" placeholder="tank" autocomplete="off" />
					<small>Lowercase letters, digits, dashes and underscores. The array becomes /dev/md/name.</small>
				</label>
				<label
					>Mount point
					<input name="mount_point" value="${f.mountPoint}" placeholder="/srv/name" autocomplete="off" />
					<small>An empty or new folder. Leave empty for /srv/ followed by the name.</small>
				</label>
			</div>
			<fieldset class="kinds">
				<legend>Filesystem</legend>
				<label class="kind-option"
					><input type="radio" name="filesystem" value="ext4" ${f.filesystem === "ext4" ? "checked" : ""} /><span
						><strong>ext4</strong><small>The Linux default. Can be shrunk later.</small></span
					></label
				>
				<label class="kind-option"
					><input type="radio" name="filesystem" value="xfs" ${f.filesystem === "xfs" ? "checked" : ""} ${input.xfs ? "" : "disabled"} /><span
						><strong>XFS</strong
						><small>${input.xfs ? "Fast with large files and many disks. Can grow, never shrink." : "Install xfsprogs on the host to use XFS."}</small></span
					></label
				>
			</fieldset>
		</section>
		<div class="actions">
			<button class="button primary" type="submit" ${input.free.length < 2 ? "disabled" : ""}>Review</button>
			<a class="button" href="/hosts/${input.hostId}?tab=storage">Cancel</a>
		</div>
	</form>`;
}

function summaryRow(label: string, value: SafeHtml | string): SafeHtml {
	return html`<div>
		<dt>${label}</dt>
		<dd>${value}</dd>
	</div>`;
}

/** The last step: what will happen, which disks are erased, and the confirmations. */
export function reviewArrayPage(input: { hostId: number; csrf: string; params: CreateArrayParams; disks: BlockDisk[]; error?: string | null }): SafeHtml {
	const p = input.params;
	const info = levelInfo(p.level)!;
	const sizes = input.disks.map((d) => d.sizeBytes);
	const wasted = wastedBytes(sizes);
	return html`<form method="post" action="/hosts/${input.hostId}/disks/create" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)}
		<input type="hidden" name="name" value="${p.name}" />
		<input type="hidden" name="level" value="${p.level}" />
		<input type="hidden" name="filesystem" value="${p.filesystem}" />
		<input type="hidden" name="mount_point" value="${p.mountPoint}" />
		${input.disks.map((d) => html`<input type="hidden" name="disk" value="${d.name}" />`)}
		<section class="panel stack">
			<h2>The new array</h2>
			<dl class="facts">
				${summaryRow("Name", html`<span class="mono">/dev/md/${p.name}</span>`)} ${summaryRow("Level", info.label)}
				${summaryRow("Usable space", `about ${bytes(usableBytes(p.level, sizes))} before the filesystem`)} ${summaryRow("Survives the loss of", info.survives)}
				${summaryRow("Filesystem", p.filesystem === "xfs" ? "XFS" : "ext4")} ${summaryRow("Mounted at", html`<span class="mono">${p.mountPoint}</span>`)}
			</dl>
			${wasted > 0 ? html`<p class="warn-text">The disks differ in size. Each counts as the smallest one, so ${bytes(wasted)} in total stays unused.</p>` : ""}
			${p.level === "raid0" ? html`<p class="warn-text">RAID 0 has no redundancy: when any one disk fails, everything on the array is lost.</p>` : ""}
			<p class="muted small">
				The first sync runs in the background after the array is made and can take hours on large disks. The array can be used meanwhile, a little slower.
			</p>
		</section>
		<section class="panel stack danger-zone">
			<h2>These disks will be erased</h2>
			<p>Everything on them is lost. To confirm, type the last four characters of each serial number, as printed on the disk's label.</p>
			<div class="table-wrap">
				<table class="table">
					<thead>
						<tr>
							<th>Disk</th>
							<th>Serial</th>
							<th>Confirm</th>
						</tr>
					</thead>
					<tbody>
						${input.disks.map(
							(d) =>
								html`<tr>
									<td>
										<strong>${d.path}</strong>
										<div class="muted small">${diskLine(d)}</div>
										${d.byId ? html`<div class="muted small mono">${d.byId}</div>` : ""}
									</td>
									<td class="mono">${d.serial ?? "none"}</td>
									<td>
										<label
											><span class="visually-hidden">${d.serial ? `Last four characters of the serial of ${d.path}` : `Type ${d.name}`}</span>
											<input
												name="confirm_${d.name}"
												required
												autocomplete="off"
												maxlength="32"
												placeholder="${d.serial ? "last 4 of serial" : d.name}"
												class="mono"
										/></label>
									</td>
								</tr>`,
						)}
					</tbody>
				</table>
			</div>
			${codeField()}
		</section>
		<div class="actions">
			<button class="button danger" type="submit">Erase ${input.disks.length} disks and create the array</button>
			<a class="button" href="/hosts/${input.hostId}/disks/new">Start over</a>
		</div>
	</form>`;
}

export function deleteArrayPage(input: { hostId: number; csrf: string; array: MdArray; error?: string | null }): SafeHtml {
	const a = input.array;
	const device = a.device.slice(5);
	const typed = a.name ?? device;
	return html`<form method="post" action="/hosts/${input.hostId}/disks/arrays/${device}/delete" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)} ${a.members.map((m) => html`<input type="hidden" name="member" value="${m}" />`)}
		<section class="panel stack danger-zone">
			<h2>Delete ${a.name ? html`${a.name} (<span class="mono">${a.device}</span>)` : html`<span class="mono">${a.device}</span>`}</h2>
			<dl class="facts">
				${summaryRow("Level", a.level)} ${summaryRow("Size", typeof a.sizeBytes === "number" ? bytes(a.sizeBytes) : "unknown")}
				${summaryRow("Members", a.members.join(", "))} ${summaryRow("Mounted at", (a.mounts ?? []).join(", ") || "not mounted")}
			</dl>
			<p>
				The array is unmounted, stopped and wiped, its lines are removed from /etc/fstab and mdadm.conf, and its disks become free.
				<strong>Everything on it is lost.</strong> Stop containers that use it first, or the unmount fails and nothing changes.
			</p>
			<label
				><span>Type <span class="mono">${typed}</span> to confirm</span>
				<input name="confirm" required autocomplete="off" class="mono" />
			</label>
			${codeField()}
		</section>
		<div class="actions">
			<button class="button danger" type="submit">Delete the array</button>
			<a class="button" href="/hosts/${input.hostId}?tab=storage">Cancel</a>
		</div>
	</form>`;
}

export function diskJobPage(input: {
	hostId: number;
	running: boolean;
	title: string | null;
	live: { output: string; total: number } | null;
	last: FinishedDiskJob | null;
}): SafeHtml {
	const output = input.live?.output ?? input.last?.output ?? "";
	const total = input.live?.total ?? output.length;
	const status = input.running
		? html`<p class="muted">${input.title ?? "A disk operation"} runs. It keeps running on the host if you leave this page.</p>`
		: input.last
			? html`<p class="${input.last.ok ? "muted" : "warn-text"}">
					${input.last.title} ${input.last.ok ? "finished" : "failed"} ${ago(input.last.finishedAt)}.
				</p>`
			: html`<p class="muted">No disk operation ran since the controller started.</p>`;
	return html`<div class="stack" data-live="disks-status">${status}</div>
		${jobOutputPanel({ key: `disks:${input.hostId}`, output, total, running: input.running, back: { href: `/hosts/${input.hostId}?tab=storage`, label: "Back to Storage" } })}`;
}

/** The host Settings panel that allows disk changes from RabbitHop. */
export function diskManagementPanel(input: { hostId: number; csrf: string; on: boolean }): SafeHtml {
	return html`<section class="panel narrow stack">
		<h2>Disk management</h2>
		<p class="muted">
			Lets RabbitHop create and delete RAID arrays on this host, on the Storage tab. Only free disks can be used, never the disk the system runs from, and every
			change asks for the serial numbers of the disks and a code from your authenticator app.
		</p>
		<form method="post" action="/hosts/${input.hostId}/disks/management" class="stack">
			${csrfField(input.csrf)}
			${
				input.on
					? html`<p><span class="badge badge-ok">on</span></p>
							<input type="hidden" name="on" value="0" />
							<div><button class="button" type="submit">Turn off</button></div>`
					: html`<input type="hidden" name="on" value="1" />
							${codeField()}
							<div><button class="button" type="submit">Turn on</button></div>`
			}
		</form>
	</section>`;
}

const SPINDOWN_WORDS: Record<number, string> = { 0: "Never (leave as is)", 10: "10 minutes", 20: "20 minutes", 30: "30 minutes", 60: "1 hour", 120: "2 hours" };

/** Host Settings: scheduled SMART self-tests and hard-drive spin-down. */
export function driveCarePanel(input: { hostId: number; csrf: string; smartTests: boolean; spindownMinutes: number }): SafeHtml {
	return html`<section class="panel narrow stack">
		<h2>Drive care</h2>
		<form method="post" action="/hosts/${input.hostId}/disks/care" class="stack">
			${csrfField(input.csrf)}
			<label class="check"
				><input type="checkbox" name="smart_tests" value="1" ${input.smartTests ? "checked" : ""} /> Run SMART self-tests: short every week, long every 4
				weeks</label
			>
			<p class="muted small">
				Tests start between 1 and 5 at night and never while a RAID array rebuilds or checks. A long test reads the whole disk and can take hours on a large
				one; the drive keeps working meanwhile. A failed test raises the Drive self-test failed alert.
			</p>
			<label
				>Spin hard drives down after
				<select name="spindown">
					${SPINDOWN_MINUTES.map((m) => html`<option value="${m}" ${m === input.spindownMinutes ? "selected" : ""}>${SPINDOWN_WORDS[m]}</option>`)}
				</select>
			</label>
			<p class="muted small">
				Sets the drive's own idle timer with hdparm, so install hdparm on the host. Only spinning SATA and SAS drives, not SSDs or USB disks. Anything that
				touches the disks wakes them, such as Docker data or logs on the array. Some drives, like many WD Red, ignore the timer.
			</p>
			<div><button class="button" type="submit">Save drive care</button></div>
		</form>
	</section>`;
}

/** The default mount point for a form without one. */
export function mountPointOf(form: ArrayForm): string {
	return form.mountPoint.trim() === "" ? defaultMountPoint(form.name) : form.mountPoint.trim().replace(/\/+$/, "");
}

/** "about 2 h 5 min", for time left on a rebuild. */
export function timeLeft(seconds: number): string {
	if (seconds < 90) return "about a minute";
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `about ${minutes} min`;
	const hours = Math.floor(minutes / 60);
	if (hours < 48) return `about ${hours} h ${minutes % 60} min`;
	return `about ${Math.round(hours / 24)} days`;
}

const SYNC_WORDS: Record<string, string> = { resync: "syncing", recover: "rebuilding", check: "checking", repair: "repairing", reshape: "reshaping" };

/** What the array is busy with, such as "rebuilding 42%, about 1 h 20 min left at 180 MB/s". */
export function syncText(array: MdArray): string | null {
	if (!array.syncAction || array.syncAction === "idle") return null;
	const parts = [`${SYNC_WORDS[array.syncAction] ?? array.syncAction}${typeof array.progress === "number" ? ` ${Math.floor(array.progress * 100)}%` : ""}`];
	if (typeof array.secondsLeft === "number") parts.push(`${timeLeft(array.secondsLeft)} left`);
	if (typeof array.speedBytes === "number" && array.speedBytes > 0) parts.push(`at ${rate(array.speedBytes)}`);
	return parts.join(", ");
}

/** A member's role in plain words. */
export function memberRole(state: string, slot: number | null): "working" | "faulty" | "spare" | "rebuilding" | string {
	if (state.includes("faulty")) return "faulty";
	if (state.includes("in_sync")) return "working";
	/** The kernel calls a member that is being filled a spare, but gives it a slot already. */
	if (state.includes("replacement") || (state.includes("spare") && slot !== null)) return "rebuilding";
	if (state.includes("spare") || slot === null) return "spare";
	return state || "unknown";
}

const ROLE_TONE: Record<string, string> = { working: "ok", faulty: "bad", spare: "idle", rebuilding: "warn" };

function lastCheckText(array: MdArray): string {
	const last = array.lastCheck;
	if (!last) return "not seen yet";
	const mismatches = last.mismatches === null ? "" : last.mismatches === 0 ? ", no mismatches" : `, ${last.mismatches} mismatched blocks`;
	return `${ago(last.at)}${mismatches}`;
}

/** One array with its members and what can be done to them. */
export function arrayPage(input: { hostId: number; csrf: string; array: MdArray; disks: BlockDisk[]; free: number; manage: boolean }): SafeHtml {
	const a = input.array;
	const md = a.device.slice(5);
	const redundant = a.level !== "raid0" && a.level !== "linear";
	const names = input.disks.map((d) => d.name);
	const states = a.memberStates && a.memberStates.length > 0 ? a.memberStates : a.members.map((name) => ({ name, state: "in_sync", slot: 0 }));
	const missing = a.degraded ?? 0;
	const busy = syncText(a);
	const base = `/hosts/${input.hostId}/disks/arrays/${md}`;
	const canChange = input.manage && redundant;
	return html`<div class="stack">
		<section class="panel stack">
			<div class="logs-head">
				<h2>${a.name ? html`${a.name} <span class="muted mono">${a.device}</span>` : html`<span class="mono">${a.device}</span>`}</h2>
				${input.manage && !a.system ? html`<a class="button small danger" href="${base}/delete">Delete</a>` : ""}
			</div>
			<dl class="facts">
				${summaryRow("Level", a.level)} ${summaryRow("Size", typeof a.sizeBytes === "number" ? bytes(a.sizeBytes) : "unknown")}
				${summaryRow("State", `${a.raidDisks === null ? "" : `${a.raidDisks - missing} of ${a.raidDisks} members, `}${a.state}${busy ? `, ${busy}` : ""}`)}
				${summaryRow("Mounted at", (a.mounts ?? []).join(", ") || "not mounted")} ${redundant ? summaryRow("Last check", lastCheckText(a)) : ""}
			</dl>
			${a.system ? html`<p class="muted small">This array holds the running system, so it cannot be deleted here.</p>` : ""}
			${(() => {
				const candidate = importCandidates([a], []).at(0);
				if (!candidate) return "";
				return html`<p class="warn-text">
					This array would not come back after a reboot: ${candidate.missing.join(", ")}.
					${input.manage ? html`<a href="/hosts/${input.hostId}/disks/import?uuid=${encodeURIComponent(candidate.uuid)}">Import it</a> to fix that.` : ""}
				</p>`;
			})()}
			${!redundant ? html`<p class="muted small">${a.level} has no redundancy: its members cannot be replaced and there is nothing to check.</p>` : ""}
		</section>
		<section class="panel stack">
			<div class="logs-head">
				<h2>Members</h2>
				${canChange && input.free > 0 ? html`<a class="button small" href="${base}/add">${missing > 0 ? "Add a disk to rebuild" : "Add a spare"}</a>` : ""}
			</div>
			${
				missing > 0
					? html`<p class="warn-text">
							${missing} ${missing === 1 ? "member is" : "members are"} missing.
							${canChange ? (input.free > 0 ? "Add a free disk to rebuild the array." : "Connect a free disk to rebuild the array.") : ""}
						</p>`
					: ""
			}
			<div class="table-wrap">
				<table class="table">
					<thead>
						<tr>
							<th>Member</th>
							<th>Disk</th>
							<th>Role</th>
							${canChange ? html`<th><span class="visually-hidden">Actions</span></th>` : ""}
						</tr>
					</thead>
					<tbody>
						${states.map((m) => {
							const role = memberRole(m.state, m.slot);
							const diskName = diskOfMember(m.name, names);
							const disk = input.disks.find((d) => d.name === diskName);
							return html`<tr>
								<td class="mono">${m.name}</td>
								<td>
									${
										disk
											? html`<span class="mono">${disk.path}</span>
													<div class="muted small">${diskLine(disk)}</div>`
											: html`<span class="muted">not found</span>`
									}
								</td>
								<td><span class="badge badge-${ROLE_TONE[role] ?? "idle"}">${role}</span></td>
								${
									canChange
										? html`<td>
												<div class="actions">
													${role === "working" || role === "faulty" ? html`<a class="button small" href="${base}/replace/${m.name}">Replace</a>` : ""}
													${role === "faulty" || role === "spare" ? html`<a class="button small" href="${base}/remove/${m.name}">Remove</a>` : ""}
												</div>
											</td>`
										: ""
								}
							</tr>`;
						})}
					</tbody>
				</table>
			</div>
			${canChange && input.free === 0 ? html`<p class="muted small">There are no free disks on this host to add or to replace a member with.</p>` : ""}
		</section>
		${
			redundant && input.manage
				? html`<section class="panel stack">
						<h2>Check</h2>
						<p class="muted">
							A check reads every block of every member and counts blocks whose copies or parity do not match. It runs in the background at low priority, and
							Debian's mdadm package already runs one on the first Sunday of each month.
						</p>
						${
							a.syncAction === "check"
								? html`<form method="post" action="${base}/check" class="actions">
										${csrfField(input.csrf)}<input type="hidden" name="action" value="idle" />
										<button class="button" type="submit">Stop the check</button>
									</form>`
								: a.syncAction === "idle"
									? html`<form method="post" action="${base}/check" class="actions">
											${csrfField(input.csrf)}<input type="hidden" name="action" value="check" />
											<button class="button" type="submit">Check now</button>
										</form>`
									: html`<p class="muted small">A check can start when the ${busy ?? "running sync"} is done.</p>`
						}
					</section>`
				: ""
		}
	</div>`;
}

/** Picking the free disk that replaces a member or joins the array. */
export function pickDiskPage(input: {
	hostId: number;
	csrf: string;
	array: MdArray;
	action: "replace" | "add";
	member: string | null;
	member_state?: string;
	disks: BlockDisk[];
	tooSmall: number;
	minimum: number;
	error?: string | null;
	picked?: string | null;
}): SafeHtml {
	const a = input.array;
	const md = a.device.slice(5);
	const path =
		input.action === "replace" ? `/hosts/${input.hostId}/disks/arrays/${md}/replace/${input.member}` : `/hosts/${input.hostId}/disks/arrays/${md}/add`;
	const working = input.member_state ? memberRole(input.member_state, 0) === "working" : false;
	const explain =
		input.action === "add"
			? (a.degraded ?? 0) > 0
				? "The disk joins the array and the rebuild starts at once."
				: "The disk waits as a spare. When a member fails, the array rebuilds onto it on its own."
			: working
				? `The new disk is filled while ${input.member} keeps working, so the array stays redundant the whole time. Afterwards ${input.member} is marked faulty and can be removed.`
				: `${input.member} is taken out and the array rebuilds onto the new disk. Until the rebuild is done, the array has less redundancy.`;
	return html`<form method="post" action="${path}" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)} ${a.members.map((m) => html`<input type="hidden" name="member" value="${m}" />`)}
		<section class="panel stack">
			<h2>${input.action === "replace" ? html`Replace <span class="mono">${input.member}</span>` : "Add a disk"} in ${a.name ?? a.device}</h2>
			<p class="muted">${explain} The disk gets the same partitions as the other members, and everything on it is erased.</p>
			${
				input.disks.length === 0
					? html`<p class="muted">No free disk is large enough. It needs at least ${bytes(input.minimum)}.</p>`
					: html`<fieldset class="kinds">
							<legend>Disk</legend>
							${input.disks.map(
								(d, i) =>
									html`<label class="kind-option"
										><input type="radio" name="disk" value="${d.name}" required ${(input.picked ? input.picked === d.name : i === 0) ? "checked" : ""} /><span
											><strong>${d.path}</strong><small>${diskLine(d)}</small></span
										></label
									>`,
							)}
						</fieldset>`
			}
			${input.tooSmall > 0 ? html`<p class="muted small">${input.tooSmall} free ${input.tooSmall === 1 ? "disk is" : "disks are"} smaller than ${bytes(input.minimum)} and not listed.</p>` : ""}
		</section>
		${
			input.disks.length === 0
				? ""
				: html`<section class="panel stack danger-zone">
						<h2>The picked disk will be erased</h2>
						<label
							>Last four characters of its serial number, as printed on its label
							<input name="confirm" required autocomplete="off" maxlength="32" class="mono" />
						</label>
						${codeField()}
					</section>`
		}
		<div class="actions">
			${input.disks.length === 0 ? "" : html`<button class="button danger" type="submit">${input.action === "replace" ? "Replace" : "Add the disk"}</button>`}
			<a class="button" href="/hosts/${input.hostId}/disks/arrays/${md}">Cancel</a>
		</div>
	</form>`;
}

export function removeMemberPage(input: { hostId: number; csrf: string; array: MdArray; member: string; role: string; error?: string | null }): SafeHtml {
	const a = input.array;
	const md = a.device.slice(5);
	return html`<form method="post" action="/hosts/${input.hostId}/disks/arrays/${md}/remove/${input.member}" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)} ${a.members.map((m) => html`<input type="hidden" name="member" value="${m}" />`)}
		<section class="panel stack">
			<h2>Remove <span class="mono">${input.member}</span> from ${a.name ?? a.device}</h2>
			<p>
				The ${input.role} member is taken out of the array and its RAID signature is wiped, so its disk shows as free and can be pulled or used again.
				${input.role === "spare" ? "The array then has no spare to rebuild onto when a member fails." : ""}
			</p>
			${codeField()}
		</section>
		<div class="actions">
			<button class="button danger" type="submit">Remove</button>
			<a class="button" href="/hosts/${input.hostId}/disks/arrays/${md}">Cancel</a>
		</div>
	</form>`;
}

/** An array that can be imported: found on the disks but not running, or running without surviving a reboot. */
export interface ImportCandidate {
	uuid: string;
	name: string | null;
	level: string | null;
	devices: string[];
	/** Running as this device, or null when it is not assembled. */
	device: string | null;
	mountedAt: string | null;
	filesystem: string | null;
	/** What is missing for it to come back after a reboot. */
	missing: string[];
}

export function importCandidates(arrays: MdArray[], dormant: DormantArray[]): ImportCandidate[] {
	const out: ImportCandidate[] = dormant.map((d) => ({ ...d, device: null, mountedAt: null, filesystem: null, missing: ["not running"] }));
	for (const a of arrays) {
		if (!a.uuid || !a.persistent || a.system || (a.layers ?? []).length > 0) continue;
		const missing = [...(a.persistent.mdadmConf ? [] : ["not in mdadm.conf"]), ...(a.persistent.fstab ? [] : ["not in /etc/fstab"])];
		if ((a.mounts ?? []).length === 0 && a.filesystem) missing.push("not mounted");
		if (missing.length === 0) continue;
		out.push({
			uuid: a.uuid,
			name: a.name ?? null,
			level: a.level,
			devices: a.members,
			device: a.device,
			mountedAt: a.mounts?.[0] ?? null,
			filesystem: a.filesystem ?? null,
			missing,
		});
	}
	return out;
}

/** Listed on the Storage tab under the arrays. */
export function importPanel(hostId: number, candidates: ImportCandidate[], manage: boolean): SafeHtml {
	if (candidates.length === 0) return html``;
	return html`<section class="panel stack">
		<h2>Arrays to set up</h2>
		<p class="muted">
			These arrays are on this host's disks but would not be there, or not be mounted, after a reboot, as after the system was reinstalled. Importing assembles
			and mounts them and adds them to /etc/fstab and mdadm.conf. Nothing on them changes.
		</p>
		<div class="table-wrap">
			<table class="table">
				<thead>
					<tr>
						<th>Array</th>
						<th>Level</th>
						<th>Members</th>
						<th>Missing</th>
						${manage ? html`<th><span class="visually-hidden">Actions</span></th>` : ""}
					</tr>
				</thead>
				<tbody>
					${candidates.map(
						(c) =>
							html`<tr>
								<td>
									${c.name ?? html`<span class="mono">${c.device ?? c.uuid}</span>`}
									<div class="muted small mono">${c.device ?? "not running"}${c.mountedAt ? `, ${c.mountedAt}` : ""}</div>
								</td>
								<td>${c.level ?? "unknown"}</td>
								<td>${c.devices.join(", ") || "unknown"}</td>
								<td>${c.missing.join(", ")}</td>
								${manage ? html`<td><a class="button small" href="/hosts/${hostId}/disks/import?uuid=${encodeURIComponent(c.uuid)}">Import</a></td>` : ""}
							</tr>`,
					)}
				</tbody>
			</table>
		</div>
		${manage ? "" : html`<p class="muted small">Turn on disk management in this host's Settings to import them.</p>`}
	</section>`;
}

export function importPage(input: {
	hostId: number;
	csrf: string;
	candidate: ImportCandidate;
	mountPoint: string;
	knownAt: string | null;
	error?: string | null;
}): SafeHtml {
	const c = input.candidate;
	return html`<form method="post" action="/hosts/${input.hostId}/disks/import" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)}
		<input type="hidden" name="uuid" value="${c.uuid}" />
		<section class="panel stack">
			<h2>Import ${c.name ?? c.device ?? "array"}</h2>
			<dl class="facts">
				${summaryRow("Level", c.level ?? "unknown")} ${summaryRow("Members", c.devices.join(", ") || "unknown")}
				${summaryRow("UUID", html`<span class="mono">${c.uuid}</span>`)} ${summaryRow("Now", c.missing.join(", "))}
			</dl>
			${
				c.mountedAt
					? html`<p>
								It stays mounted at <span class="mono">${c.mountedAt}</span>. Importing adds it to /etc/fstab and mdadm.conf, so it comes back after a reboot.
							</p>
							<input type="hidden" name="mount_point" value="${c.mountedAt}" />`
					: html`${input.knownAt ? html`<p>RabbitHop mounted it at <span class="mono">${input.knownAt}</span> before.</p>` : ""}
							<label
								>Mount point
								<input name="mount_point" value="${input.mountPoint}" required autocomplete="off" />
								<small>An empty or new folder. Containers that used the array expect the same place as before.</small>
							</label>`
			}
			<p class="muted small">Nothing on the array changes. If it is not running, it is assembled from its members first.</p>
		</section>
		<div class="actions">
			<button class="button primary" type="submit">Import</button>
			<a class="button" href="/hosts/${input.hostId}?tab=storage">Cancel</a>
		</div>
	</form>`;
}
