import { AsyncLocalStorage } from "node:async_hooks";
import { currentAuth } from "./auth.ts";
import { findSessionByCsrf, getUser, jobHosts, userHosts, type Role, type User } from "./db/users.ts";
import { ApiError, notFound } from "./lib/errors.ts";
import type { AppMiddleware } from "./types.ts";

/**
 * What a request needs. Viewers look, operators also run what exists (containers, stacks, backups, image updates),
 * admins also change hosts, storage, the network, the controller and its accounts.
 */
export type Level = "view" | "operate" | "admin";

export interface Access {
	userId: number;
	role: Role;
	/** Admins and accounts set to every host see all hosts, and so the pages about all of them. */
	allHosts: boolean;
	hosts: ReadonlySet<number>;
}

const RANK: Record<Level, number> = { view: 1, operate: 2, admin: 3 };
const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export function can(access: Access, level: Level): boolean {
	return ROLE_RANK[access.role] >= RANK[level];
}

export function canSeeHost(access: Access, hostId: number): boolean {
	return access.allHosts || access.hosts.has(hostId);
}

export async function accessOf(user: User): Promise<Access> {
	const allHosts = user.role === "admin" || user.allHosts;
	return { userId: user.id, role: user.role, allHosts, hosts: new Set(allHosts ? [] : await userHosts(user.id)) };
}

export interface Rule {
	level: Level;
	/** A page about every host at once, closed to accounts limited to some hosts. */
	wide?: boolean;
}

type Method = "GET" | "POST";

const HOST = String.raw`/hosts/\d+`;
const STACK = String.raw`${HOST}/stacks/\d+`;
const SEG = "[^/]+";

/** The first rule that matches a request applies. A GET matching none needs view, any other request needs admin. */
const RULES: [Method, RegExp, Rule][] = [
	// Running what exists.
	["POST", new RegExp(`^${HOST}/containers/${SEG}/(action|remove)$`), { level: "operate" }],
	["POST", new RegExp(`^${HOST}/images/remove$`), { level: "operate" }],
	["POST", new RegExp(`^${HOST}/stacks$`), { level: "operate" }],
	["POST", new RegExp(`^${STACK}/(action|save|remove|schedule|updates|updates/check|transfer|backups)$`), { level: "operate" }],
	["POST", new RegExp(`^${STACK}/versions/\\d+/restore$`), { level: "operate" }],
	["POST", new RegExp(`^${STACK}/backups/\\d+/(delete|restore|verify|transfer)$`), { level: "operate" }],
	["POST", new RegExp(`^${HOST}/system/check$`), { level: "operate" }],
	["POST", /^\/updates\/check$/, { level: "operate" }],
	["GET", new RegExp(`^${HOST}/stacks/new$`), { level: "operate" }],
	["GET", new RegExp(`^${STACK}/(remove|transfer)$`), { level: "operate" }],
	["GET", new RegExp(`^${STACK}/backups/\\d+/(restore|transfer)$`), { level: "operate" }],
	["GET", new RegExp(`^${HOST}/containers/${SEG}/(remove|console)$`), { level: "operate" }],

	// Everyone's own settings.
	["POST", /^\/settings(\/.*)?$/, { level: "view" }],

	// Forms that only lead to admin changes, and pages that show what only admins should see.
	["GET", /^\/hosts\/new$/, { level: "admin" }],
	["GET", new RegExp(`^${HOST}/(join|remove)$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/disks/(new|import)$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/disks/arrays/${SEG}/(add|delete|remove/${SEG}|replace/${SEG})$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/shares/(new|users(/.*)?)$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/shares/\\d+/(delete|destination|connect|files(/.*)?)$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/shares/\\d+/backups/\\d+/(browse|restore)$`), { level: "admin" }],
	["GET", new RegExp(`^${HOST}/system/(reboot|upgrade)$`), { level: "admin" }],
	["GET", /^\/(audit|registries|accounts(\/.*)?)$/, { level: "admin" }],
	["GET", /^\/backups\/destinations\/(\d+|new)$/, { level: "admin" }],
	["GET", /^\/alerts\/channels\/(\d+|new)$/, { level: "admin" }],
	["GET", /^\/ups\/\d+\/edit$/, { level: "admin" }],

	// UPS units power many hosts at once.
	["GET", /^\/ups(\/.*)?$/, { level: "view", wide: true }],
	// Checks open a port on agents for a moment and send test data between them, so they run, not reconfigure.
	["POST", /^\/network\/check$/, { level: "operate" }],
];

export function requiredRule(method: string, path: string): Rule {
	const m: Method | null = method === "GET" || method === "HEAD" ? "GET" : method === "POST" ? "POST" : null;
	if (m === null) return { level: "admin" };
	for (const [ruleMethod, pattern, rule] of RULES) if (ruleMethod === m && pattern.test(path)) return rule;
	return { level: m === "GET" ? "view" : "admin" };
}

/** Pages anyone may open, and endpoints with their own checks: sign in, invites, the agent's, and the live socket. */
const PUBLIC = /^\/(health|favicon\.svg|assets\/.*|login(\/2fa)?|logout|setup|invite\/[^/]+|install\.sh|downloads\/[^/]+|api\/agent\/.*|ws)$/;

export function isPublic(path: string): boolean {
	return PUBLIC.test(path);
}

/** The host a path is about. A segment that is not plain digits names no host, and its route answers not found. */
export function hostOfPath(path: string): number | null {
	const match = /^\/hosts\/([^/]+)(\/|$)/.exec(path);
	return match && /^[1-9]\d{0,15}$/.test(match[1]!) ? Number(match[1]) : null;
}

