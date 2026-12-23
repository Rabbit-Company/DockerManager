import { newestNfsVersion, NFS_VERSIONS, smbAddress, type FolderState, type NfsVersion, type SharesStatus } from "../../../shared/shares.ts";
import type { Share, ShareUser } from "../../db/shares.ts";
import { html, type SafeHtml } from "../html.ts";

function csrfField(csrf: string): SafeHtml {
	return html`<input type="hidden" name="_csrf" value="${csrf}" />`;
}

function errorBox(error: string | null | undefined): SafeHtml {
	return error ? html`<p class="flash flash-error" role="alert">${error}</p>` : html``;
}

export function fileSharingPanel(input: { hostId: number; csrf: string; on: boolean }): SafeHtml {
	return html`<section class="panel narrow stack">
		<h2>File sharing</h2>
		<p class="muted">
			Lets RabbitHop offer folders of this host over SMB and NFS, on the Shares tab. It installs nothing: install Samba and the NFS server on the host first.
			Turning it on asks for a code from your authenticator app.
		</p>
		<form method="post" action="/hosts/${input.hostId}/shares/sharing" class="stack">
			${csrfField(input.csrf)}
			${
				input.on
					? html`<p><span class="badge badge-ok">on</span></p>
							<p class="muted small">Turning it off keeps the shares on the host. Delete them on the Shares tab first to stop serving them.</p>
							<input type="hidden" name="on" value="0" />
							<div><button class="button" type="submit">Turn off</button></div>`
					: html`<input type="hidden" name="on" value="1" />
							<label
								>Code from your authenticator app
								<input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9 ]{6,7}" />
							</label>
							<div><button class="button" type="submit">Turn on</button></div>`
			}
		</form>
	</section>`;
}

const FOLDER_WORDS: Record<FolderState["state"], [string, "ok" | "warn" | "bad"]> = {
	ok: ["serving", "ok"],
	missing: ["folder made on apply", "warn"],
	"not-mounted": ["filesystem not mounted", "bad"],
};

function serviceLine(label: string, s: { installed: boolean; active: boolean }, needed: boolean, install: string): SafeHtml {
	if (!s.installed)
		return html`<div>
			<dt>${label}</dt>
			<dd>
				${needed ? html`<span class="warn-text">not installed</span>` : html`<span class="muted">not installed</span>`}
				<span class="mono small">${install}</span>
			</dd>
		</div>`;
	return html`<div>
		<dt>${label}</dt>
		<dd>
			${s.active ? html`<span class="badge badge-ok">running</span>` : html`<span class="badge badge-${needed ? "warn" : "ok"}">${needed ? "stopped" : "installed"}</span>`}
		</dd>
	</div>`;
}

export interface SharesTabInput {
	hostId: number;
	csrf: string;
	on: boolean;
	admin: boolean;
	shares: Share[];
	users: ShareUser[];
	status: SharesStatus | null;
	statusError: string | null;
	/** True when the host has another setup than the stored one. */
	stale: boolean;
	/** Ports the host firewall drops, such as "445 for SMB". */
	blocked: string[];
	server: string;
	nfsVersions: NfsVersion[];
}

