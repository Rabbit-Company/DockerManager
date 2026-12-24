import { isClock, isSizeUnit, isTheme, isTimeZone, type Clock, type SizeUnit, type Theme } from "../../shared/display.ts";
import { isNetworkUnit, type NetworkUnit } from "../../shared/units.ts";
import { config } from "../config.ts";
import { hashToken, randomToken } from "../lib/crypto.ts";
import { iso, sql, timestamp, withWriteLock } from "./index.ts";
import { isRange, type Range } from "./metrics.ts";

export type Role = "admin" | "operator" | "viewer";

export interface User {
	id: number;
	username: string;
	role: Role;
	createdAt: string;
	prefs: Preferences;
	/** Sees every host, or only the hosts listed for it. Admins always see every host. */
	allHosts: boolean;
	disabled: boolean;
	/** Invited, but no password and authenticator yet. */
	pending: boolean;
}

/** How pages read for one user, set on the Settings page. */
export interface Preferences {
	networkUnit: NetworkUnit;
	sizeUnit: SizeUnit;
	theme: Theme;
	/** An IANA zone, or null for the controller's own zone. */
	timeZone: string | null;
	clock: Clock;
	/** The range charts open on. */
	chartRange: Range;
}

export const DEFAULT_PREFERENCES: Preferences = { networkUnit: "bits", sizeUnit: "binary", theme: "system", timeZone: null, clock: "24h", chartRange: "1h" };

export interface Session {
	userId: number;
	csrf: string;
	mfaPending: boolean;
	expiresAt: string;
}

interface UserRow {
	id: number | string;
	username: string;
	role: Role;
	created_at: Date | string;
	all_hosts: number | string;
	disabled: number | string;
	pending: number | string | boolean;
	network_unit: string;
	size_unit: string;
	theme: string;
	time_zone: string | null;
	clock: string;
	chart_range: string;
}

/** A value saved before a setting existed, or one this version no longer knows, falls back to the default. */
function toUser(row: UserRow): User {
	const d = DEFAULT_PREFERENCES;
	return {
		id: Number(row.id),
		username: row.username,
		role: row.role,
		createdAt: iso(row.created_at),
		allHosts: Number(row.all_hosts) === 1,
		disabled: Number(row.disabled) === 1,
		pending: row.pending === true || Number(row.pending) === 1,
		prefs: {
			networkUnit: isNetworkUnit(row.network_unit) ? row.network_unit : d.networkUnit,
			sizeUnit: isSizeUnit(row.size_unit) ? row.size_unit : d.sizeUnit,
			theme: isTheme(row.theme) ? row.theme : d.theme,
			timeZone: isTimeZone(row.time_zone) ? row.time_zone : d.timeZone,
			clock: isClock(row.clock) ? row.clock : d.clock,
			chartRange: isRange(row.chart_range) ? row.chart_range : d.chartRange,
		},
	};
}

/** The columns toUser reads. An account is pending until its invite gave it a password. */
const userColumns = () =>
	sql`id, username, role, created_at, network_unit, size_unit, theme, time_zone, clock, chart_range, all_hosts, disabled,
		CASE WHEN password_hash = '' THEN 1 ELSE 0 END AS pending`;

export async function countUsers(): Promise<number> {
	const [row] = await sql`SELECT COUNT(*) AS n FROM users`;
	return Number(row.n);
}

export async function createUser(input: { username: string; passwordHash: string; totpSecret: string; role: Role }): Promise<User> {
	const [row] = await sql`
		INSERT INTO users (username, password_hash, totp_secret, role)
		VALUES (${input.username}, ${input.passwordHash}, ${input.totpSecret}, ${input.role})
		RETURNING ${userColumns()}`;
	return toUser(row);
}

export async function getUser(id: number): Promise<User | null> {
	const [row] = await sql`SELECT ${userColumns()} FROM users WHERE id = ${id}`;
	return row ? toUser(row) : null;
}

export async function findLogin(username: string): Promise<{ user: User; passwordHash: string } | null> {
	const [row] = await sql`SELECT ${userColumns()}, password_hash FROM users WHERE username = ${username}`;
	return row ? { user: toUser(row), passwordHash: row.password_hash } : null;
}

export async function savePreferences(userId: number, p: Preferences): Promise<void> {
	await sql`
		UPDATE users SET network_unit = ${p.networkUnit}, size_unit = ${p.sizeUnit}, theme = ${p.theme}, time_zone = ${p.timeZone},
			clock = ${p.clock}, chart_range = ${p.chartRange}
		WHERE id = ${userId}`;
}

export async function passwordHash(userId: number): Promise<string | null> {
	const [row] = await sql`SELECT password_hash FROM users WHERE id = ${userId}`;
	return row ? row.password_hash : null;
}

