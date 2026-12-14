import { afterEach, describe, expect, test } from "bun:test";
import { Alerting } from "../src/controller/alerts/engine.ts";
import { defaultSetting } from "../src/controller/alerts/rules.ts";
import { saveRuleSetting } from "../src/controller/db/alerts.ts";
import { sql } from "../src/controller/db/index.ts";
import { Hub } from "../src/controller/hub.ts";
import { installKind, newerRelease, ReleaseCheck, releaseState, setReleaseState, type Release } from "../src/controller/release.ts";
import { updateCommands } from "../src/controller/ssr/pages/updates.ts";
import { VERSION } from "../src/shared/version.ts";
import { get, signIn, testApp } from "./helpers.ts";

const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
const release = (tag: string) => ({
	tag_name: tag,
	html_url: `https://github.com/Rabbit-Company/DockerManager/releases/tag/${tag}`,
	published_at: "2026-12-01T10:00:00Z",
});
const empty = { latest: null, checkedAt: null, error: null };

afterEach(() => setReleaseState(empty));

describe("the release check", () => {
	test("finds a newer release and says so once per check", async () => {
		const found: Release[] = [];
		const check = new ReleaseCheck(answer(release("v99.1.2")));
		check.onNewer = (r) => found.push(r);
		await check.check();
		expect(newerRelease()).toEqual({
			version: "99.1.2",
			tag: "v99.1.2",
			url: "https://github.com/Rabbit-Company/DockerManager/releases/tag/v99.1.2",
			publishedAt: "2026-12-01T10:00:00Z",
		});
		expect(found.map((r) => r.version)).toEqual(["99.1.2"]);
		expect(releaseState().error).toBeNull();
	});

	test("the running version or an older one is no update", async () => {
		const check = new ReleaseCheck(answer(release(`v${VERSION}`)));
		let called = false;
		check.onNewer = () => (called = true);
		await check.check();
		expect(releaseState().latest?.version).toBe(VERSION);
		expect(newerRelease()).toBeNull();
		await new ReleaseCheck(answer(release("v0.0.1"))).check();
		expect(newerRelease()).toBeNull();
		expect(called).toBe(false);
	});

	test("a failed check keeps what was known and records why", async () => {
		await new ReleaseCheck(answer(release("v99.0.0"))).check();
		await new ReleaseCheck(answer({ message: "rate limited" }, 403)).check();
		expect(releaseState().error).toBe("GitHub answered 403.");
		expect(newerRelease()?.version).toBe("99.0.0");
		await new ReleaseCheck(answer({ tag_name: "nightly" })).check();
		expect(releaseState().error).toBe("GitHub did not name a release.");
		await new ReleaseCheck((async () => {
			throw new Error("network down");
		}) as unknown as typeof fetch).check();
		expect(releaseState().error).toBe("network down");
		expect(newerRelease()?.version).toBe("99.0.0");
	});

	test("links only to the repository's own releases", async () => {
		await new ReleaseCheck(answer({ tag_name: "v99.0.0", html_url: "https://evil.example/phish" })).check();
		expect(newerRelease()?.url).toBe("https://github.com/Rabbit-Company/DockerManager/releases/tag/v99.0.0");
		expect(newerRelease()?.publishedAt).toBeNull();
	});
});

describe("update commands", () => {
	test("match how the controller was installed", () => {
		expect(installKind("/usr/local/bin/dockermanager-controller", false)).toBe("script");
		expect(installKind("/app/dist/controller", false)).toBe("docker");
		expect(installKind("/usr/bin/bun", true)).toBe("docker");
		expect(installKind("/home/me/.bun/bin/bun", false)).toBe("source");
		expect(updateCommands("script", "v0.6.0")).toBe(
			"curl -fsSL https://github.com/Rabbit-Company/DockerManager/releases/latest/download/install.sh | sudo VERSION=v0.6.0 sh",
		);
		expect(updateCommands("docker", "v0.6.0")).toContain("docker compose up -d --build");
		expect(updateCommands("source", "v0.6.0")).toContain("bun install");
	});
});

describe("the reminder", () => {
	test("shows on the Updates page and in the footer only when a newer release exists", async () => {
		const { app } = testApp();
		const { cookie } = await signIn(app);
		let page = await (await get(app, "/updates", cookie)).text();
		expect(page).not.toContain("is available");

		setReleaseState({
			latest: { version: "99.0.0", tag: "v99.0.0", url: "https://github.com/Rabbit-Company/DockerManager/releases/tag/v99.0.0", publishedAt: null },
			checkedAt: new Date().toISOString(),
			error: null,
		});
		page = await (await get(app, "/updates", cookie)).text();
		expect(page).toContain("DockerManager 99.0.0 is available");
		expect(page).toContain(`This controller runs ${VERSION}.`);
		expect(page).toContain('id="controller-update"');
		expect(page).toContain("All images are up to date");
		const home = await (await get(app, "/", cookie)).text();
		expect(home).toContain('<a href="/updates">99.0.0 is available</a>');
	});

	test("raises its alert once per release", async () => {
		await saveRuleSetting("controller_update", defaultSetting("controller_update"));
		await sql`DELETE FROM alerts WHERE rule = 'controller_update'`;
		const hub = new Hub({ publish: () => {}, saveFacts: async () => {}, touch: async () => {}, metrics: () => {}, warn: () => {} });
		const alerting = new Alerting(hub, "https://ctl");
		const r = { version: "99.0.0", url: "https://github.com/Rabbit-Company/DockerManager/releases/tag/v99.0.0" };
		const first = await alerting.controllerRelease(r, VERSION);
		expect(first?.title).toBe("DockerManager 99.0.0 is available");
		expect(first?.severity).toBe("info");
		expect(first?.link).toBe("https://ctl/updates");
		expect(await alerting.controllerRelease(r, VERSION)).toBeNull();
		expect(await alerting.controllerRelease({ ...r, version: "99.0.1" }, VERSION)).not.toBeNull();
	});
});