export function sharesTab(input: SharesTabInput): SafeHtml {
	if (!input.on)
		return html`<section class="panel narrow stack">
			<h2>Shares</h2>
			<p class="muted">
				Offer folders of this host to other computers over SMB (Windows, macOS, Linux) and NFS (Linux). File sharing is off for this host;
				${input.admin ? html`turn it on in the <a href="/hosts/${input.hostId}?tab=settings">Settings</a> tab.` : "an admin can turn it on."}
			</p>
		</section>`;
	const s = input.status;
	const folder = new Map((s?.folders ?? []).map((f) => [f.name, f.state]));
	const owned = new Map((s?.folders ?? []).map((f) => [f.name, f.ownedBy ?? null]));
	const anySmb = input.shares.some((x) => x.smb);
	const anyNfs = input.shares.some((x) => x.nfs);
	const userShares = (name: string) => input.shares.filter((x) => x.smb?.some((a) => a.user === name)).map((x) => x.name);
	return html`<div class="stack">
		<section class="panel stack">
			<div class="logs-head">
				<h2>Shares</h2>
				${input.admin ? html`<a class="button small" href="/hosts/${input.hostId}/shares/new">Add share</a>` : ""}
			</div>
			${
				input.statusError
					? html`<p class="muted">${input.statusError}</p>`
					: s
						? html`<dl class="facts">
								${serviceLine("Samba (SMB)", s.samba, anySmb, "apt install samba")} ${serviceLine("NFS server", s.nfs, anyNfs, "apt install nfs-kernel-server")}
							</dl>`
						: ""
			}
			${
				input.stale && input.admin
					? html`<form method="post" action="/hosts/${input.hostId}/shares/apply" class="inline">
							${csrfField(input.csrf)}
							<p class="warn-text">This host does not have the latest share settings, as after a failed change or a reinstall.</p>
							<button class="button small" type="submit">Apply now</button>
						</form>`
					: ""
			}
			${
				s && s.avahi === false && input.shares.some((x) => x.timeMachine)
					? html`<p class="warn-text">Macs find Time Machine shares through Bonjour. Install avahi-daemon on this host: apt install avahi-daemon</p>`
					: ""
			}
			${input.blocked.length > 0 ? html`<p class="warn-text">The firewall of this host drops port ${input.blocked.join(" and port ")}. Allow it from your network on the Firewall tab.</p>` : ""}
			${
				input.shares.length === 0
					? html`<p class="muted">No shares yet.${input.users.length === 0 && input.admin ? " Add a user first to share over SMB." : ""}</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Share</th>
										<th>Folder</th>
										<th>SMB</th>
										<th>NFS</th>
										<th>State</th>
										<th><span class="visually-hidden">Actions</span></th>
									</tr>
								</thead>
								<tbody>
									${input.shares.map((share) => {
										const state = folder.get(share.name);
										const [word, tone] = state ? FOLDER_WORDS[state] : ["unknown", "warn"];
										const address = smbAddress(input.server, share.name);
										return html`<tr>
											<td>${share.name}</td>
											<td>
												<span class="mono">${share.path}</span>
												<div class="muted small">owned by ${share.owner}</div>
											</td>
											<td>
												${
													share.smb
														? html`<div class="mono small">${address.windows}</div>
																<div class="muted small">${share.smb.map((a) => `${a.user} (${a.access})`).join(", ")}</div>
																${share.timeMachine ? html`<div class="small">Time Machine${share.timeMachine.maxSizeGb ? `, up to ${share.timeMachine.maxSizeGb} GB` : ""}</div>` : ""}
																${share.recycle ? html`<div class="small">Recycle bin, ${share.recycle.days} days</div>` : ""}`
														: html`<span class="muted">off</span>`
												}
											</td>
											<td>
												${
													share.nfs
														? html`<div class="mono small">${input.server}:${share.path}</div>
																<div class="muted small">
																	${share.nfs.clients.join(", ")}${share.nfs.readOnly ? ", read only" : ""}${share.nfs.insecure ? ", any port" : ""}
																</div>`
														: html`<span class="muted">off</span>`
												}
											</td>
											<td>
												${s ? html`<span class="badge badge-${tone}">${word}</span>` : html`<span class="muted">-</span>`}
												${
													owned.get(share.name) && owned.get(share.name) !== share.owner
														? html`<div class="warn-text small">Owned by ${owned.get(share.name)}, so writes fail.</div>
																${
																	input.admin
																		? html`<form method="post" action="/hosts/${input.hostId}/shares/${share.id}/owner" class="inline">
																				${csrfField(input.csrf)}
																				<button class="button small" type="submit">Give to ${share.owner}</button>
																			</form>`
																		: html`<div class="mono small">chown -R ${share.owner}: ${share.path}</div>`
																}`
														: ""
												}
											</td>
											<td>
												<div class="actions">
													<a class="button small" href="/hosts/${input.hostId}/shares/${share.id}/connect">Connect</a>
													${input.admin ? html`<a class="button small" href="/hosts/${input.hostId}/shares/${share.id}/files">Files</a>` : ""}
													<a class="button small" href="/hosts/${input.hostId}/shares/${share.id}/backups">Backups</a>
													${input.admin ? html`<a class="button small" href="/hosts/${input.hostId}/shares/${share.id}">Edit</a>` : ""}
												</div>
											</td>
										</tr>`;
									})}
								</tbody>
							</table>
						</div>`
			}
		</section>
		${nfsVersionsPanel(input.hostId, input.csrf, input.nfsVersions, s?.nfs.versions ?? null, input.admin)}
		<section class="panel stack">
			<div class="logs-head">
				<h2>Share users</h2>
				${input.admin ? html`<a class="button small" href="/hosts/${input.hostId}/shares/users/new">Add user</a>` : ""}
			</div>
			<p class="muted small">
				Names and passwords for SMB. They cannot sign in to the host itself. Files they write belong to the share's owner, so containers running as that user
				can use them.
			</p>
			${
				input.users.length === 0
					? html`<p class="muted">No share users yet.</p>`
					: html`<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>User</th>
										<th>Shares</th>
										${input.admin ? html`<th><span class="visually-hidden">Actions</span></th>` : ""}
									</tr>
								</thead>
								<tbody>
									${input.users.map(
										(u) =>
											html`<tr>
												<td>${u.name}</td>
												<td>${userShares(u.name).join(", ") || html`<span class="muted">none</span>`}</td>
												${input.admin ? html`<td><a class="button small" href="/hosts/${input.hostId}/shares/users/${u.id}">Edit</a></td>` : ""}
											</tr>`,
									)}
								</tbody>
							</table>
						</div>`
			}
		</section>
		${
			s && s.sessions.length > 0
				? html`<section class="panel stack">
						<h2>Connected now</h2>
						<div class="table-wrap">
							<table class="table">
								<thead>
									<tr>
										<th>Share</th>
										<th>User</th>
										<th>From</th>
									</tr>
								</thead>
								<tbody>
									${s.sessions.map(
										(c) =>
											html`<tr>
												<td>${c.share}</td>
												<td>${c.user}</td>
												<td class="mono">${c.machine}</td>
											</tr>`,
									)}
								</tbody>
							</table>
						</div>
						<p class="muted small">SMB connections only. NFS has no sessions to list.</p>
					</section>`
				: ""
		}
	</div>`;
}

