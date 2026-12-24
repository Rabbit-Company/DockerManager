import type { Host } from "../../db/hosts.ts";
import type { InviteKind, Role, User } from "../../db/users.ts";
import { ago, dateTime, inTime } from "../format.ts";
import { html, raw, type SafeHtml } from "../html.ts";
import { bare } from "../layout.ts";

const ROLES: [Role, string, string][] = [
	["viewer", "Viewer", "Looks at hosts, containers, stacks, logs and backups. Cannot change anything, and sees .env values hidden."],
	[
		"operator",
		"Operator",
		"Also starts, stops and restarts containers, opens container shells, deploys and edits stacks, runs backups and restores, and applies image updates. A stack can mount any folder, so this is close to root on its hosts.",
	],
	["admin", "Admin", "Everything: hosts, firewall, disks, shares, UPS, OS updates, settings and accounts. Admins always see every host."],
];

export const ROLE_NAME: Record<Role, string> = { admin: "Admin", operator: "Operator", viewer: "Viewer" };

export interface AccountRow {
	user: User;
	hosts: string[];
	link: { kind: InviteKind; expiresAt: string } | null;
}

function status(row: AccountRow): SafeHtml {
	if (row.user.disabled) return html`<span class="badge badge-bad">disabled</span>`;
	if (row.user.pending) {
		return row.link
			? html`<span class="badge badge-warn">invited</span> <span class="muted small">link expires ${inTime(row.link.expiresAt)}</span>`
			: html`<span class="badge badge-warn">invite expired</span>`;
	}
	return html`<span class="badge badge-ok">active</span>`;
}

function hostsText(row: AccountRow): string {
	if (row.user.role === "admin" || row.user.allHosts) return "All hosts";
	return row.hosts.length === 0 ? "No hosts" : row.hosts.join(" | ");
}

export function accountsPage(input: { rows: AccountRow[]; me: number }): SafeHtml {
	return html`<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th>Username</th>
					<th>Role</th>
					<th>Hosts</th>
					<th>Status</th>
					<th class="hide-sm">Created</th>
				</tr>
			</thead>
			<tbody>
				${input.rows.map(
					(row) =>
						html`<tr>
							<td>
								<a href="/accounts/${row.user.id}">${row.user.username}</a>${row.user.id === input.me ? html` <span class="muted small">(you)</span>` : ""}
							</td>
							<td>${ROLE_NAME[row.user.role]}</td>
							<td class="wrap">${hostsText(row)}</td>
							<td>${status(row)}</td>
							<td class="hide-sm" title="${dateTime(row.user.createdAt)}">${ago(row.user.createdAt)}</td>
						</tr>`,
				)}
			</tbody>
		</table>
	</div>`;
}

export interface AccessValues {
	username?: string;
	role: Role;
	allHosts: boolean;
	hostIds: number[];
}

function accessFields(values: AccessValues, hosts: Host[]): SafeHtml {
	const chosen = new Set(values.hostIds);
	return html`<fieldset class="kinds kinds-stacked">
			<legend>Role</legend>
			${ROLES.map(
				([value, label, hint]) =>
					html`<label class="kind-option"
						><input type="radio" name="role" value="${value}" ${value === values.role ? "checked" : ""} /><span
							><strong>${label}</strong><small>${hint}</small></span
						></label
					>`,
			)}
		</fieldset>
		<fieldset class="kinds kinds-stacked">
			<legend>Hosts</legend>
			<label class="kind-option"
				><input type="radio" name="hosts" value="all" ${values.allHosts ? "checked" : ""} /><span
					><strong>All hosts</strong><small>Including hosts added later.</small></span
				></label
			>
			<label class="kind-option"
				><input type="radio" name="hosts" value="chosen" ${values.allHosts ? "" : "checked"} /><span
					><strong>Only these hosts</strong><small>Other hosts, and pages about every host such as UPS, stay hidden. Ignored for admins.</small></span
				></label
			>
			${
				hosts.length === 0
					? html`<p class="muted small host-picks">No hosts yet.</p>`
					: html`<div class="host-picks" role="group" aria-label="Hosts this account sees">
							${hosts.map(
								(h) => html`<label class="check"><input type="checkbox" name="host" value="${h.id}" ${chosen.has(h.id) ? "checked" : ""} /> ${h.name}</label>`,
							)}
						</div>`
			}
		</fieldset>`;
}

export function newAccountPage(input: { values: AccessValues; hosts: Host[]; csrf: string; error?: string }): SafeHtml {
	return html`<section class="panel narrow stack">
		<p class="muted">
			You get a link to send to the new person. It works once, for 24 hours, and lets them choose their own password and set up their authenticator app.
		</p>
		${input.error ? html`<div class="flash flash-error" role="alert">${input.error}</div>` : ""}
		<form method="post" action="/accounts" class="stack">
			<input type="hidden" name="_csrf" value="${input.csrf}" />
			<label
				>Username <input name="username" required autocomplete="off" spellcheck="false" value="${input.values.username ?? ""}" /><small
					>Lowercase letters, digits, dots, dashes and underscores.</small
				></label
			>
			${accessFields(input.values, input.hosts)}
			<div><button class="button primary" type="submit">Create account and link</button></div>
		</form>
	</section>`;
}

