import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { closeListener, controllerCheck, dnsCheck, httpsCheck, openListener, probe, tcpCheck } from "../src/agent/net.ts";
import { activities } from "../src/controller/activity.ts";
import { createHost, enrollHost, type Host } from "../src/controller/db/hosts.ts";
import { AgentOffline } from "../src/controller/hub.ts";
import { NETWORK_JOB, NetworkChecks } from "../src/controller/network.ts";
import { mayWatch, requiredRule } from "../src/controller/permissions.ts";
import { networkPage, speed } from "../src/controller/ssr/pages/network.ts";
import { get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

const LOCAL = { hostname: "127.0.0.1", addresses: () => ["127.0.0.1"] };
const TOKEN = "t".repeat(40);

describe("agent checks", () => {
	let server: ReturnType<typeof Bun.serve>;
	beforeAll(() => {
		server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ ok: true, version: "9.9.9" }) });
	});
	afterAll(() => void server.stop(true));

	test("reaching an address, a name and a site", async () => {
		expect(await tcpCheck("Open", "127.0.0.1", server.port!)).toMatchObject({ ok: true, target: `127.0.0.1:${server.port}`, detail: "Connected" });
		const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
		const port = closed.port!;
		await closed.stop(true);
		expect(await tcpCheck("Closed", "127.0.0.1", port)).toMatchObject({ ok: false, ms: null, detail: "Connection refused" });
		expect((await dnsCheck("Local", "localhost")).ok).toBe(true);
		expect(await dnsCheck("Nowhere", "no-such-host.invalid")).toMatchObject({ ok: false, detail: "The name does not resolve" });
		expect(await httpsCheck("Site", `http://127.0.0.1:${server.port}/`)).toMatchObject({ ok: true, detail: "HTTP 200" });
		expect(await controllerCheck(`http://127.0.0.1:${server.port}`)).toMatchObject({
			ok: true,
			name: "Controller by HTTP",
			detail: "HTTP 200 | controller 9.9.9",
		});
	});

	test("measures the path to a listener, and only with its token", async () => {
		const opened = openListener("probe-one", TOKEN, LOCAL);
		try {
			const urls = opened.addresses.map((address) => `http://${address}:${opened.port}`);
			const result = await probe("probe-one", urls, TOKEN, 200);
			expect(result).toMatchObject({ ok: true, url: urls[0], error: null });
			expect(result.ms).toBeGreaterThanOrEqual(0);
			expect(result.mbps).toBeGreaterThan(1);
			const wrong = await probe("probe-one", urls, "w".repeat(40), 200);
			expect(wrong).toMatchObject({ ok: false, mbps: null });
			expect(wrong.error).toContain(`127.0.0.1:${opened.port}`);
			// Only plain addresses are tried, so a check cannot be pointed at other sites.
			expect((await probe("probe-one", ["http://example.com:80", "file:///etc/passwd"], TOKEN, 200)).error).toBe("The other agent has no address to try.");
			expect(() => openListener("probe-one", TOKEN, LOCAL)).toThrow("already open");
			expect(() => openListener("probe-two", "short", LOCAL)).toThrow("Bad check token");
		} finally {
			closeListener("probe-one");
		}
		expect((await probe("probe-one", [`http://127.0.0.1:${opened.port}`], TOKEN, 200)).ok).toBe(false);
	});
});

/** A hub whose agents run the real checks on this machine, with canned answers for the internet. */
function fakeHub(online: Set<number>, old = new Set<number>()) {
	const calls: string[] = [];
	return {
		calls,
		hub: {
			isOnline: (id: number) => online.has(id),
			publish: () => {},
			async request(id: number, method: string, params: any) {
				calls.push(`${id} ${method}`);
				if (!online.has(id)) throw new AgentOffline();
				if (old.has(id)) throw new Error(`Unknown method ${method}.`);
				if (method === "net.ping") return { ok: true };
				if (method === "net.controller") return { check: { name: "Controller by HTTP", target: "c:3000", ok: true, ms: 1, detail: "HTTP 200" } };
				if (method === "net.internet") return { checks: [{ name: "Name lookup", target: "github.com", ok: id !== 2, ms: id !== 2 ? 3 : null, detail: "x" }] };
				if (method === "net.listen") return openListener(params.id, params.token, LOCAL);
				if (method === "net.unlisten") return (closeListener(params.id), { ok: true });
				if (method === "net.probe") return probe(params.id, params.urls, params.token, 100);
				throw new Error(`Unknown method ${method}.`);
			},
		},
	};
}