const VERSION_NOTES: Record<NfsVersion, string> = {
	"3": "needs ports 111 and mountd as well; for Windows and some media players",
	"4.0": "macOS mounts this one",
	"4.1": "",
	"4.2": "Linux uses this one by default",
};

function nfsVersionsPanel(hostId: number, csrf: string, wanted: NfsVersion[], running: NfsVersion[] | null, admin: boolean): SafeHtml {
	return html`<section class="panel stack">
		<h2>NFS versions</h2>
		<p class="muted small">
			These are set for the whole NFS server of this host, so they apply to every export, also ones made by hand. Clients of different versions can use the same
			folder safely; NFSv4 alone needs only port 2049. Changing them restarts the NFS server, and connected clients reconnect.
		</p>
		${running ? html`<p class="small">Running now: NFS ${running.join(", ")}</p>` : ""}
		<form method="post" action="/hosts/${hostId}/shares/nfs-versions" class="stack">
			${csrfField(csrf)}
			<div class="check-list">
				${NFS_VERSIONS.map(
					(v) =>
						html`<label class="check"
							><input type="checkbox" name="version" value="${v}" ${wanted.includes(v) ? "checked" : ""} ${admin ? "" : "disabled"} /> NFS
							${v}${VERSION_NOTES[v] ? html` <span class="muted small">${VERSION_NOTES[v]}</span>` : ""}</label
						>`,
				)}
			</div>
			${admin ? html`<div><button class="button small" type="submit">Save versions</button></div>` : ""}
		</form>
	</section>`;
}