export function accountPage(input: {
	user: User;
	values: AccessValues;
	hosts: Host[];
	csrf: string;
	self: boolean;
	link: { url: string; kind: InviteKind; expiresAt: string } | null;
	pendingLink: { kind: InviteKind; expiresAt: string } | null;
	error?: string;
}): SafeHtml {
	const u = input.user;
	const base = `/accounts/${u.id}`;
	const linkBox = input.link
		? html`<section class="panel recovery" role="status">
				<h2>${input.link.kind === "invite" ? "Invite link" : "Reset link"}</h2>
				<p>
					Send this link to ${u.username}. It works once, until ${dateTime(input.link.expiresAt, false)}. It is shown only now; make a new one if it gets lost.
				</p>
				<div class="command">
					<pre class="mono wrap" id="account-link">${input.link.url}</pre>
					<button class="button small" type="button" data-copy="account-link">Copy</button>
				</div>
			</section>`
		: "";
	if (input.self) {
		return html`${linkBox}
			<section class="panel narrow stack">
				<p>This is your account: ${ROLE_NAME[u.role]}, every host.</p>
				<p class="muted">
					Change your password and authenticator in <a href="/settings">Settings</a>. Another admin can change your role or turn your account off.
				</p>
			</section>`;
	}
	const pending = input.pendingLink;
	return html`${linkBox} ${input.error ? html`<div class="flash flash-error" role="alert">${input.error}</div>` : ""}
		<div class="columns columns-start">
			<section class="panel stack">
				<h2>Access</h2>
				<form method="post" action="${base}" class="stack">
					<input type="hidden" name="_csrf" value="${input.csrf}" />
					${accessFields(input.values, input.hosts)}
					<div><button class="button primary" type="submit">Save</button></div>
				</form>
			</section>
			<div class="stack">
				<section class="panel stack">
					<h2>${u.pending ? "Invite link" : "Reset password and authenticator"}</h2>
					<p class="muted">
						${
							u.pending
								? pending
									? html`The current link expires ${inTime(pending.expiresAt)}. A new link replaces it.`
									: html`The link expired before it was used.`
								: html`For a lost phone or a forgotten password. Clears both, signs ${u.username} out everywhere, and makes a link to set them again.`
						}
					</p>
					${!u.pending && pending ? html`<p class="small"><span class="badge badge-warn">reset pending</span> link expires ${inTime(pending.expiresAt)}</p>` : ""}
					<form method="post" action="${base}/link" class="inline">
						<input type="hidden" name="_csrf" value="${input.csrf}" /><button class="button" type="submit">
							${u.pending ? "Make a new link" : "Reset and make a link"}
						</button>
					</form>
				</section>
				<section class="panel stack">
					<h2>${u.disabled ? "Turned off" : "Turn off"}</h2>
					<p class="muted">
						${
							u.disabled
								? "This account cannot sign in, and its links do not open. Turning it on again keeps its role, hosts, password and authenticator."
								: "Stops the account from signing in and signs it out everywhere, but keeps it for later."
						}
					</p>
					<form method="post" action="${base}/${u.disabled ? "enable" : "disable"}" class="inline">
						<input type="hidden" name="_csrf" value="${input.csrf}" /><button class="button" type="submit">${u.disabled ? "Turn on" : "Turn off"}</button>
					</form>
				</section>
				<section class="panel stack danger-zone">
					<h2>Delete account</h2>
					<p class="muted">The audit log keeps what it did, without the name.</p>
					<form method="post" action="${base}/delete" class="stack">
						<input type="hidden" name="_csrf" value="${input.csrf}" />
						<label>Type the username to confirm <input name="confirm" required autocomplete="off" spellcheck="false" /></label>
						<div><button class="button danger" type="submit">Delete ${u.username}</button></div>
					</form>
				</section>
			</div>
		</div>`;
}

export function invitePage(input: { username: string; kind: InviteKind; secret: string; qr: string; error?: string }): string {
	return bare(
		input.kind === "invite" ? "Set up your account" : "Reset your sign in",
		html`<h1>${input.kind === "invite" ? "Set up your account" : "Set a new password"}</h1>
			<p class="muted">
				${
					input.kind === "invite"
						? "Choose a password and connect an authenticator app. Every account signs in with both."
						: "Choose a new password and connect your authenticator app again. The old ones no longer work."
				}
			</p>
			<form method="post" class="stack">
				<label>Username <input name="username" value="${input.username}" readonly autocomplete="username" /></label>
				<label>Password <input name="password" type="password" required minlength="12" autocomplete="new-password" autofocus /></label>
				<fieldset class="totp-setup">
					<legend>Authenticator app</legend>
					<div class="qr">${raw(input.qr)}</div>
					<div class="stack">
						<p class="muted">Scan the code, or type this key into the app.</p>
						<code class="secret">${input.secret.match(/.{1,4}/g)?.join(" ")}</code>
						<label>Code from the app <input name="code" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9 ]{6,7}" /></label>
					</div>
				</fieldset>
				<input type="hidden" name="secret" value="${input.secret}" />
				<button class="button primary" type="submit">${input.kind === "invite" ? "Create my account" : "Save and sign in"}</button>
			</form>`,
		input.error ? { kind: "error", text: input.error } : null,
	);
}

export function inviteGonePage(): string {
	return bare(
		"Link expired",
		html`<h1>This link does not work</h1>
			<p>It was used already, replaced by a newer one, or it expired after 24 hours. Ask an admin for a new link.</p>
			<p><a class="button" href="/login">Sign in</a></p>`,
	);
}