/**
 * The path as the router reads it: decoded, with repeated slashes and a trailing slash dropped, so /audit/, //audit and
 * /%61udit are checked as /audit. Null for a path that cannot be decoded or has . or .. segments.
 */
export function normalPath(raw: string): string | null {
	let path: string;
	try {
		path = decodeURIComponent(raw);
	} catch {
		return null;
	}
	path = path.replace(/\/{2,}/g, "/");
	if (path.length > 1) path = path.replace(/\/+$/, "");
	if (/(^|\/)\.\.?(\/|$)/.test(path) || /[\\\0]/.test(path)) return null;
	return path;
}

const MESSAGE: Record<Level, string> = {
	view: "Sign in first.",
	operate: "Your account can only look. Ask an admin to make this change.",
	admin: "Only admins can make this change.",
};

const requests = new AsyncLocalStorage<{ access?: Access }>();

/** What the signed in user of this request may do, or null outside a signed in request (background work sees everything). */
export function currentAccess(): Access | null {
	return requests.getStore()?.access ?? null;
}

/** Keeps only the hosts the user of this request may see. */
export function visible<T>(items: T[], hostOf: (item: T) => number): T[] {
	const access = currentAccess();
	if (!access || access.allHosts) return items;
	return items.filter((item) => access.hosts.has(hostOf(item)));
}

export function seesHost(hostId: number): boolean {
	const access = currentAccess();
	return !access || canSeeHost(access, hostId);
}

/** Throws the same not found a missing host gives, so a limited account cannot learn which hosts exist. */
export function requireHost(hostId: number): void {
	if (!seesHost(hostId)) throw notFound("This host does not exist.");
}

/**
 * Checks every request before it reaches its route, so a new route is closed to viewers until a rule opens it.
 * Visitors pass on; the routes send them to sign in.
 */
export function permissions(): AppMiddleware {
	return async (ctx, next) => {
		const path = normalPath(new URL(ctx.req.url).pathname);
		if (path === null) throw notFound();
		if (isPublic(path)) return next();
		const auth = await currentAuth(ctx);
		if (!auth) return next();
		const access = await accessOf(auth.user);
		const hostId = hostOfPath(path);
		if (hostId !== null && !canSeeHost(access, hostId)) throw notFound("This host does not exist.");
		const rule = requiredRule(ctx.req.method, path);
		if (rule.wide && !access.allHosts) throw notFound();
		if (!can(access, rule.level)) throw new ApiError(403, "forbidden", MESSAGE[rule.level]);
		return requests.run({ access }, next);
	};
}

/** The access of a live socket's session, or null when the session ended or its account was disabled or reset. */
export async function sessionAccess(csrf: string): Promise<Access | null> {
	const session = await findSessionByCsrf(csrf);
	if (!session || session.mfaPending) return null;
	const user = await getUser(session.userId);
	if (!user || user.disabled || user.pending) return null;
	return accessOf(user);
}

const HOST_TOPIC = /^(host|metrics|system|disks):(\d{1,15})$/;
const JOB_TOPIC = /^(deploy|backup|task|move|transfer|sharebackup|sharetask):(\d{1,15})$/;

/** Whether a live socket may follow a topic. The topic of every host's metrics is only for accounts that see every host. */
export async function mayWatch(access: Access, topic: string): Promise<boolean> {
	// These topics only say something changed; each account fetches again the part it may see.
	if (topic === "hosts" || topic === "alerts" || topic === "activity" || topic === "network") return true;
	if (topic === "metrics") return access.allHosts;
	const host = HOST_TOPIC.exec(topic);
	if (host) return canSeeHost(access, Number(host[2]));
	const job = JOB_TOPIC.exec(topic);
	if (!job) return false;
	if (access.allHosts) return true;
	return (await jobHosts(job[1]!, Number(job[2]))).some((id) => canSeeHost(access, id));
}

const TAG = /<(form|a)\b([^>]*)>/g;
const ATTR = (name: string) => new RegExp(`\\s${name}="([^"]*)"`);

function denied(access: Access, method: string, path: string): boolean {
	const hostId = hostOfPath(path);
	if (hostId !== null && !canSeeHost(access, hostId)) return true;
	const rule = requiredRule(method, path);
	return (rule.wide === true && !access.allHosts) || !can(access, rule.level);
}

/**
 * Marks the links and forms of a page that this request's account cannot use, by the same rules the server checks,
 * so buttons for changes it may not make are hidden. The server still refuses them; this only keeps pages honest.
 */
export function markDenied(page: string): string {
	const access = currentAccess();
	if (!access || access.role === "admin") return page;
	return page.replace(TAG, (tag, name: string, attrs: string) => {
		let method = "GET";
		let target: string | undefined;
		if (name === "form") {
			if (!/\smethod="post"/i.test(attrs)) return tag;
			method = "POST";
			target = ATTR("action").exec(attrs)?.[1];
		} else target = ATTR("href").exec(attrs)?.[1];
		if (!target || !target.startsWith("/") || target.startsWith("//")) return tag;
		const path = target.replace(/&amp;/g, "&").split(/[?#]/)[0]!;
		return isPublic(path) || !denied(access, method, path) ? tag : `<${name} data-denied${attrs}>`;
	});
}

/** Whether this request's account sees every host, and so the pages and lists about all of them. */
export function seesAllHosts(): boolean {
	const access = currentAccess();
	return !access || access.allHosts;
}

/** Alerts of a host follow the host; the controller's own alerts are for accounts that see every host. */
export function seesAlert(hostId: number | null): boolean {
	const access = currentAccess();
	if (!access || access.allHosts) return true;
	return hostId !== null && access.hosts.has(hostId);
}