export interface ShareForm {
	name: string;
	path: string;
	owner: string;
	smb: boolean;
	access: Record<string, "" | "read" | "write">;
	nfs: boolean;
	clients: string;
	readOnly: boolean;
	insecure: boolean;
	timeMachine: boolean;
	/** GB as typed, empty for no limit. */
	maxSizeGb: string;
	recycle: boolean;
	recycleDays: string;
}

export function shareFormPage(input: {
	hostId: number;
	csrf: string;
	shareId: number | null;
	form: ShareForm;
	users: ShareUser[];
	owners: { name: string; uid: number; group: string }[] | null;
	/** Mount points to suggest as the start of the folder. */
	places: string[];
	/** Set when the folder is on the system disk. */
	onSystem: boolean;
	error?: string | null;
}): SafeHtml {
	const f = input.form;
	const action = input.shareId === null ? `/hosts/${input.hostId}/shares` : `/hosts/${input.hostId}/shares/${input.shareId}`;
	return html`<form method="post" action="${action}" class="stack">
			${csrfField(input.csrf)} ${errorBox(input.error)}
			<section class="panel stack">
				<h2>${input.shareId === null ? "Add share" : `Edit ${f.name}`}</h2>
				<label
					>Name
					<input name="name" value="${f.name}" required maxlength="32" pattern="[a-z0-9][a-z0-9_\\-]*" autocomplete="off" />
					<small>What clients see, such as media. Lowercase letters, digits, dashes and underscores.</small>
				</label>
				<label
					>Folder
					<input name="path" value="${f.path}" required list="share-places" autocomplete="off" />
					<datalist id="share-places">${input.places.map((p) => html`<option value="${p}/"></option>`)}</datalist>
					<small>Made when it does not exist. ${input.places.length > 0 ? html`Arrays and disks: ${input.places.join(", ")}.` : ""}</small>
				</label>
				${input.onSystem ? html`<p class="warn-text">This folder is on the system disk, not on an array.</p>` : ""}
				${
					input.owners
						? html`<label
								>Owner
								<select name="owner">
									${input.owners.map((o) => html`<option value="${o.name}" ${o.name === f.owner ? "selected" : ""}>${o.name} (id ${o.uid}, group ${o.group})</option>`)}
								</select>
								<small>Everything written through the share belongs to this Linux user, so containers running as it can use the files.</small>
							</label>`
						: html`<label
								>Owner
								<input name="owner" value="${f.owner}" required autocomplete="off" />
								<small>A Linux user on the host with an id from 1000 up.</small>
							</label>`
				}
			</section>
			<section class="panel stack">
				<label class="check"><input type="checkbox" name="smb" value="1" ${f.smb ? "checked" : ""} /> Share over SMB</label>
				${
					input.users.length === 0
						? html`<p class="muted small">Add a share user first, on the Shares tab.</p>`
						: html`<div class="table-wrap">
								<table class="table">
									<thead>
										<tr>
											<th>User</th>
											<th>Access</th>
										</tr>
									</thead>
									<tbody>
										${input.users.map(
											(u) =>
												html`<tr>
													<td>${u.name}</td>
													<td>
														<select name="access:${u.name}" aria-label="Access for ${u.name}">
															<option value="" ${!f.access[u.name] ? "selected" : ""}>none</option>
															<option value="read" ${f.access[u.name] === "read" ? "selected" : ""}>read</option>
															<option value="write" ${f.access[u.name] === "write" ? "selected" : ""}>read and write</option>
														</select>
													</td>
												</tr>`,
										)}
									</tbody>
								</table>
							</div>`
				}
			</section>
			<section class="panel stack">
				<h2>SMB options</h2>
				<label class="check"><input type="checkbox" name="time_machine" value="1" ${f.timeMachine ? "checked" : ""} /> Time Machine backups for Macs</label>
				<label
					>Time Machine size limit in GB
					<input name="tm_max_gb" value="${f.maxSizeGb}" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="no limit" />
					<small>Time Machine fills whatever it gets and then deletes its oldest backups, so a limit leaves room for the rest of the array.</small>
				</label>
				<label class="check"
					><input type="checkbox" name="recycle" value="1" ${f.recycle ? "checked" : ""} /> Recycle bin: keep files deleted over SMB in .recycle</label
				>
				<label
					>Days to keep deleted files
					<input name="recycle_days" value="${f.recycleDays}" inputmode="numeric" pattern="[0-9]*" autocomplete="off" />
					<small>Each user's deleted files go to .recycle/&lt;user&gt; in the share, with their folders, and are removed after this many days.</small>
				</label>
			</section>
			<section class="panel stack">
				<label class="check"><input type="checkbox" name="nfs" value="1" ${f.nfs ? "checked" : ""} /> Share over NFS</label>
				<label
					>Clients
					<textarea name="clients" rows="3" autocomplete="off">${f.clients}</textarea>
					<small>One per line: an address, a network such as 192.168.1.0/24, or a host name. NFS has no passwords, so list only machines you trust.</small>
				</label>
				<label class="check"><input type="checkbox" name="read_only" value="1" ${f.readOnly ? "checked" : ""} /> Read only</label>
				<label class="check"
					><input type="checkbox" name="insecure" value="1" ${f.insecure ? "checked" : ""} /> Allow clients on any port
					<span class="muted small">macOS needs this, or mount with -o resvport there</span></label
				>
			</section>
			<div class="actions">
				<button class="button primary" type="submit">${input.shareId === null ? "Add share" : "Save"}</button>
				<a class="button" href="/hosts/${input.hostId}?tab=shares">Cancel</a>
			</div>
		</form>
		${
			input.shareId !== null
				? html`<section class="panel stack">
						<h2>More</h2>
						<div class="actions">
							<a class="button" href="/hosts/${input.hostId}/shares/${input.shareId}/connect">How to connect</a>
							${f.smb || f.nfs ? html`<a class="button" href="/hosts/${input.hostId}/shares/${input.shareId}/destination">Use for backups</a>` : ""}
							<a class="button danger" href="/hosts/${input.hostId}/shares/${input.shareId}/delete">Delete share</a>
						</div>
					</section>`
				: ""
		}`;
}