export async function setPasswordHash(userId: number, hash: string): Promise<void> {
	await sql`UPDATE users SET password_hash = ${hash} WHERE id = ${userId}`;
}

/** Replaces the authenticator key. The step of the code that proved the new key counts as used. */
export async function setTotpSecret(userId: number, secret: string, step: number): Promise<void> {
	await sql`UPDATE users SET totp_secret = ${secret}, totp_last_step = ${step} WHERE id = ${userId}`;
}

export async function totpSecret(userId: number): Promise<string | null> {
	const [row] = await sql`SELECT totp_secret FROM users WHERE id = ${userId}`;
	return row ? row.totp_secret : null;
}

/** Marks a 30 second step as used. Fails when that step or a later one was already used, so a seen code cannot sign in twice. */
export async function claimTotpStep(userId: number, step: number): Promise<boolean> {
	const rows = await sql`UPDATE users SET totp_last_step = ${step} WHERE id = ${userId} AND totp_last_step < ${step} RETURNING id`;
	return rows.length > 0;
}

const PENDING_MS = 15 * 60_000;

function sessionExpiry(): Date {
	return new Date(Date.now() + config.auth.sessionDays * 86_400_000);
}

/** Starts a session that only allows the 2FA step and expires in 15 minutes unless the code follows. */
export async function createSession(userId: number, meta: { ip: string | null; userAgent: string | null }): Promise<string> {
	const token = randomToken();
	const expires = new Date(Date.now() + PENDING_MS);
	await sql`
		INSERT INTO sessions (id, user_id, csrf, mfa_pending, ip, user_agent, expires_at)
		VALUES (${hashToken(token)}, ${userId}, ${randomToken(24)}, 1, ${meta.ip}, ${meta.userAgent?.slice(0, 300) ?? null}, ${timestamp(expires)})`;
	return token;
}

export async function findSession(token: string): Promise<Session | null> {
	const [row] = await sql`
		SELECT user_id, csrf, mfa_pending, expires_at FROM sessions
		WHERE id = ${hashToken(token)} AND expires_at > ${timestamp(new Date())}`;
	if (!row) return null;
	return { userId: Number(row.user_id), csrf: row.csrf, mfaPending: Number(row.mfa_pending) === 1, expiresAt: iso(row.expires_at) };
}

export async function findSessionByCsrf(csrf: string): Promise<Session | null> {
	const [row] = await sql`
		SELECT user_id, csrf, mfa_pending, expires_at FROM sessions
		WHERE csrf = ${csrf} AND expires_at > ${timestamp(new Date())}`;
	if (!row) return null;
	return { userId: Number(row.user_id), csrf: row.csrf, mfaPending: Number(row.mfa_pending) === 1, expiresAt: iso(row.expires_at) };
}

export async function completeMfa(token: string): Promise<void> {
	await sql`UPDATE sessions SET mfa_pending = 0, expires_at = ${timestamp(sessionExpiry())} WHERE id = ${hashToken(token)}`;
}

export async function deleteSession(token: string): Promise<void> {
	await sql`DELETE FROM sessions WHERE id = ${hashToken(token)}`;
}

export async function deleteExpiredSessions(): Promise<number> {
	const rows = await sql`DELETE FROM sessions WHERE expires_at <= ${timestamp(new Date())} RETURNING id`;
	return rows.length;
}

export interface SessionInfo {
	/** The stored id, a hash of the cookie, so it cannot be used to sign in. */
	id: string;
	ip: string | null;
	userAgent: string | null;
	createdAt: string;
	expiresAt: string;
}

/** Signed in sessions of one user, newest first. Sessions still waiting on the 2FA code are left out. */
export async function listSessions(userId: number): Promise<SessionInfo[]> {
	const rows = await sql`
		SELECT id, ip, user_agent, created_at, expires_at FROM sessions
		WHERE user_id = ${userId} AND mfa_pending = 0 AND expires_at > ${timestamp(new Date())}
		ORDER BY created_at DESC`;
	return rows.map((r: { id: string; ip: string | null; user_agent: string | null; created_at: Date | string; expires_at: Date | string }) => ({
		id: r.id,
		ip: r.ip,
		userAgent: r.user_agent,
		createdAt: iso(r.created_at),
		expiresAt: iso(r.expires_at),
	}));
}

/** Ends one session of this user by its stored id. Returns its CSRF token so open live connections can be closed too. */
export async function deleteUserSession(userId: number, id: string): Promise<string | null> {
	const [row] = await sql`DELETE FROM sessions WHERE id = ${id} AND user_id = ${userId} RETURNING csrf`;
	return row ? row.csrf : null;
}

