import { beforeAll, describe, expect, test } from "bun:test";
import { generateTOTP } from "@rabbit-company/totp";
import { createHost, type Host } from "../src/controller/db/hosts.ts";
import { createDeploy, createStack, type Stack } from "../src/controller/db/stacks.ts";
import { findLogin, getUser, setDisabled } from "../src/controller/db/users.ts";
import { accessOf, isPublic, mayWatch, requiredRule } from "../src/controller/permissions.ts";
import { maskEnv } from "../src/shared/compose.ts";
import { intParam } from "../src/controller/routes/web/common.ts";
import { cookieFrom, get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

function intParamAccepts(value: string): boolean {
	try {
		intParam(value);
		return true;
	} catch {
		return false;
	}
}

/**
 * Every route and what it needs. A new route fails here until it is added, so its level is a choice and not an accident:
 * a GET nobody listed is open to viewers, any other request needs an admin.
 */
const LEVELS = `
	GET / view
	GET /accounts admin
	GET /accounts/:uid admin
	GET /accounts/new admin
	GET /activity view
	GET /activity/panel view
	GET /alerts view
	GET /alerts/channels/:cid admin
	GET /alerts/channels/new admin
	GET /api/agent/relay/:session/:seq/:part public
	GET /api/agent/ws public
	GET /audit admin
	GET /backups view
	GET /backups/destinations/:did admin
	GET /backups/destinations/new admin
	GET /downloads/:file public
	GET /favicon.svg public
	GET /health public
	GET /hosts/:id view
	GET /hosts/:id/containers/:cid view
	GET /hosts/:id/containers/:cid/console operate
	GET /hosts/:id/containers/:cid/remove operate
	GET /hosts/:id/disks/arrays/:md view
	GET /hosts/:id/disks/arrays/:md/add admin
	GET /hosts/:id/disks/arrays/:md/delete admin
	GET /hosts/:id/disks/arrays/:md/remove/:member admin
	GET /hosts/:id/disks/arrays/:md/replace/:member admin
	GET /hosts/:id/disks/import admin
	GET /hosts/:id/disks/job view
	GET /hosts/:id/disks/job/output.json view
	GET /hosts/:id/disks/new admin
	GET /hosts/:id/join admin
	GET /hosts/:id/metrics.json view
	GET /hosts/:id/remove admin
	GET /hosts/:id/shares/:sid view
	GET /hosts/:id/shares/:sid/backups view
	GET /hosts/:id/shares/:sid/backups/:bid view
	GET /hosts/:id/shares/:sid/backups/:bid/browse admin
	GET /hosts/:id/shares/:sid/backups/:bid/output.json view
	GET /hosts/:id/shares/:sid/backups/:bid/restore admin
	GET /hosts/:id/shares/:sid/backups/:bid/tasks/:tid view
	GET /hosts/:id/shares/:sid/backups/:bid/tasks/:tid/output.json view
	GET /hosts/:id/shares/:sid/connect admin
	GET /hosts/:id/shares/:sid/delete admin
	GET /hosts/:id/shares/:sid/destination admin
	GET /hosts/:id/shares/:sid/files admin
	GET /hosts/:id/shares/:sid/files/download admin
	GET /hosts/:id/shares/new admin
	GET /hosts/:id/shares/users/:uid admin
	GET /hosts/:id/shares/users/:uid/delete admin
	GET /hosts/:id/shares/users/new admin
	GET /hosts/:id/stacks/:sid view
	GET /hosts/:id/stacks/:sid/backups/:bid view
	GET /hosts/:id/stacks/:sid/backups/:bid/output.json view
	GET /hosts/:id/stacks/:sid/backups/:bid/restore operate
	GET /hosts/:id/stacks/:sid/backups/:bid/tasks/:tid view
	GET /hosts/:id/stacks/:sid/backups/:bid/tasks/:tid/output.json view
	GET /hosts/:id/stacks/:sid/backups/:bid/transfer operate
	GET /hosts/:id/stacks/:sid/backups/:bid/transfers/:tid view
	GET /hosts/:id/stacks/:sid/backups/:bid/transfers/:tid/output.json view
	GET /hosts/:id/stacks/:sid/deploys/:did view
	GET /hosts/:id/stacks/:sid/deploys/:did/output.json view
	GET /hosts/:id/stacks/:sid/remove operate
	GET /hosts/:id/stacks/:sid/transfer operate
	GET /hosts/:id/stacks/:sid/transfers/:mid view
	GET /hosts/:id/stacks/:sid/transfers/:mid/output.json view
	GET /hosts/:id/stacks/:sid/versions/:n view
	GET /hosts/:id/stacks/new operate
	GET /hosts/:id/system/reboot admin
	GET /hosts/:id/system/upgrade admin
	GET /hosts/:id/system/upgrade/output.json view
	GET /hosts/new admin
	GET /install.sh public
	GET /invite/:token public
	GET /login public
	GET /login/2fa public
	GET /network view
	GET /registries admin
	GET /settings view
	GET /settings/authenticator view
	GET /setup public
	GET /stacks/:sid view
	GET /updates view
	GET /ups view wide
	GET /ups/:id view wide
	GET /ups/:id/edit admin
	GET /ups/:id/history.json view wide
	GET /ws public
	POST /accounts admin
	POST /accounts/:uid admin
	POST /accounts/:uid/delete admin
	POST /accounts/:uid/disable admin
	POST /accounts/:uid/enable admin
	POST /accounts/:uid/link admin
	POST /alerts/channels admin
	POST /alerts/channels/:cid admin
	POST /alerts/channels/:cid/delete admin
	POST /alerts/channels/:cid/test admin
	POST /alerts/rules admin
	POST /api/agent/enroll public
	POST /api/agent/relay/:session/:seq/:part public
	POST /backups/destinations admin
	POST /backups/destinations/:did admin
	POST /backups/destinations/:did/delete admin
	POST /backups/destinations/:did/key admin
	POST /backups/destinations/:did/test admin
	POST /hosts admin
	POST /hosts/:id/agent/update admin
	POST /hosts/:id/containers/:cid/action operate
	POST /hosts/:id/containers/:cid/remove operate
	POST /hosts/:id/disks/arrays/:md/add admin
	POST /hosts/:id/disks/arrays/:md/check admin
	POST /hosts/:id/disks/arrays/:md/delete admin
	POST /hosts/:id/disks/arrays/:md/remove/:member admin
	POST /hosts/:id/disks/arrays/:md/replace/:member admin
	POST /hosts/:id/disks/care admin
	POST /hosts/:id/disks/create admin
	POST /hosts/:id/disks/import admin
	POST /hosts/:id/disks/management admin
	POST /hosts/:id/disks/review admin
	POST /hosts/:id/filesystems admin
	POST /hosts/:id/firewall admin
	POST /hosts/:id/firewall/disable admin
	POST /hosts/:id/firewall/keep admin
	POST /hosts/:id/firewall/undo admin
	POST /hosts/:id/images/remove operate
	POST /hosts/:id/join admin
	POST /hosts/:id/power admin
	POST /hosts/:id/remove admin
	POST /hosts/:id/rename admin
	POST /hosts/:id/shares admin
	POST /hosts/:id/shares/:sid admin
	POST /hosts/:id/shares/:sid/backups admin
	POST /hosts/:id/shares/:sid/backups/:bid/delete admin
	POST /hosts/:id/shares/:sid/backups/:bid/restore admin
	POST /hosts/:id/shares/:sid/backups/:bid/verify admin
	POST /hosts/:id/shares/:sid/delete admin
	POST /hosts/:id/shares/:sid/destination admin
	POST /hosts/:id/shares/:sid/files/delete admin
	POST /hosts/:id/shares/:sid/files/mkdir admin
	POST /hosts/:id/shares/:sid/files/rename admin
	POST /hosts/:id/shares/:sid/files/upload admin
	POST /hosts/:id/shares/:sid/owner admin
	POST /hosts/:id/shares/apply admin
	POST /hosts/:id/shares/nfs-versions admin
	POST /hosts/:id/shares/sharing admin
	POST /hosts/:id/shares/users admin
	POST /hosts/:id/shares/users/:uid admin
	POST /hosts/:id/shares/users/:uid/delete admin
	POST /hosts/:id/stacks operate
	POST /hosts/:id/stacks/:sid/action operate
	POST /hosts/:id/stacks/:sid/backups operate
	POST /hosts/:id/stacks/:sid/backups/:bid/delete operate
	POST /hosts/:id/stacks/:sid/backups/:bid/restore operate
	POST /hosts/:id/stacks/:sid/backups/:bid/transfer operate
	POST /hosts/:id/stacks/:sid/backups/:bid/verify operate
	POST /hosts/:id/stacks/:sid/remove operate
	POST /hosts/:id/stacks/:sid/save operate
	POST /hosts/:id/stacks/:sid/schedule operate
	POST /hosts/:id/stacks/:sid/transfer operate
	POST /hosts/:id/stacks/:sid/updates operate
	POST /hosts/:id/stacks/:sid/updates/check operate
	POST /hosts/:id/stacks/:sid/versions/:n/restore operate
	POST /hosts/:id/system/check operate
	POST /hosts/:id/system/reboot admin
	POST /hosts/:id/system/upgrade admin
	POST /invite/:token public
	POST /login public
	POST /login/2fa public
	POST /logout public
	POST /network/check operate
	POST /registries admin
	POST /registries/:rid/delete admin
	POST /settings view
	POST /settings/authenticator view
	POST /settings/password view
	POST /settings/sessions/end view
	POST /settings/sessions/end-others view
	POST /setup public
	POST /updates/check operate
	POST /ups admin
	POST /ups/:id admin
	POST /ups/:id/delete admin
`;

test("every route needs the level listed for it", () => {
	const { app } = testApp();
	const lines = app
		.getRoutes()
		.filter((r) => !r.path.startsWith("/assets/"))
		.map((r) => {
			const path = r.path.replace(/:[a-z]+/g, "1");
			if (isPublic(path)) return `${r.method} ${r.path} public`;
			const rule = requiredRule(r.method, path);
			return `${r.method} ${r.path} ${rule.level}${rule.wide ? " wide" : ""}`;
		})
		.sort();
	expect(lines).toEqual(
		LEVELS.trim()
			.split("\n")
			.map((l) => l.trim()),
	);
});

test("requests the table does not name are closed", () => {
	expect(requiredRule("POST", "/hosts/1/something-new").level).toBe("admin");
	expect(requiredRule("DELETE", "/hosts/1").level).toBe("admin");
	expect(requiredRule("GET", "/hosts/1/something-new").level).toBe("view");
	expect(requiredRule("HEAD", "/audit").level).toBe("admin");
	expect(isPublic("/invite/abc")).toBe(true);
	expect(isPublic("/invite/abc/more")).toBe(false);
	expect(isPublic("/loginx")).toBe(false);
});

test("viewers see .env keys but not values", () => {
	expect(maskEnv('# db\nDB_PASSWORD=hunter2\nexport TOKEN = abc\nEMPTY=\n  SPACED="a b"\nnot a line')).toBe(
		"# db\nDB_PASSWORD=********\nexport TOKEN =********\nEMPTY=\n  SPACED=********\nnot a line",
	);
});

describe("roles", () => {
	const { app } = testApp();
	let admin: SignedIn;
	let a: Host;
	let b: Host;
	let stack: Stack;
	let otherStack: Stack;
	const compose = "services:\n  web:\n    image: nginx\n";
	const stackOn = (hostId: number, name: string, env: string) =>
		createStack({ hostId, name, directory: null, file: "compose.yaml", adopted: false, compose, env, message: null, userId: null, deployed: false });

	beforeAll(async () => {
		admin = await signIn(app);
		a = (await createHost("perm-a")).host;
		b = (await createHost("perm-b")).host;
		stack = await stackOn(a.id, "perm-app", "SECRET=hunter2\n");
		otherStack = await stackOn(b.id, "perm-other", "");
	});

	test("viewers look but change nothing, and get .env values hidden", async () => {
		const viewer = await signIn(app, { role: "viewer" });
		expect((await get(app, "/", viewer.cookie)).status).toBe(200);
		expect((await get(app, `/hosts/${a.id}`, viewer.cookie)).status).toBe(200);
		const editor = await (await get(app, `/hosts/${a.id}/stacks/${stack.id}?tab=editor`, viewer.cookie)).text();
		expect(editor).toContain("SECRET=********");
		expect(editor).not.toContain("hunter2");
		expect(editor).toMatch(/<form data-denied[^>]*action="\/hosts\/\d+\/stacks\/\d+\/save"/);
		const page = await (await get(app, "/", viewer.cookie)).text();
		expect(page).toMatch(/<a data-denied[^>]*href="\/audit"/);
		expect(page).toMatch(/<a data-denied[^>]*href="\/accounts"/);
		expect(page).not.toMatch(/<a data-denied[^>]*href="\/settings"/);

		const denied = await post(app, `/hosts/${a.id}/stacks/${stack.id}/action`, { _csrf: viewer.csrf, action: "restart" }, viewer.cookie);
		expect(denied.status).toBe(403);
		expect((await get(app, `/hosts/${a.id}/stacks/new`, viewer.cookie)).status).toBe(403);
		expect((await get(app, "/audit", viewer.cookie)).status).toBe(403);
		expect((await get(app, "/accounts", viewer.cookie)).status).toBe(403);
		expect((await post(app, "/accounts", { _csrf: viewer.csrf, username: "sneaky", role: "admin", hosts: "all" }, viewer.cookie)).status).toBe(403);
		expect(await findLogin("sneaky")).toBeNull();
		// Their own settings stay theirs.
		const prefs = { _csrf: viewer.csrf, network_unit: "bits", size_unit: "binary", theme: "dark", time_zone: "", clock: "24h", chart_range: "1h" };
		expect((await post(app, "/settings", prefs, viewer.cookie)).status).toBe(303);
	});

	test("operators run what exists but do not reconfigure hosts", async () => {
		const operator = await signIn(app, { role: "operator" });
		const editor = await (await get(app, `/hosts/${a.id}/stacks/${stack.id}?tab=editor`, operator.cookie)).text();
		expect(editor).toContain("hunter2");
		expect(editor).not.toMatch(/<form data-denied[^>]*\/save"/);
		expect((await get(app, `/hosts/${a.id}/stacks/new`, operator.cookie)).status).toBe(200);
		const run = await post(app, `/hosts/${a.id}/stacks/${stack.id}/action`, { _csrf: operator.csrf, action: "restart" }, operator.cookie);
		expect(run.status).not.toBe(403);
		expect((await post(app, `/hosts/${a.id}/firewall`, { _csrf: operator.csrf }, operator.cookie)).status).toBe(403);
		expect((await post(app, `/hosts/${a.id}/rename`, { _csrf: operator.csrf, name: "x" }, operator.cookie)).status).toBe(403);
		expect((await get(app, `/hosts/${a.id}/system/reboot`, operator.cookie)).status).toBe(403);
		expect((await post(app, "/registries", { _csrf: operator.csrf }, operator.cookie)).status).toBe(403);
	});

	test("an account limited to some hosts cannot see or reach the others", async () => {
		const limited = await signIn(app, { role: "operator", hosts: [a.id] });
		const overview = await (await get(app, "/", limited.cookie)).text();
		expect(overview).toContain("perm-a");
		expect(overview).not.toContain("perm-b");
		expect(overview).toContain(`metrics:${a.id}`);
		expect(overview).not.toMatch(/data-watch="[^"]*\bmetrics( |")/);
		expect((await get(app, `/hosts/${b.id}`, limited.cookie)).status).toBe(404);
		expect((await get(app, `/stacks/${otherStack.id}`, limited.cookie)).status).toBe(404);
		expect((await get(app, `/stacks/${stack.id}`, limited.cookie)).status).toBe(303);
		expect((await post(app, `/hosts/${b.id}/stacks/${otherStack.id}/action`, { _csrf: limited.csrf, action: "restart" }, limited.cookie)).status).toBe(404);
		expect((await get(app, "/ups", limited.cookie)).status).toBe(404);
		expect(await (await get(app, "/updates", limited.cookie)).text()).not.toContain("perm-b");

		const access = await accessOf((await getUser(limited.id))!);
		expect(await mayWatch(access, "hosts")).toBe(true);
		expect(await mayWatch(access, "metrics")).toBe(false);
		expect(await mayWatch(access, `metrics:${a.id}`)).toBe(true);
		expect(await mayWatch(access, `host:${b.id}`)).toBe(false);
		expect(await mayWatch(access, `deploy:${await createDeploy(stack.id, 1, "deploy", null)}`)).toBe(true);
		expect(await mayWatch(access, `deploy:${await createDeploy(otherStack.id, 1, "deploy", null)}`)).toBe(false);
		expect(await mayWatch(access, "deploy:999999")).toBe(false);
		expect(await mayWatch(access, "anything")).toBe(false);
		const everything = await accessOf((await getUser(admin.id))!);
		expect(await mayWatch(everything, "metrics")).toBe(true);
	});

	test("other spellings of a path are checked like the path itself", async () => {
		const viewer = await signIn(app, { role: "viewer", hosts: [a.id] });
		const closed = [
			"/audit/",
			"//audit",
			"/audit//",
			"/%61udit",
			"/./audit",
			"/registries/",
			"/accounts/",
			"/ups/",
			`/hosts/${b.id}/`,
			`//hosts/${b.id}`,
			`/hosts/${[...String(b.id)].map((d) => `%3${d}`).join("")}`,
			`/hosts/0x${b.id.toString(16)}`,
			`/hosts/${b.id}.0`,
			`/hosts/0${b.id}`,
			`/hosts/${a.id}/join/`,
			`/hosts/${a.id}//join`,
			`/hosts/${a.id}/system/reboot/`,
			`/hosts/${a.id}/stacks/new/`,
			"/backups/destinations/new/",
			"/alerts/channels/new/",
			"/%E0%A4%A",
		];
		for (const path of closed) {
			const res = await get(app, path, viewer.cookie);
			expect([path, res.status === 403 || res.status === 404]).toEqual([path, true]);
		}
		expect((await get(app, `/hosts/${a.id}/`, viewer.cookie)).status).toBe(200);
		expect(intParamAccepts("12")).toBe(true);
		for (const value of ["0x0c", "12.0", "1.2e1", " 12", "012", "-1", "0", ""]) expect(intParamAccepts(value)).toBe(false);
	});

	test("a turned off account is signed out and cannot sign in", async () => {
		const user = await signIn(app, { role: "viewer" });
		expect((await post(app, `/accounts/${user.id}/disable`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(303);
		expect((await get(app, "/", user.cookie)).status).toBe(303);
		const login = await post(app, "/login", { username: user.username, password: user.password, next: "/" });
		expect(login.status).toBe(401);
		await setDisabled(user.id, false);
		expect((await post(app, "/login", { username: user.username, password: user.password, next: "/" })).status).toBe(303);
	});

	test("admins cannot change, turn off or delete their own account here", async () => {
		expect((await post(app, `/accounts/${admin.id}`, { _csrf: admin.csrf, role: "viewer", hosts: "all" }, admin.cookie)).status).toBe(400);
		expect((await post(app, `/accounts/${admin.id}/disable`, { _csrf: admin.csrf }, admin.cookie)).status).toBe(400);
		expect((await post(app, `/accounts/${admin.id}/delete`, { _csrf: admin.csrf, confirm: admin.username }, admin.cookie)).status).toBe(400);
		expect((await getUser(admin.id))!.role).toBe("admin");
	});

	test("an invite link sets up an account once, and a reset link replaces its password and authenticator", async () => {
		const created = await post(
			app,
			"/accounts",
			{ _csrf: admin.csrf, username: "Invited.Person", role: "operator", hosts: "chosen", host: String(a.id) },
			admin.cookie,
		);
		expect(created.status).toBe(303);
		const account = (await findLogin("invited.person"))!.user;
		expect(account.pending).toBe(true);
		expect(account.allHosts).toBe(false);
		const shown = await (await get(app, created.headers.get("Location")!, admin.cookie)).text();
		const link = /http:\/\/controller\.test(\/invite\/[A-Za-z0-9_-]+)/.exec(shown)![1]!;
		// The link is shown once.
		expect(await (await get(app, created.headers.get("Location")!, admin.cookie)).text()).not.toContain(link);
		// Pending accounts cannot sign in, not even with an empty password.
		expect((await post(app, "/login", { username: "invited.person", password: "", next: "/" })).status).toBe(401);

		const form = await (await get(app, link)).text();
		const secret = /name="secret" value="([A-Z2-7]+)"/.exec(form)![1]!;
		const short = await post(app, link, { secret, password: "short", code: await generateTOTP(secret) });
		expect(short.status).toBe(400);
		const done = await post(app, link, { secret, password: "a long enough password", code: await generateTOTP(secret) });
		expect(done.status).toBe(303);
		const cookie = cookieFrom(done);
		expect((await get(app, `/hosts/${a.id}`, cookie)).status).toBe(200);
		expect((await get(app, `/hosts/${b.id}`, cookie)).status).toBe(404);
		expect((await get(app, link)).status).toBe(404);
		expect((await post(app, link, { secret, password: "another long password", code: await generateTOTP(secret) })).status).toBe(404);

		const reset = await post(app, `/accounts/${account.id}/link`, { _csrf: admin.csrf }, admin.cookie);
		expect(reset.status).toBe(303);
		expect((await get(app, "/", cookie)).status).toBe(303);
		expect((await post(app, "/login", { username: "invited.person", password: "a long enough password", next: "/" })).status).toBe(401);
		const resetPage = await (await get(app, reset.headers.get("Location")!, admin.cookie)).text();
		const resetLink = /http:\/\/controller\.test(\/invite\/[A-Za-z0-9_-]+)/.exec(resetPage)![1]!;
		expect(resetLink).not.toBe(link);
		const again = await (await get(app, resetLink)).text();
		expect(again).toContain("Set a new password");
		const secret2 = /name="secret" value="([A-Z2-7]+)"/.exec(again)![1]!;
		expect((await post(app, resetLink, { secret: secret2, password: "a brand new password", code: await generateTOTP(secret2) })).status).toBe(303);
		expect((await post(app, "/login", { username: "invited.person", password: "a brand new password", next: "/" })).status).toBe(303);

		const wrong = await post(app, `/accounts/${account.id}/delete`, { _csrf: admin.csrf, confirm: "nope" }, admin.cookie);
		expect(wrong.status).toBe(303);
		expect(await findLogin("invited.person")).not.toBeNull();
		expect((await post(app, `/accounts/${account.id}/delete`, { _csrf: admin.csrf, confirm: "invited.person" }, admin.cookie)).status).toBe(303);
		expect(await findLogin("invited.person")).toBeNull();
	});
});