export function shareUserPage(input: {
	hostId: number;
	csrf: string;
	user: ShareUser | null;
	name: string;
	shares: string[];
	error?: string | null;
}): SafeHtml {
	const action = input.user ? `/hosts/${input.hostId}/shares/users/${input.user.id}` : `/hosts/${input.hostId}/shares/users`;
	return html`<form method="post" action="${action}" class="stack">
			${csrfField(input.csrf)} ${errorBox(input.error)}
			<section class="panel narrow stack">
				<h2>${input.user ? `Change the password of ${input.user.name}` : "Add share user"}</h2>
				${
					input.user
						? ""
						: html`<label
								>Name
								<input name="name" value="${input.name}" required maxlength="31" autocomplete="off" />
								<small>What people type to connect. Lowercase letters, digits, dashes and underscores.</small>
							</label>`
				}
				<label>Password <input type="password" name="password" required minlength="8" maxlength="128" autocomplete="new-password" /></label>
				<label>Password again <input type="password" name="confirm" required minlength="8" maxlength="128" autocomplete="new-password" /></label>
			</section>
			<div class="actions">
				<button class="button primary" type="submit">${input.user ? "Change password" : "Add user"}</button>
				<a class="button" href="/hosts/${input.hostId}?tab=shares">Cancel</a>
			</div>
		</form>
		${
			input.user
				? html`<section class="panel narrow stack">
						<h2>Delete ${input.user.name}</h2>
						<p class="muted">${input.shares.length > 0 ? `It loses access to ${input.shares.join(", ")}.` : "It has access to no share."}</p>
						<div><a class="button danger" href="/hosts/${input.hostId}/shares/users/${input.user.id}/delete">Delete user</a></div>
					</section>`
				: ""
		}`;
}