/** Ends every session of this user but the one given by its cookie token. Returns their CSRF tokens. */
export async function deleteOtherSessions(userId: number, keepToken: string): Promise<string[]> {
	const rows = await sql`DELETE FROM sessions WHERE user_id = ${userId} AND id <> ${hashToken(keepToken)} RETURNING csrf`;
	return rows.map((r: { csrf: string }) => r.csrf);
}

/** Every account, for the Accounts page. */
export async function listUsers(): Promise<User[]> {
	const rows = await sql`SELECT ${userColumns()} FROM users ORDER BY username`;
	return rows.map(toUser);
}

/** Hosts a limited account may see. Empty for an account that sees every host. */
export async function userHosts(userId: number): Promise<number[]> {
	const rows = await sql`SELECT host_id FROM user_hosts WHERE user_id = ${userId} ORDER BY host_id`;
	return rows.map((r: { host_id: number | string }) => Number(r.host_id));
}

/** Host lists of every account, keyed by user id. */
export async function allUserHosts(): Promise<Map<number, number[]>> {
	const rows = await sql`SELECT user_id, host_id FROM user_hosts ORDER BY host_id`;
	const out = new Map<number, number[]>();
	for (const r of rows as { user_id: number | string; host_id: number | string }[]) {
		const list = out.get(Number(r.user_id)) ?? [];
		list.push(Number(r.host_id));
		out.set(Number(r.user_id), list);
	}
	return out;
}

/** Sets the role and which hosts an account sees. Admins see every host, so their list is cleared. */
export async function setAccess(userId: number, role: Role, allHosts: boolean, hostIds: number[]): Promise<void> {
	const all = role === "admin" || allHosts;
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`UPDATE users SET role = ${role}, all_hosts = ${all ? 1 : 0} WHERE id = ${userId}`;
			await tx`DELETE FROM user_hosts WHERE user_id = ${userId}`;
			if (!all) for (const hostId of new Set(hostIds)) await tx`INSERT INTO user_hosts (user_id, host_id) VALUES (${userId}, ${hostId})`;
		}),
	);
}

/** An invited account: no password or authenticator until the invite link is used. */
export async function createInvitedUser(input: { username: string; role: Role; allHosts: boolean; hostIds: number[] }): Promise<User> {
	const [row] = await sql`
		INSERT INTO users (username, password_hash, totp_secret, role)
		VALUES (${input.username}, '', '', ${input.role})
		RETURNING id`;
	const id = Number(row.id);
	await setAccess(id, input.role, input.allHosts, input.hostIds);
	return (await getUser(id))!;
}

export async function setDisabled(userId: number, disabled: boolean): Promise<void> {
	await sql`UPDATE users SET disabled = ${disabled ? 1 : 0} WHERE id = ${userId}`;
}

export async function deleteUser(userId: number): Promise<void> {
	await sql`DELETE FROM users WHERE id = ${userId}`;
}

/** Admins that can still sign in: enabled and set up. The last one must stay. */
export async function countActiveAdmins(): Promise<number> {
	const [row] = await sql`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND password_hash <> ''`;
	return Number(row.n);
}

/** Ends every session of one account. Returns their CSRF tokens so open live connections close too. */
export async function deleteUserSessions(userId: number): Promise<string[]> {
	const rows = await sql`DELETE FROM sessions WHERE user_id = ${userId} RETURNING csrf`;
	return rows.map((r: { csrf: string }) => r.csrf);
}

export type InviteKind = "invite" | "reset";

const INVITE_MS = 24 * 3_600_000;

/**
 * Makes a one-time link token for an account, valid for 24 hours. An earlier link of the account stops working.
 * A reset also clears the password and authenticator and ends the account's sessions, so only the new link can sign in.
 */
export async function createInvite(userId: number, kind: InviteKind, createdBy: number): Promise<{ token: string; expiresAt: string; csrfs: string[] }> {
	const token = randomToken();
	const expires = new Date(Date.now() + INVITE_MS);
	let csrfs: string[] = [];
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`DELETE FROM user_invites WHERE user_id = ${userId}`;
			if (kind === "reset") {
				await tx`UPDATE users SET password_hash = '', totp_secret = '', totp_last_step = 0 WHERE id = ${userId}`;
				const rows = await tx`DELETE FROM sessions WHERE user_id = ${userId} RETURNING csrf`;
				csrfs = rows.map((r: { csrf: string }) => r.csrf);
			}
			await tx`
			INSERT INTO user_invites (token_hash, user_id, kind, expires_at, created_by)
			VALUES (${hashToken(token)}, ${userId}, ${kind}, ${timestamp(expires)}, ${createdBy})`;
		}),
	);
	return { token, expiresAt: expires.toISOString(), csrfs };
}