describe("network checks", () => {
	const hosts = [
		{ id: 1, name: "one" },
		{ id: 2, name: "two" },
		{ id: 3, name: "three" },
		{ id: 4, name: "gone" },
	];

	test("checks every host and every path between those online", async () => {
		const { hub } = fakeHub(new Set([1, 2, 3]));
		const published: string[] = [];
		const sent: [string, string][] = [];
		const checks = new NetworkChecks(hub as never, (topic, data) => {
			published.push(topic);
			sent.push([topic, data]);
		});
		const running = checks.start(hosts, hosts);
		expect(checks.busy).toBe(true);
		expect(() => checks.start(hosts, hosts)).toThrow("already running");
		await running;
		expect(checks.busy).toBe(false);
		expect(checks.host(1)).toMatchObject({ error: null, controller: { ok: true } });
		expect(checks.host(1)!.link).toBeGreaterThanOrEqual(0);
		expect(checks.host(2)!.internet[0]!.ok).toBe(false);
		expect(checks.host(4)).toMatchObject({ error: "The agent is offline.", internet: [] });
		for (const [from, to] of [
			[1, 2],
			[2, 1],
			[1, 3],
			[3, 2],
		] as const) {
			expect(checks.path(from, to)).toMatchObject({ ok: true, address: expect.stringMatching(/^127\.0\.0\.1:\d+$/) });
			expect(checks.path(from, to)!.mbps).toBeGreaterThan(0);
		}
		expect(checks.path(1, 4)).toBeNull();
		expect(checks.path(1, 1)).toBeNull();
		expect(published.filter((topic) => topic === "network").length).toBeGreaterThan(5);
		// Every account may follow "network", so it only ever says something changed; the output, which names every
		// host and address, goes to a topic no browser may follow.
		for (const [topic, data] of sent.filter(([topic]) => topic === "network")) expect(JSON.parse(data)).toEqual({ type: "changed", topic: "network" });
		expect(sent.some(([topic, data]) => topic === NETWORK_JOB && data.includes("127.0.0.1"))).toBe(true);
		const limited = { userId: 9, role: "operator" as const, allHosts: false, hosts: new Set([1]) };
		expect(await mayWatch(limited, NETWORK_JOB)).toBe(false);
		expect(await mayWatch({ ...limited, role: "admin", allHosts: true }, NETWORK_JOB)).toBe(false);
		// Its steps name every host, so an account that sees only some of them does not find it in the activity menu.
		expect(activities.list((id) => id === 1, false).some((entry) => entry.key === NETWORK_JOB)).toBe(false);
		expect(activities.list(() => true, true).some((entry) => entry.key === NETWORK_JOB)).toBe(true);
		// Six paths and four hosts, counted in the activity menu.
		expect(activities.get(NETWORK_JOB)).toMatchObject({ status: "ok", title: "Network checks on 4 hosts", progress: { done: 10, total: 10, unit: "items" } });
	});

	test("one host checks only the paths to and from it, and old agents are told to update", async () => {
		const { hub, calls } = fakeHub(new Set([1, 2, 3]), new Set([3]));
		const checks = new NetworkChecks(hub as never, () => {});
		await checks.start([hosts[0]!], hosts);
		expect(calls.filter((call) => call.endsWith("net.internet"))).toEqual(["1 net.internet"]);
		expect(checks.path(1, 2)?.ok).toBe(true);
		expect(checks.path(2, 1)?.ok).toBe(true);
		expect(checks.path(2, 3)).toBeNull();
		expect(checks.path(1, 3)).toMatchObject({ ok: false, error: "Update the agent on this host to check its network." });
		expect(checks.path(3, 1)).toMatchObject({ ok: false, error: "Update the agent on this host to check its network." });
	});

	test("the grid shows speed, the way through the controller and what was not checked", () => {
		expect([speed(941.4), speed(8.25), speed(2500), speed(25_000)]).toEqual(["941 Mbit/s", "8.3 Mbit/s", "2.5 Gbit/s", "25 Gbit/s"]);
		const at = Date.now();
		const text = String(
			networkPage({
				hosts: [
					{ id: 1, name: "one", online: true, network: null },
					{ id: 2, name: "<two>", online: true, network: { checkedAt: at, link: 1, controller: null, internet: [], error: "The agent is offline." } },
				],
				path: (from) =>
					from === 1
						? { checkedAt: at, ok: true, address: "10.0.0.2:4000", ms: 0.4, mbps: 50, error: null }
						: { checkedAt: at, ok: false, address: null, ms: null, mbps: null, error: "No answer" },
				busy: false,
				job: null,
				csrf: "c",
			}),
		);
		expect(text).toContain("&lt;two&gt;");
		expect(text).toContain("not checked yet");
		expect(text).toContain('class="net-cell slow"');
		expect(text).toContain("No direct path");
		expect(text).toContain("The agent is offline.");
		expect(String(networkPage({ hosts: [], path: () => null, busy: true, job: null, csrf: "c" }))).toContain("Checking...");
	});
});

describe("network page", () => {
	const { app } = testApp();
	let admin: SignedIn;
	let a: Host;
	let b: Host;

	beforeAll(async () => {
		admin = await signIn(app);
		const one = await createHost("net-a");
		const two = await createHost("net-b");
		await enrollHost(one.token, "net-a");
		await enrollHost(two.token, "net-b");
		a = one.host;
		b = two.host;
	});

	test("lists joined hosts, only those the account sees, and runs checks for operators", async () => {
		expect(requiredRule("POST", "/network/check").level).toBe("operate");
		const page = await (await get(app, "/network", admin.cookie)).text();
		expect(page).toContain("net-a");
		expect(page).toContain("net-b");
		const limited = await signIn(app, { role: "operator", hosts: [a.id] });
		const theirs = await (await get(app, "/network", limited.cookie)).text();
		expect(theirs).toContain("net-a");
		expect(theirs).not.toContain("net-b");
		// A host the account does not see cannot be checked either.
		expect((await post(app, "/network/check", { _csrf: limited.csrf, host: String(b.id) }, limited.cookie)).status).toBe(404);
		const viewer = await signIn(app, { role: "viewer" });
		expect(await (await get(app, "/network", viewer.cookie)).text()).toMatch(/<form data-denied[^>]*action="\/network\/check"/);
		expect((await post(app, "/network/check", { _csrf: viewer.csrf }, viewer.cookie)).status).toBe(403);
		const run = await post(app, "/network/check", { _csrf: admin.csrf, host: String(a.id) }, admin.cookie);
		expect(run.status).toBe(303);
		expect(run.headers.get("location")).toBe("/network");
	});
});