export function confirmPage(input: {
	action: string;
	back: string;
	csrf: string;
	title: string;
	lines: string[];
	button: string;
	error?: string | null;
}): SafeHtml {
	return html`<form method="post" action="${input.action}" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)}
		<section class="panel narrow stack">
			<h2>${input.title}</h2>
			${input.lines.map((l) => html`<p>${l}</p>`)}
		</section>
		<div class="actions">
			<button class="button danger" type="submit">${input.button}</button>
			<a class="button" href="${input.back}">Cancel</a>
		</div>
	</form>`;
}

export interface DestinationForm {
	protocol: "smb" | "nfs";
	name: string;
	server: string;
	user: string;
	clients: string;
}

export function destinationFromSharePage(input: {
	hostId: number;
	shareId: number;
	csrf: string;
	share: string;
	/** Users that may write over SMB, or null when the share is not on SMB. */
	writers: string[] | null;
	/** The share over NFS, or null when it is not on NFS. */
	nfs: { clients: string[]; readOnly: boolean; version: string | null } | null;
	form: DestinationForm;
	error?: string | null;
}): SafeHtml {
	const f = input.form;
	const both = input.writers !== null && input.nfs !== null;
	const smbReady = input.writers !== null && input.writers.length > 0;
	const nfsReady = input.nfs !== null && !input.nfs.readOnly && input.nfs.version !== null;
	return html`<form method="post" action="/hosts/${input.hostId}/shares/${input.shareId}/destination" class="stack">
		${csrfField(input.csrf)} ${errorBox(input.error)}
		<section class="panel narrow stack">
			<h2>Back up to the share ${input.share}</h2>
			<p class="muted">Adds a backup destination that other hosts write to. Backups are encrypted before they leave a host.</p>
			<label>Destination name <input name="name" value="${f.name}" required maxlength="100" autocomplete="off" /></label>
			<label
				>Server address
				<input name="server" value="${f.server}" required autocomplete="off" />
				<small>The name or address other hosts reach this one at.</small>
			</label>
			${
				both
					? html`<fieldset class="kinds">
							<legend>Connect over</legend>
							<label class="kind-option"
								><input type="radio" name="protocol" value="smb" ${f.protocol === "smb" ? "checked" : ""} /><span
									><strong>SMB</strong><small>With a share user's password.</small></span
								></label
							>
							<label class="kind-option"
								><input type="radio" name="protocol" value="nfs" ${f.protocol === "nfs" ? "checked" : ""} /><span
									><strong>NFS</strong><small>By the addresses of the hosts that back up.</small></span
								></label
							>
						</fieldset>`
					: html`<input type="hidden" name="protocol" value="${input.writers !== null ? "smb" : "nfs"}" />`
			}
		</section>
		${
			input.writers !== null
				? html`<section class="panel narrow stack">
						<h2>SMB</h2>
						${
							smbReady
								? html`<label
										>Connect as
										<select name="user">
											${input.writers.map((w) => html`<option value="${w}" ${w === f.user ? "selected" : ""}>${w}</option>`)}
										</select>
									</label>`
								: html`<p class="warn-text">No share user can write to ${input.share}. Give one read and write access first.</p>`
						}
					</section>`
				: ""
		}
		${
			input.nfs !== null
				? html`<section class="panel narrow stack">
						<h2>NFS</h2>
						${
							input.nfs.readOnly
								? html`<p class="warn-text">${input.share} is read only over NFS. Turn read only off first.</p>`
								: input.nfs.version === null
									? html`<p class="warn-text">This host offers no NFS version. Turn one on, on the Shares tab.</p>`
									: html`<label
												>Hosts that back up here
												<textarea name="clients" rows="3" autocomplete="off">${f.clients}</textarea>
												<small
													>One per line. They are added to the share's clients, next to ${input.nfs.clients.join(", ")}. Use addresses when this host cannot
													resolve the names.</small
												>
											</label>
											<p class="muted small">Mounted with NFS ${input.nfs.version}. Files the backups write belong to the share's owner.</p>`
						}
					</section>`
				: ""
		}
		<div class="actions">
			<button class="button primary" type="submit" ${smbReady || nfsReady ? "" : "disabled"}>Add destination</button>
			<a class="button" href="/hosts/${input.hostId}/shares/${input.shareId}">Cancel</a>
		</div>
	</form>`;
}