export interface Invite {
	userId: number;
	username: string;
	kind: InviteKind;
	expiresAt: string;
}

/** The account a link is for, while the link is unused and not expired. A disabled account's link does not open. */
export async function findInvite(token: string): Promise<Invite | null> {
	const [row] = await sql`
		SELECT i.user_id, u.username, i.kind, i.expires_at FROM user_invites i JOIN users u ON u.id = i.user_id
		WHERE i.token_hash = ${hashToken(token)} AND i.expires_at > ${timestamp(new Date())} AND u.disabled = 0`;
	if (!row) return null;
	return { userId: Number(row.user_id), username: row.username, kind: row.kind, expiresAt: iso(row.expires_at) };
}

/** When the account's open link expires, or null when it has none. */
export async function pendingInvites(): Promise<Map<number, { kind: InviteKind; expiresAt: string }>> {
	const rows = await sql`SELECT user_id, kind, expires_at FROM user_invites WHERE expires_at > ${timestamp(new Date())}`;
	return new Map(
		rows.map((r: { user_id: number | string; kind: InviteKind; expires_at: Date | string }) => [
			Number(r.user_id),
			{ kind: r.kind, expiresAt: iso(r.expires_at) },
		]),
	);
}

/**
 * Uses a link once: sets the password and authenticator of its account. Fails when the link was used, replaced or expired
 * in the meantime, so two tabs cannot both use it.
 */
export async function acceptInvite(token: string, input: { passwordHash: string; totpSecret: string; step: number }): Promise<number | null> {
	return withWriteLock(() =>
		sql.begin(async (tx) => {
			const [row] = await tx`
			DELETE FROM user_invites WHERE token_hash = ${hashToken(token)} AND expires_at > ${timestamp(new Date())} RETURNING user_id`;
			if (!row) return null;
			const userId = Number(row.user_id);
			const updated = await tx`
			UPDATE users SET password_hash = ${input.passwordHash}, totp_secret = ${input.totpSecret}, totp_last_step = ${input.step}
			WHERE id = ${userId} AND disabled = 0 RETURNING id`;
			if (updated.length === 0) throw new Error("account disabled");
			return userId;
		}),
	).catch((err) => {
		if (err instanceof Error && err.message === "account disabled") return null;
		throw err;
	});
}

export async function deleteExpiredInvites(): Promise<void> {
	await sql`DELETE FROM user_invites WHERE expires_at <= ${timestamp(new Date())}`;
}

/** The hosts a live job runs on, so the live socket only follows jobs of hosts the account may see. A transfer belongs to both its hosts. */
export async function jobHosts(kind: string, id: number): Promise<number[]> {
	let rows: { host_id: number | string | null }[] = [];
	if (kind === "deploy") rows = await sql`SELECT s.host_id FROM stack_deploys d JOIN stacks s ON s.id = d.stack_id WHERE d.id = ${id}`;
	else if (kind === "backup") rows = await sql`SELECT s.host_id FROM backups b JOIN stacks s ON s.id = b.stack_id WHERE b.id = ${id}`;
	else if (kind === "task")
		rows = await sql`SELECT s.host_id FROM backup_tasks t JOIN backups b ON b.id = t.backup_id JOIN stacks s ON s.id = b.stack_id WHERE t.id = ${id}`;
	else if (kind === "transfer")
		rows = await sql`
			SELECT s.host_id FROM backup_transfers t JOIN backups b ON b.id = t.backup_id JOIN stacks s ON s.id = b.stack_id WHERE t.id = ${id}
			UNION SELECT target_host_id AS host_id FROM backup_transfers WHERE id = ${id}`;
	else if (kind === "move")
		rows = await sql`
			SELECT s.host_id FROM stack_moves m JOIN stacks s ON s.id = m.source_stack_id WHERE m.id = ${id}
			UNION SELECT target_host_id AS host_id FROM stack_moves WHERE id = ${id}`;
	else if (kind === "sharebackup") rows = await sql`SELECT sh.host_id FROM share_backups b JOIN shares sh ON sh.id = b.share_id WHERE b.id = ${id}`;
	else if (kind === "sharetask") rows = await sql`SELECT sh.host_id FROM share_backup_tasks t JOIN shares sh ON sh.id = t.share_id WHERE t.id = ${id}`;
	return rows.map((r) => Number(r.host_id));
}

/** The CSRF tokens of an account's sessions, which name their live connections. */
export async function userSessionCsrfs(userId: number): Promise<string[]> {
	const rows = await sql`SELECT csrf FROM sessions WHERE user_id = ${userId}`;
	return rows.map((r: { csrf: string }) => r.csrf);
}
