import { isClock, isSizeUnit, isTheme, isTimeZone, type Clock, type SizeUnit, type Theme } from "../../shared/display.ts";
import { isNetworkUnit, type NetworkUnit } from "../../shared/units.ts";
import { config } from "../config.ts";
import { hashToken, randomToken } from "../lib/crypto.ts";
import { iso, sql, timestamp } from "./index.ts";
import { isRange, type Range } from "./metrics.ts";

export type Role = "admin" | "operator" | "viewer";

export interface User {
	id: number;
	username: string;
	role: Role;
	createdAt: string;
	prefs: Preferences;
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

export async function countUsers(): Promise<number> {
	const [row] = await sql`SELECT COUNT(*) AS n FROM users`;
	return Number(row.n);
}

export async function createUser(input: { username: string; passwordHash: string; totpSecret: string; role: Role }): Promise<User> {
	const [row] = await sql`
		INSERT INTO users (username, password_hash, totp_secret, role)
		VALUES (${input.username}, ${input.passwordHash}, ${input.totpSecret}, ${input.role})
		RETURNING id, username, role, created_at, network_unit, size_unit, theme, time_zone, clock, chart_range`;
	return toUser(row);
}

export async function getUser(id: number): Promise<User | null> {
	const [row] = await sql`SELECT id, username, role, created_at, network_unit, size_unit, theme, time_zone, clock, chart_range FROM users WHERE id = ${id}`;
	return row ? toUser(row) : null;
}

export async function findLogin(username: string): Promise<{ user: User; passwordHash: string } | null> {
	const [row] =
		await sql`SELECT id, username, role, created_at, network_unit, size_unit, theme, time_zone, clock, chart_range, password_hash FROM users WHERE username = ${username}`;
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
