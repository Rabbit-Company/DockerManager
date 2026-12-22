import { expect, test } from "bun:test";
import { generateTOTP, generateTOTPSecret } from "@rabbit-company/totp";
import { completeMfa, createSession, findLogin, listSessions } from "../src/controller/db/users.ts";
import { verifyPassword } from "../src/controller/lib/crypto.ts";
import { readPreferences } from "../src/controller/routes/web/settings.ts";
import { describeAgent } from "../src/controller/ssr/pages/settings.ts";
import { cookieFrom, form, get, post, signIn, testApp } from "./helpers.ts";

const DISPLAY = { network_unit: "bytes", size_unit: "iec", theme: "dark", time_zone: "America/New_York", clock: "12h", chart_range: "24h" };

test("network traffic reads in bits by default and every display choice is saved per account", async () => {
	const { app } = testApp();
	const user = await signIn(app);

	const before = await (await get(app, "/settings", user.cookie)).text();
	expect(before).toContain('<meta name="network-unit" content="bits" />');
	expect(before).toContain('<meta name="color-scheme" content="dark light" />');
	expect(before).toMatch(/value="bits"\s+checked/);
	expect(before).not.toContain("data-theme");

	const bad = await post(app, "/settings", { _csrf: user.csrf, ...DISPLAY, time_zone: "Mars/Olympus" }, user.cookie);
	expect(bad.status).toBe(303);
	expect(await (await get(app, "/settings", user.cookie)).text()).toContain("Nothing was saved.");

	const res = await post(app, "/settings", { _csrf: user.csrf, ...DISPLAY }, user.cookie);
	expect(res.status).toBe(303);
	const after = await (await get(app, "/", user.cookie)).text();
	expect(after).toMatch(/<html lang="en"\s+data-theme="dark">/);
	expect(after).toContain('<meta name="color-scheme" content="dark" />');
	expect(after).toContain('<meta name="network-unit" content="bytes" />');
	expect(after).toContain('<meta name="size-unit" content="iec" />');
	expect(after).toContain('<meta name="clock" content="12h" />');
	expect(after).toContain('<meta name="time-zone" content="America/New_York" />');
	expect(after).toContain('href="/settings"');

	const other = await signIn(app);
	expect(await (await get(app, "/", other.cookie)).text()).toContain('<meta name="size-unit" content="binary" />');
});

test("the Display form only takes known choices", () => {
	expect(readPreferences(form(DISPLAY) as unknown as FormData)).toEqual({
		networkUnit: "bytes",
		sizeUnit: "iec",
		theme: "dark",
		timeZone: "America/New_York",
		clock: "12h",
		chartRange: "24h",
	});
	const data = (values: Record<string, string>) => {
		const f = new FormData();
		for (const [k, v] of Object.entries(values)) f.set(k, v);
		return f;
	};
	expect(readPreferences(data({ ...DISPLAY, time_zone: "" }))!.timeZone).toBeNull();
	expect(readPreferences(data({ ...DISPLAY, chart_range: "2h" }))).toBeNull();
	expect(readPreferences(data({ ...DISPLAY, theme: "blue" }))).toBeNull();
});

test("changing the password checks the current one and signs out other sessions", async () => {
	const { app } = testApp();
	const user = await signIn(app);
	const second = await post(app, "/login", { username: user.username, password: user.password, next: "/" });
	expect(second.status).toBe(303);
	const wrong = await post(
		app,
		"/settings/password",
		{ _csrf: user.csrf, current: "nope", password: "a brand new passphrase", confirm: "a brand new passphrase" },
		user.cookie,
	);
	expect(wrong.status).toBe(303);
	expect(await (await get(app, "/settings", user.cookie)).text()).toContain("The current password is wrong.");

	const mismatch = await post(
		app,
		"/settings/password",
		{ _csrf: user.csrf, current: user.password, password: "a brand new passphrase", confirm: "something else entirely" },
		user.cookie,
	);
	expect(mismatch.status).toBe(303);
	expect(await (await get(app, "/settings", user.cookie)).text()).toContain("do not match");

	await post(
		app,
		"/settings/password",
		{ _csrf: user.csrf, current: user.password, password: "a brand new passphrase", confirm: "a brand new passphrase" },
		user.cookie,
	);
	const login = (await findLogin(user.username))!;
	expect(await verifyPassword("a brand new passphrase", login.passwordHash)).toBe(true);
	const sessions = await listSessions(login.user.id);
	expect(sessions).toHaveLength(1);
	expect((await get(app, "/settings", user.cookie)).status).toBe(200);
	expect((await get(app, "/settings", cookieFrom(second))).status).toBe(303);
});

test("a new authenticator needs the password and a code from the new key", async () => {
	const { app } = testApp();
	const user = await signIn(app);
	const secret = generateTOTPSecret();
	const page = await (await get(app, "/settings/authenticator", user.cookie)).text();
	expect(page).toContain("Scan the new code");

	const noPassword = await post(app, "/settings/authenticator", { _csrf: user.csrf, secret, current: "wrong", code: await generateTOTP(secret) }, user.cookie);
	expect(noPassword.status).toBe(400);
	const badCode = await post(app, "/settings/authenticator", { _csrf: user.csrf, secret, current: user.password, code: "000000" }, user.cookie);
	expect(badCode.status).toBe(400);
	expect(await badCode.text()).toContain(secret.match(/.{1,4}/g)!.join(" "));

	const ok = await post(app, "/settings/authenticator", { _csrf: user.csrf, secret, current: user.password, code: await generateTOTP(secret) }, user.cookie);
	expect(ok.status).toBe(303);
	expect(await (await get(app, "/settings", user.cookie)).text()).toContain("The new authenticator is in use.");
});

test("other sessions are listed and can be signed out one by one or all at once", async () => {
	const { app } = testApp();
	const user = await signIn(app);
	/** A second signed in browser. Its code cannot come from the same 30 second step, so the session is made directly. */
	const login = async () => {
		const token = await createSession((await findLogin(user.username))!.user.id, {
			ip: "192.0.2.7",
			userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0",
		});
		await completeMfa(token);
		return `dm_session=${encodeURIComponent(token)}`;
	};
	const a = await login();
	const id = (await findLogin(user.username))!.user.id;
	expect(await listSessions(id)).toHaveLength(2);
	const page = await (await get(app, "/settings", user.cookie)).text();
	expect(page).toContain("This browser");
	expect(page).toContain("Sign out the other session");
	expect(page).toContain("Firefox on Linux");

	const other = (await listSessions(id)).find((s) => page.includes(`value="${s.id}"`))!;
	await post(app, "/settings/sessions/end", { _csrf: user.csrf, id: other.id }, user.cookie);
	expect((await get(app, "/settings", a)).status).toBe(303);
	expect(await listSessions(id)).toHaveLength(1);

	await post(app, "/settings/sessions/end-others", { _csrf: user.csrf }, user.cookie);
	expect((await get(app, "/settings", user.cookie)).status).toBe(200);
});

test("browsers get a short readable name", () => {
	expect(describeAgent("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox on Linux");
	expect(describeAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0")).toBe(
		"Edge on Windows",
	);
	expect(describeAgent(null)).toBe("Unknown browser");
});
