import type { Web } from "@rabbit-company/web";
import { toSVG } from "@rabbit-company/qrcode";
import { generateTOTPSecret, generateTOTPURI } from "@rabbit-company/totp";
import { checkPassword, checkTotpCode, checkUsername } from "../../../shared/validate.ts";
import { APP_NAME } from "../../../shared/version.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit } from "../../db/audit.ts";
import { listHosts } from "../../db/hosts.ts";
import {
	acceptInvite,
	allUserHosts,
	completeMfa,
	countActiveAdmins,
	createInvite,
	createInvitedUser,
	createSession,
	deleteUser,
	deleteUserSessions,
	findInvite,
	getUser,
	listUsers,
	pendingInvites,
	setAccess,
	setDisabled,
	userHosts,
	userSessionCsrfs,
	type InviteKind,
	type Role,
	type User,
} from "../../db/users.ts";
import type { Hub } from "../../hub.ts";
import { sessionCookie } from "../../lib/cookies.ts";
import { hashPassword } from "../../lib/crypto.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { matchedStep } from "../../lib/totp.ts";
import { html, type SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb, type Flash } from "../../ssr/layout.ts";
import { accountPage, accountsPage, inviteGonePage, invitePage, newAccountPage, ROLE_NAME, type AccessValues } from "../../ssr/pages/accounts.ts";
import type { AppContext, AppState } from "../../types.ts";
import { closeBrowserSession, reconnectBrowserSessions } from "../api/agent.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

interface LinkFlash extends Flash {
	link?: { url: string; kind: InviteKind; expiresAt: string };
}

const ACCOUNTS: Crumb = { label: "Accounts", href: "/accounts" };
const ROLES = new Set<Role>(["admin", "operator", "viewer"]);

/** Reads the role and host fields. Hosts that do not exist are dropped. */
export function readAccess(form: FormData, knownHosts: Set<number>): AccessValues | string {
	const role = field(form, "role") as Role;
	if (!ROLES.has(role)) return "Choose a role.";
	const scope = field(form, "hosts");
	if (scope !== "all" && scope !== "chosen") return "Choose which hosts the account sees.";
	const hostIds = form
		.getAll("host")
		.map((v) => Number(v))
		.filter((id) => knownHosts.has(id));
	if (role !== "admin" && scope === "chosen" && hostIds.length === 0) return "Choose at least one host, or All hosts.";
	return { role, allHosts: role === "admin" || scope === "all", hostIds };
}

function linkUrl(token: string): string {
	return `${config.server.domain}/invite/${token}`;
}

