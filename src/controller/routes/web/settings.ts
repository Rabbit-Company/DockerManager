import type { Web } from "@rabbit-company/web";
import { toSVG } from "@rabbit-company/qrcode";
import { generateTOTPSecret, generateTOTPURI } from "@rabbit-company/totp";
import { isClock, isSizeUnit, isTheme, isTimeZone } from "../../../shared/display.ts";
import { isNetworkUnit } from "../../../shared/units.ts";
import { checkPassword, checkTotpCode } from "../../../shared/validate.ts";
import { APP_NAME } from "../../../shared/version.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { audit } from "../../db/audit.ts";
import { isRange } from "../../db/metrics.ts";
import {
	deleteOtherSessions,
	deleteUserSession,
	listSessions,
	passwordHash,
	savePreferences,
	setPasswordHash,
	setTotpSecret,
	type Preferences,
} from "../../db/users.ts";
import type { Hub } from "../../hub.ts";
import { hashPassword, hashToken, verifyPassword } from "../../lib/crypto.ts";
import { matchedStep } from "../../lib/totp.ts";
import { shell, type Flash } from "../../ssr/layout.ts";
import { authenticatorPage, settingsPage } from "../../ssr/pages/settings.ts";
import type { AppContext, AppState } from "../../types.ts";
import { closeBrowserSession } from "../api/agent.ts";
import { flash, popFlash, requireAuth, treeHosts } from "./common.ts";

/** Reads the Display form. Null when a value is not one of the choices, which only a hand made request sends. */
export function readPreferences(form: FormData): Preferences | null {
	const networkUnit = field(form, "network_unit");
	const sizeUnit = field(form, "size_unit");
	const theme = field(form, "theme");
	const zone = field(form, "time_zone");
	const clock = field(form, "clock");
	const chartRange = field(form, "chart_range");
	if (!isNetworkUnit(networkUnit) || !isSizeUnit(sizeUnit) || !isTheme(theme) || !isClock(clock) || !isRange(chartRange)) return null;
	if (zone !== "" && !isTimeZone(zone)) return null;
	return { networkUnit, sizeUnit, theme, timeZone: zone === "" ? null : zone, clock, chartRange };
}

export function settingsRoutes(app: Web<AppState>, hub: Hub): void {
	const crumbs = [{ label: "Settings", href: "/settings" }];
	const user = (auth: Auth, ctx: AppContext) => ({ userId: auth.user.id, ip: clientIp(ctx) });
	const back = (auth: Auth, value: Flash) => {
		flash(auth, value);
		return redirect("/settings");
	};
	const endSessions = (csrfs: string[]) => {
		for (const csrf of csrfs) closeBrowserSession(csrf);
	};

	app.get("/settings", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const sessions = await listSessions(auth.user.id);
		return page(
			shell(
				{ title: "Settings", section: "settings", auth, tree: await treeHosts(hub), flash: popFlash(auth) },
				settingsPage({ csrf: auth.session.csrf, prefs: auth.user.prefs, sessions, currentSession: hashToken(auth.token) }),
			),
		);
	});

	app.post("/settings", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const prefs = readPreferences(form);
		if (!prefs) return back(auth, { kind: "error", text: "Some settings were not valid choices. Nothing was saved." });
		await savePreferences(auth.user.id, prefs);
		const changed = (Object.keys(prefs) as (keyof Preferences)[]).filter((k) => prefs[k] !== auth.user.prefs[k]);
		await audit({ ...user(auth, ctx), action: "account.settings", target: changed.map((k) => `${k}=${prefs[k] ?? "controller"}`).join(", ") || "no change" });
		return back(auth, { kind: "ok", text: "Settings saved." });
	});

	app.post("/settings/password", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const hash = await passwordHash(auth.user.id);
		if (!hash || !(await verifyPassword(field(form, "current"), hash))) {
			await audit({ ...user(auth, ctx), action: "account.password", ok: false });
			return back(auth, { kind: "error", text: "The current password is wrong. Nothing was changed." });
		}
		const password = checkPassword(field(form, "password"));
		if (!password.ok) return back(auth, { kind: "error", text: `The new password was not changed. ${password.error}` });
		if (password.value !== field(form, "confirm")) return back(auth, { kind: "error", text: "The two new passwords do not match. Nothing was changed." });
		await setPasswordHash(auth.user.id, await hashPassword(password.value));
		const ended = await deleteOtherSessions(auth.user.id, auth.token);
		endSessions(ended);
		await audit({ ...user(auth, ctx), action: "account.password", target: `${ended.length} other session(s) ended` });
		return back(auth, {
			kind: "ok",
			text:
				ended.length > 0 ? `Password changed. ${ended.length} other ${ended.length === 1 ? "session was" : "sessions were"} signed out.` : "Password changed.",
		});
	});

	const authenticatorForm = async (auth: Auth, secret: string, error?: string) => {
		const uri = generateTOTPURI({ accountName: auth.user.username, issuer: APP_NAME, secret });
		return page(
			shell(
				{
					title: "New authenticator",
					section: "settings",
					crumbs,
					auth,
					tree: await treeHosts(hub),
					flash: error ? { kind: "error", text: error } : null,
				},
				authenticatorPage({ csrf: auth.session.csrf, secret, qr: toSVG(uri, { scale: 4 }) }),
			),
			error ? 400 : 200,
		);
	};

	app.get("/settings/authenticator", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return authenticatorForm(auth, generateTOTPSecret());
	});

	app.post("/settings/authenticator", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const secret = field(form, "secret");
		if (!/^[A-Z2-7]{16,128}$/.test(secret)) return authenticatorForm(auth, generateTOTPSecret(), "The authenticator key was damaged. Scan the new code.");
		const hash = await passwordHash(auth.user.id);
		if (!hash || !(await verifyPassword(field(form, "current"), hash))) {
			await audit({ ...user(auth, ctx), action: "account.totp", ok: false });
			return authenticatorForm(auth, secret, "The current password is wrong. Your old authenticator still works.");
		}
		const code = checkTotpCode(field(form, "code"));
		const step = code.ok ? await matchedStep(code.value, secret) : null;
		if (step === null) return authenticatorForm(auth, secret, "That code did not work. Check the time on your phone and try the next code.");
		await setTotpSecret(auth.user.id, secret, step);
		await audit({ ...user(auth, ctx), action: "account.totp" });
		return back(auth, { kind: "ok", text: "The new authenticator is in use. Codes from the old one no longer work." });
	});

	app.post("/settings/sessions/end", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const id = field(form, "id");
		if (id === hashToken(auth.token)) return back(auth, { kind: "error", text: "Use Sign out in the menu to end this session." });
		const csrf = await deleteUserSession(auth.user.id, id);
		if (csrf === null) return back(auth, { kind: "error", text: "That session had already ended." });
		endSessions([csrf]);
		await audit({ ...user(auth, ctx), action: "account.session.end" });
		return back(auth, { kind: "ok", text: "That session was signed out." });
	});

	app.post("/settings/sessions/end-others", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const ended = await deleteOtherSessions(auth.user.id, auth.token);
		endSessions(ended);
		await audit({ ...user(auth, ctx), action: "account.session.end", target: `${ended.length} other session(s)` });
		return back(auth, { kind: "ok", text: ended.length === 0 ? "There were no other sessions." : "Every other session was signed out." });
	});
}