export interface ConnectSnippet {
	title: string;
	/** Shown above the code, such as where to paste it. */
	note?: string;
	code: string;
}

export interface ConnectSection {
	heading: string;
	intro?: string;
	snippets: ConnectSnippet[];
}

/** How other computers mount a share, with the server, share and versions filled in. Passwords stay placeholders. */
export function connectGuide(input: { server: string; share: Share; nfsVersions: NfsVersion[]; owner: string }): ConnectSection[] {
	const { server, share } = input;
	const target = `/mnt/${share.name}`;
	const sections: ConnectSection[] = [];
	if (share.smb && share.smb.length > 0) {
		const user = (share.smb.find((a) => a.access === "write") ?? share.smb[0]!).user;
		const creds = `/etc/samba/credentials-${share.name}`;
		const options = `credentials=${creds},uid=1000,gid=1000,vers=3.0`;
		sections.push({
			heading: "Windows over SMB",
			snippets: [
				{ title: "In File Explorer's address bar", code: `\\\\${server}\\${share.name}` },
				{
					title: "As drive Z:, kept after a restart",
					note: "Asks for the password of the share user.",
					code: `net use Z: \\\\${server}\\${share.name} /user:${user} /persistent:yes`,
				},
			],
		});
		sections.push({
			heading: "macOS over SMB",
			snippets: [
				{ title: "In Finder, Go, Connect to Server (Command K)", code: `smb://${user}@${server}/${share.name}` },
				...(share.timeMachine
					? [
							{
								title: "Back up with Time Machine",
								note: "Or in System Settings, General, Time Machine, Add Backup Disk, and pick the share. -p asks for the password.",
								code: `sudo tmutil setdestination -ap smb://${user}@${server}/${share.name}`,
							},
						]
					: []),
			],
		});
		sections.push({
			heading: "Linux over SMB",
			intro: `uid and gid say who owns the files on that computer, often 1000 for the first user. On ${server} they always belong to ${input.owner}.`,
			snippets: [
				{ title: "Install the client", code: "sudo apt install cifs-utils" },
				{
					title: "Store the password where only root reads it",
					note: "Put the share user's password in place of PASSWORD.",
					code: `sudo mkdir -p /etc/samba ${target}\nsudo tee ${creds} >/dev/null <<'EOF'\nusername=${user}\npassword=PASSWORD\nEOF\nsudo chmod 600 ${creds}`,
				},
				{ title: "Mount it now", code: `sudo mount -t cifs //${server}/${share.name} ${target} -o ${options}` },
				{
					title: "Mount it at every boot: add this line to /etc/fstab",
					note: "nofail and _netdev keep the computer booting when the NAS is away; it mounts on first use.",
					code: `//${server}/${share.name} ${target} cifs ${options},_netdev,nofail,x-systemd.automount 0 0`,
				},
			],
		});
		sections.push({
			heading: "Docker Compose over SMB",
			intro:
				"A named volume that mounts the share. The password sits in the Compose file in plain text, so mounting through /etc/fstab and binding the folder is safer.",
			snippets: [
				{
					title: "In compose.yaml",
					code: `volumes:\n  ${share.name}:\n    driver: local\n    driver_opts:\n      type: cifs\n      device: //${server}/${share.name}\n      o: username=${user},password=PASSWORD,vers=3.0,uid=1000,gid=1000`,
				},
			],
		});
	}
	if (share.nfs) {
		const version = newestNfsVersion(input.nfsVersions);
		const ro = share.nfs.readOnly ? ",ro" : "";
		const clients = share.nfs.clients.join(", ");
		if (version) {
			sections.push({
				heading: "Linux over NFS",
				intro: `Only ${clients} may connect. Files written by any user land as ${input.owner}.`,
				snippets: [
					{ title: "Install the client", code: "sudo apt install nfs-common" },
					{ title: "Mount it now", code: `sudo mkdir -p ${target}\nsudo mount -t nfs -o nfsvers=${version}${ro} ${server}:${share.path} ${target}` },
					{
						title: "Mount it at every boot: add this line to /etc/fstab",
						note: "nofail and _netdev keep the computer booting when the NAS is away; it mounts on first use.",
						code: `${server}:${share.path} ${target} nfs nfsvers=${version}${ro},_netdev,nofail,x-systemd.automount 0 0`,
					},
				],
			});
			sections.push({
				heading: "Docker Compose over NFS",
				intro:
					"A named volume that mounts the share on the host that runs the container. Docker passes addr to the kernel, so use the NAS's IP address there if the volume does not mount by name.",
				snippets: [
					{
						title: "In compose.yaml",
						code: `volumes:\n  ${share.name}:\n    driver: local\n    driver_opts:\n      type: nfs\n      o: addr=${server},nfsvers=${version},${share.nfs.readOnly ? "ro" : "rw"}\n      device: ":${share.path}"`,
					},
				],
			});
		}
		const mac = input.nfsVersions.includes("4.0") ? "4" : input.nfsVersions.includes("3") ? "3" : null;
		sections.push({
			heading: "macOS over NFS",
			intro: mac ? undefined : "macOS speaks NFS 4.0 and 3, and this host offers neither. Turn one on under NFS versions.",
			snippets: mac
				? [
						{
							title: "Mount it now",
							note: share.nfs.insecure ? undefined : "resvport is needed because the share does not allow clients on any port.",
							code: `mkdir -p ~/${share.name}\nsudo mount -t nfs -o vers=${mac}${share.nfs.insecure ? "" : ",resvport"}${ro} ${server}:${share.path} ~/${share.name}`,
						},
					]
				: [],
		});
		sections.push({
			heading: "Windows over NFS",
			intro: input.nfsVersions.includes("3")
				? "Windows speaks NFS 3 only, through the Client for NFS feature (Windows Pro and Enterprise). Files written land as the share's owner whoever connects."
				: "Windows speaks NFS 3 only, and this host does not offer it. Use SMB, or turn on NFS 3 under NFS versions.",
			snippets: input.nfsVersions.includes("3") ? [{ title: "In a command prompt", code: `mount -o anon ${server}:${share.path} Z:` }] : [],
		});
	}
	return sections;
}