export function accountsRoutes(app: Web<AppState>, hub: Hub): void {
	async function render(auth: Auth, options: { title: string; crumbs: Crumb[]; actions?: SafeHtml; flash?: Flash | null }, content: SafeHtml, status = 200) {
		const tree = await treeHosts(hub);
		return page(shell({ ...options, section: "accounts", auth, tree, flash: options.flash === undefined ? popFlash(auth) : options.flash }, content), status);
	}

	/** The permission check closes these pages to everyone but admins already; this keeps each route safe on its own. */
	async function admin(ctx: AppContext): Promise<Auth | Response> {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		if (auth.user.role !== "admin") throw new ApiError(403, "forbidden", "Only admins can manage accounts.");
		return auth;
	}

	/** Another account, never the admin's own: changing your own role or turning yourself off could leave nobody in charge. */
	async function other(ctx: AppContext, auth: Auth): Promise<User> {
		const user = await getUser(intParam(ctx.params.uid));
		if (!user) throw notFound("This account does not exist.");
		if (user.id === auth.user.id) throw new ApiError(400, "self", "Change your own account in Settings. Another admin can change your role.");
		return user;
	}

	/** An admin that can sign in keeps the controller manageable, so the last one cannot be taken away. */
	async function keepAnAdmin(user: User): Promise<void> {
		if (user.role === "admin" && !user.disabled && !user.pending && (await countActiveAdmins()) <= 1) {
			throw new ApiError(400, "last_admin", "This is the last admin that can sign in. Make another account an admin first.");
		}
	}

	const hostSet = async () => new Set((await listHosts()).map((h) => h.id));

	app.get("/accounts", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		const names = new Map((await listHosts()).map((h) => [h.id, h.name]));
		const hostLists = await allUserHosts();
		const links = await pendingInvites();
		const rows = (await listUsers()).map((user) => ({
			user,
			hosts: (hostLists.get(user.id) ?? []).map((id) => names.get(id) ?? `host ${id}`),
			link: links.get(user.id) ?? null,
		}));
		return render(
			auth,
			{
				title: "Accounts",
				crumbs: [{ label: "Datacenter", href: "/" }, { label: "Accounts" }],
				actions: html`<a class="button primary" href="/accounts/new">New account</a>`,
			},
			accountsPage({ rows, me: auth.user.id }),
		);
	});

	app.get("/accounts/new", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		return render(
			auth,
			{ title: "New account", crumbs: [{ label: "Datacenter", href: "/" }, ACCOUNTS, { label: "New" }] },
			newAccountPage({ values: { role: "viewer", allHosts: true, hostIds: [] }, hosts: await listHosts(), csrf: auth.session.csrf }),
		);
	});

	app.post("/accounts", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const hosts = await listHosts();
		const rawName = field(form, "username");
		const access = readAccess(form, new Set(hosts.map((h) => h.id)));
		const again = (error: string, values: AccessValues) =>
			render(
				auth,
				{ title: "New account", crumbs: [{ label: "Datacenter", href: "/" }, ACCOUNTS, { label: "New" }], flash: null },
				newAccountPage({ values: { ...values, username: rawName }, hosts, csrf: auth.session.csrf, error }),
				400,
			);
		const fallback: AccessValues = { role: "viewer", allHosts: true, hostIds: [] };
		if (typeof access === "string") return again(access, fallback);
		const username = checkUsername(rawName);
		if (!username.ok) return again(username.error, access);
		let user: User;
		try {
			user = await createInvitedUser({ username: username.value, ...access });
		} catch {
			return again("An account with this username exists already.", access);
		}
		const link = await createInvite(user.id, "invite", auth.user.id);
		await audit({ userId: auth.user.id, action: "account.create", target: user.username, detail: describe(user.role, access), ip: clientIp(ctx) });
		flash(auth, {
			kind: "ok",
			text: `Created ${user.username}. Send them the link.`,
			link: { url: linkUrl(link.token), kind: "invite", expiresAt: link.expiresAt },
		} as LinkFlash);
		return redirect(`/accounts/${user.id}`);
	});

	app.get("/accounts/:uid", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		const user = await getUser(intParam(ctx.params.uid));
		if (!user) throw notFound("This account does not exist.");
		const note = popFlash<LinkFlash>(auth);
		return render(
			auth,
			{ title: user.username, crumbs: [{ label: "Datacenter", href: "/" }, ACCOUNTS, { label: user.username }], flash: note },
			accountPage({
				user,
				values: { role: user.role, allHosts: user.allHosts, hostIds: await userHosts(user.id) },
				hosts: await listHosts(),
				csrf: auth.session.csrf,
				self: user.id === auth.user.id,
				link: note?.link ?? null,
				pendingLink: (await pendingInvites()).get(user.id) ?? null,
			}),
		);
	});

	app.post("/accounts/:uid", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const user = await other(ctx, auth);
		const access = readAccess(form, await hostSet());
		if (typeof access === "string") {
			flash(auth, { kind: "error", text: access });
			return redirect(`/accounts/${user.id}`);
		}
		if (access.role !== "admin") await keepAnAdmin(user);
		await setAccess(user.id, access.role, access.allHosts, access.hostIds);
		reconnectBrowserSessions(await userSessionCsrfs(user.id));
		await audit({ userId: auth.user.id, action: "account.access", target: user.username, detail: describe(access.role, access), ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: `Saved ${user.username}'s access.` });
		return redirect(`/accounts/${user.id}`);
	});

	app.post("/accounts/:uid/link", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const user = await other(ctx, auth);
		const kind: InviteKind = user.pending ? "invite" : "reset";
		if (kind === "reset") await keepAnAdmin(user);
		const link = await createInvite(user.id, kind, auth.user.id);
		for (const csrf of link.csrfs) closeBrowserSession(csrf);
		await audit({ userId: auth.user.id, action: kind === "invite" ? "account.invite" : "account.reset", target: user.username, ip: clientIp(ctx) });
		flash(auth, {
			kind: "ok",
			text: kind === "invite" ? "Made a new invite link. The old one no longer works." : `Reset ${user.username}. They are signed out until they use the link.`,
			link: { url: linkUrl(link.token), kind, expiresAt: link.expiresAt },
		} as LinkFlash);
		return redirect(`/accounts/${user.id}`);
	});

	for (const [path, off] of [
		["disable", true],
		["enable", false],
	] as const) {
		app.post(`/accounts/:uid/${path}`, async (ctx) => {
			const auth = await admin(ctx);
			if (auth instanceof Response) return auth;
			checkCsrf(auth, await formData(ctx));
			const user = await other(ctx, auth);
			if (off) await keepAnAdmin(user);
			await setDisabled(user.id, off);
			if (off) for (const csrf of await deleteUserSessions(user.id)) closeBrowserSession(csrf);
			await audit({ userId: auth.user.id, action: off ? "account.disable" : "account.enable", target: user.username, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: off ? `Turned off ${user.username} and signed them out.` : `Turned on ${user.username}.` });
			return redirect(`/accounts/${user.id}`);
		});
	}

	app.post("/accounts/:uid/delete", async (ctx) => {
		const auth = await admin(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const user = await other(ctx, auth);
		if (field(form, "confirm").trim().toLowerCase() !== user.username) {
			flash(auth, { kind: "error", text: "Type the username to delete the account." });
			return redirect(`/accounts/${user.id}`);
		}
		await keepAnAdmin(user);
		for (const csrf of await deleteUserSessions(user.id)) closeBrowserSession(csrf);
		await deleteUser(user.id);
		await audit({ userId: auth.user.id, action: "account.delete", target: user.username, detail: ROLE_NAME[user.role], ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: `Deleted ${user.username}.` });
		return redirect("/accounts");
	});

	function inviteForm(username: string, kind: InviteKind, error?: string, secret = generateTOTPSecret()): Response {
		const uri = generateTOTPURI({ accountName: username, issuer: APP_NAME, secret });
		return page(invitePage({ username, kind, secret, qr: toSVG(uri, { scale: 4 }), error }), error ? 400 : 200);
	}

	app.get("/invite/:token", async (ctx) => {
		const invite = await findInvite(ctx.params.token ?? "");
		if (!invite) return page(inviteGonePage(), 404);
		return inviteForm(invite.username, invite.kind);
	});

	app.post("/invite/:token", async (ctx) => {
		const token = ctx.params.token ?? "";
		const invite = await findInvite(token);
		if (!invite) return page(inviteGonePage(), 404);
		const form = await formData(ctx);
		const secret = field(form, "secret");
		if (!/^[A-Z2-7]{16,128}$/.test(secret)) return inviteForm(invite.username, invite.kind, "The authenticator key was damaged. Scan the new code.");
		const password = checkPassword(field(form, "password"));
		if (!password.ok) return inviteForm(invite.username, invite.kind, password.error, secret);
		const code = checkTotpCode(field(form, "code"));
		const step = code.ok ? await matchedStep(code.value, secret) : null;
		if (step === null) return inviteForm(invite.username, invite.kind, "That code did not work. Check the time on your phone and try the next code.", secret);
		const userId = await acceptInvite(token, { passwordHash: await hashPassword(password.value), totpSecret: secret, step });
		if (userId === null) return page(inviteGonePage(), 404);
		const session = await createSession(userId, { ip: clientIp(ctx), userAgent: ctx.req.headers.get("User-Agent") });
		await completeMfa(session);
		await audit({ userId, action: invite.kind === "invite" ? "account.invite.accept" : "account.reset.accept", target: invite.username, ip: clientIp(ctx) });
		return redirect("/", [sessionCookie(session, config.auth.sessionDays * 86_400)]);
	});
}

function describe(role: Role, access: AccessValues): string {
	return `${ROLE_NAME[role]}, ${access.allHosts ? "all hosts" : `hosts ${access.hostIds.join(", ")}`}`;
}