export function shareConnectPage(input: { hostId: number; share: Share; server: string; sections: ConnectSection[]; admin: boolean }): SafeHtml {
	let n = 0;
	return html`<div class="stack">
		<section class="panel stack">
			<h2>Connect to ${input.share.name}</h2>
			<form method="get" action="/hosts/${input.hostId}/shares/${input.share.id}/connect" class="stack">
				<label
					>Server address
					<input name="server" value="${input.server}" maxlength="253" autocomplete="off" />
					<small>The commands use this name. Use the NAS's IP address when other computers cannot resolve the name.</small>
				</label>
				<div><button class="button small" type="submit">Update the commands</button></div>
			</form>
		</section>
		${input.sections.map(
			(s) =>
				html`<section class="panel stack">
					<h2>${s.heading}</h2>
					${s.intro ? html`<p class="muted">${s.intro}</p>` : ""}
					${s.snippets.map((snippet) => {
						const id = `connect-${++n}`;
						return html`<div class="stack">
							<strong class="small">${snippet.title}</strong>
							${snippet.note ? html`<p class="muted small">${snippet.note}</p>` : ""}
							<div class="command">
								<pre class="mono" id="${id}">${snippet.code}</pre>
								<button class="button small" type="button" data-copy="${id}">Copy</button>
							</div>
						</div>`;
					})}
				</section>`,
		)}
		<div class="actions">
			<a class="button" href="/hosts/${input.hostId}?tab=shares">Back to shares</a>
			${input.admin ? html`<a class="button" href="/hosts/${input.hostId}/shares/${input.share.id}">Edit share</a>` : ""}
		</div>
	</div>`;
}
