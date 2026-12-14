import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentSession } from "../src/agent/connection.ts";
import { RuntimeClient, type ContainerStatus } from "../src/agent/docker.ts";
import { StackService, waitHealthy } from "../src/agent/stacks.ts";
import { enroll } from "../src/agent/state.ts";
import { defaultSetting } from "../src/controller/alerts/rules.ts";
import { saveRuleSetting } from "../src/controller/db/alerts.ts";
import { sql } from "../src/controller/db/index.ts";
import { createHost } from "../src/controller/db/hosts.ts";
import { getSchedule, handOverSchedule, saveSchedule, setScheduleNextRun, skippedServices } from "../src/controller/db/schedules.ts";
import { createStack, findStack, getDeploy, listRuns } from "../src/controller/db/stacks.ts";
import { Deployments } from "../src/controller/deployments.ts";
import { createApp, createHub, createStore } from "../src/controller/index.ts";
import { ScheduledRuns } from "../src/controller/schedules.ts";
import { canRunScheduled } from "../src/shared/version.ts";
import { serviceNames } from "../src/shared/compose.ts";
import { fakeCompose } from "./fake-compose.ts";
import { FakeRuntime } from "./fake-runtime.ts";
import { signIn } from "./helpers.ts";

const root = mkdtempSync(join(tmpdir(), "dm-runs-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function until(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error("Timed out waiting");
		await Bun.sleep(20);
	}
}

/** Like fakeCompose, but a run of a service named slow keeps going. */
function slowCompose(dir: string): string {
	const script = join(dir, "slow-compose.sh");
	writeFileSync(script, '#!/bin/sh\necho "compose $*"\ncase "$*" in *" slow") sleep 5;; esac\nexit 0\n', { mode: 0o755 });
	return script;
}

function status(service: string, state: string, exitCode: number | null = null): ContainerStatus {
	return { name: `job-${service}-1`, service, state, health: null, restarts: 0, exitCode } as ContainerStatus;
}

describe("the agent runs one service", () => {
	const service = (script: string, read: ((project: string) => Promise<ContainerStatus[]>) | null = null) =>
		new StackService(
			"/tmp/none.sock",
			join(root, "stacks"),
			async () => null,
			async () => ({ command: ["sh", script], label: "docker compose" }),
			read,
		);
	const files = { name: "docs", directory: null, file: "compose.yaml", compose: "services:\n  backup:\n    image: rclone/rclone\n", env: "" };

	test("a run uses compose run with no TTY, removal and a name it can stop", async () => {
		const stacks = service(fakeCompose(root));
		await stacks.run({ ...files, action: "deploy" }, await stacks.prepare({ ...files, action: "deploy" }), () => {});
		let output = "";
		const params = { ...files, action: "run" as const, service: "backup" };
		await stacks.run(params, await stacks.prepare(params), (text) => (output += text));
		expect(output).toMatch(/run --rm -T --name docs-backup-run-[a-z0-9]+ backup/);
		expect(output).toContain("backup finished.");
	});

	test("a run needs a service and files on the host", async () => {
		const stacks = service(fakeCompose(root));
		await expect(stacks.prepare({ ...files, action: "run" })).rejects.toThrow("Name the service to run");
		await expect(stacks.prepare({ ...files, action: "run", service: "bad name" })).rejects.toThrow("Name the service to run");
		await expect(stacks.prepare({ ...files, name: "never", action: "run", service: "backup" })).rejects.toThrow("Deploy it first");
	});

	test("a failing run reports the exit code", async () => {
		const stacks = service(fakeCompose(root));
		const broken = { ...files, name: "broken" };
		await stacks.run({ ...broken, action: "deploy" }, await stacks.prepare({ ...broken, action: "deploy" }), () => {}).catch(() => {});
		const params = { ...broken, action: "run" as const, service: "backup" };
		await expect(stacks.run(params, await stacks.prepare(params), () => {})).rejects.toThrow("backup exited with code 1");
	});

	test("a run past its time limit is stopped and fails", async () => {
		const stacks = service(slowCompose(root));
		const slow = { ...files, name: "slowjob" };
		await stacks.run({ ...slow, action: "deploy" }, await stacks.prepare({ ...slow, action: "deploy" }), () => {});
		const params = { ...slow, action: "run" as const, service: "slow", runTimeout: 1 };
		const started = Date.now();
		await expect(stacks.run(params, await stacks.prepare(params), () => {})).rejects.toThrow("slow was still running after 1 s, so it was stopped");
		expect(Date.now() - started).toBeLessThan(4000);
	});

	test("a deploy leaves scheduled services out and has nothing to wait for when they are all", async () => {
		const stacks = service(fakeCompose(root), async () => []);
		let output = "";
		const params = { ...files, name: "onlyjob", action: "deploy" as const, skipServices: ["backup"] };
		await stacks.run(params, await stacks.prepare(params), (text) => (output += text));
		expect(output).toContain("up --detach --remove-orphans --scale backup=0");
		expect(output).toContain("Every service of this stack runs on a schedule");
	});

	test("the health wait ignores a scheduled service's container", async () => {
		const read = async () => [status("web", "running"), status("backup", "exited", 1)];
		await waitHealthy(read, "job", 2000, () => {}, 10, new Set(), new Set(["backup"]));
		await expect(waitHealthy(read, "job", 2000, () => {}, 10)).rejects.toThrow("exited with code 1");
	});
});

test("only agents from 0.5.0 run scheduled services", () => {
	expect(canRunScheduled("0.5.0")).toBe(true);
	expect(canRunScheduled("v0.6.1")).toBe(true);
	expect(canRunScheduled("0.4.0")).toBe(false);
	expect(canRunScheduled(null)).toBe(false);
});

test("service names come from the compose file in order", () => {
	expect(serviceNames("services:\n  web:\n    image: a\n  backup:\n    image: b\n")).toEqual(["web", "backup"]);
	expect(serviceNames("not: [valid")).toEqual([]);
});

describe("scheduled runs through the controller and an agent", () => {
	const fake = new FakeRuntime();
	let server: { port: number; stop(close?: boolean): Promise<void>; publish(t: string, d: string): unknown };
	const hub = createHub((t, d) => server?.publish(t, d), createStore());
	const deployments = new Deployments(hub);
	const scheduledRuns = new ScheduledRuns(hub, deployments);
	const app = createApp(hub, deployments, undefined, undefined, undefined, undefined, undefined, scheduledRuns);
	const work = mkdtempSync(join(tmpdir(), "dm-runs-e2e-"));
	let base = "";
	let session: AgentSession;
	let hostId = 0;
	let running: Promise<void>;

	const form = (cookie: string, path: string, values: Record<string, string>) =>
		fetch(`${base}${path}`, {
			method: "POST",
			redirect: "manual",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: base, Cookie: cookie },
			body: new URLSearchParams(values),
		});
	const page = async (cookie: string, path: string) => (await fetch(`${base}${path}`, { headers: { Cookie: cookie } })).text();
	const idFrom = (res: Response) => Number(res.headers.get("Location")!.split("/").pop());

	beforeAll(async () => {
		server = (await app.listen({ port: 0, hostname: "127.0.0.1" })) as unknown as typeof server;
		base = `http://127.0.0.1:${server.port}`;
		const { host, token } = await createHost("runs");
		hostId = host.id;
		const state = await enroll(base, token, "runs-box");
		const runtime = new RuntimeClient(fake.socket);
		await runtime.connect();
		const script = fakeCompose(work);
		const stacks = new StackService(
			fake.socket,
			join(work, "stacks"),
			(p) => runtime.projectLabels(p),
			async () => ({ command: ["sh", script], label: "docker compose" }),
		);
		session = new AgentSession(state, runtime, { info: () => {}, warn: () => {}, error: () => {} }, null, stacks);
		running = session.run();
		await until(() => hub.snapshot(hostId) !== null);
	});

	afterAll(async () => {
		session.close();
		await running;
		await server.stop(true);
		fake.stop();
		rmSync(work, { recursive: true, force: true });
	});

	test("a schedule is saved, runs by hand and on its tick, and deploys then leave the service out", async () => {
		const user = await signIn(app);
		const compose = 'services:\n  backup:\n    image: rclone/rclone\n    restart: "no"\n';
		const created = await form(user.cookie, `/hosts/${hostId}/stacks`, { _csrf: user.csrf, name: "docs", compose, env: "", intent: "deploy" });
		expect(await deployments.wait(idFrom(created))).toBe(true);
		const stack = (await findStack(hostId, "docs"))!;

		const tab = await page(user.cookie, `/hosts/${hostId}/stacks/${stack.id}?tab=schedule`);
		expect(tab).toContain("What to run");
		expect(tab).toContain('<option value="backup" selected>backup</option>');

		const saved = await form(user.cookie, `/hosts/${hostId}/stacks/${stack.id}/schedule`, {
			_csrf: user.csrf,
			service: "backup",
			preset: "custom",
			cron: "30 1 * * 0",
			timeout: "30",
			skip_on_deploy: "1",
			enabled: "1",
			intent: "save",
		});
		expect(saved.status).toBe(303);
		const schedule = (await getSchedule(stack.id))!;
		expect(schedule).toMatchObject({ service: "backup", schedule: "30 1 * * 0", timeoutMinutes: 30, skipOnDeploy: true, enabled: true });
		expect(new Date(schedule.nextRunAt!).getDay()).toBe(0);
		expect(await page(user.cookie, `/hosts/${hostId}/stacks/${stack.id}?tab=schedule`)).toContain("Next run");

		const now = await form(user.cookie, `/hosts/${hostId}/stacks/${stack.id}/schedule`, {
			_csrf: user.csrf,
			service: "backup",
			preset: "custom",
			cron: "30 1 * * 0",
			timeout: "30",
			skip_on_deploy: "1",
			enabled: "1",
			intent: "run",
		});
		expect(now.headers.get("Location")).toMatch(/\/deploys\/\d+$/);
		expect(await deployments.wait(idFrom(now))).toBe(true);
		const manual = (await getDeploy(idFrom(now)))!;
		expect(manual.action).toBe("run");
		expect(manual.username).toBe(user.username);
		expect(manual.output).toMatch(/run --rm -T --name docs-backup-run-\S+ backup/);

		expect(await scheduledRuns.tick()).toBe(0);
		await setScheduleNextRun(stack.id, new Date(Date.now() - 1000));
		expect(await scheduledRuns.tick()).toBe(1);
		const [scheduled] = await listRuns(stack.id, 1);
		expect(await deployments.wait(scheduled!.id)).toBe(true);
		expect((await getDeploy(scheduled!.id))!).toMatchObject({ action: "run", status: "ok", username: null });
		expect(Date.parse((await getSchedule(stack.id))!.nextRunAt!)).toBeGreaterThan(Date.now());

		const deploy = await form(user.cookie, `/hosts/${hostId}/stacks/${stack.id}/action`, { _csrf: user.csrf, action: "deploy" });
		expect(await deployments.wait(idFrom(deploy))).toBe(true);
		const output = (await getDeploy(idFrom(deploy)))!.output;
		expect(output).toContain("Leaving out backup, which only runs on its schedule");
		expect(output).toContain("--scale backup=0");

		const list = await page(user.cookie, `/hosts/${hostId}?tab=stacks`);
		expect(list).not.toContain(">scheduled</a>");
		expect(list).toContain("Runs on a schedule");
		const history = await page(user.cookie, `/hosts/${hostId}/stacks/${stack.id}?tab=schedule`);
		expect(history).toContain("on its schedule");
		expect(history).toContain(`by ${user.username}`);
	});

	test("a failed scheduled run opens an alert", async () => {
		await saveRuleSetting("run_failed", defaultSetting("run_failed"));
		const user = await signIn(app);
		const created = await form(user.cookie, `/hosts/${hostId}/stacks`, {
			_csrf: user.csrf,
			name: "broken-job",
			compose: "services:\n  job:\n    image: alpine\n",
			env: "",
			intent: "deploy",
		});
		await deployments.wait(idFrom(created));
		const stack = (await findStack(hostId, "broken-job"))!;
		await saveSchedule({
			stackId: stack.id,
			service: "job",
			schedule: "@hourly",
			timeoutMinutes: 5,
			skipOnDeploy: true,
			enabled: true,
			nextRunAt: new Date(Date.now() - 1000).toISOString(),
		});
		expect(await scheduledRuns.tick()).toBe(1);
		const [run] = await listRuns(stack.id, 1);
		expect(await deployments.wait(run!.id)).toBe(false);
		expect((await getDeploy(run!.id))!.output).toContain("job exited with code 1");
		await until(async () => (await sql`SELECT id FROM alerts WHERE rule = 'run_failed' AND target = ${`deploy:${run!.id}`}`).length === 1);
	}, 10_000);

	test("bad input is refused and a schedule can be removed", async () => {
		const user = await signIn(app);
		const stack = (await findStack(hostId, "docs"))!;
		const path = `/hosts/${hostId}/stacks/${stack.id}/schedule`;
		const values = { _csrf: user.csrf, service: "backup", preset: "custom", cron: "61 * * * *", timeout: "30", enabled: "1", intent: "save" };
		await form(user.cookie, path, values);
		expect(await page(user.cookie, `${path.replace("/schedule", "")}?tab=schedule`)).toContain("The schedule cannot be used.");
		await form(user.cookie, path, { ...values, cron: "@daily", service: "nope" });
		expect(await page(user.cookie, `${path.replace("/schedule", "")}?tab=schedule`)).toContain("Choose a service of this stack.");
		expect((await getSchedule(stack.id))!.schedule).toBe("30 1 * * 0");

		const removed = await form(user.cookie, path, { _csrf: user.csrf, intent: "remove" });
		expect(removed.status).toBe(303);
		expect(await getSchedule(stack.id)).toBeNull();
		expect(await skippedServices(stack.id)).toEqual([]);
	});
});

test("a transfer hands the schedule to the new copy", async () => {
	const host = await createHost("handover");
	const common = {
		hostId: host.host.id,
		directory: null,
		file: "compose.yaml",
		adopted: false,
		compose: "services:\n  a:\n    image: x\n",
		env: "",
		message: null,
		userId: null,
		deployed: false,
	};
	const from = await createStack({ ...common, name: "old-copy" });
	const to = await createStack({ ...common, name: "new-copy" });
	await saveSchedule({ stackId: from.id, service: "a", schedule: "@daily", timeoutMinutes: 60, skipOnDeploy: true, enabled: true, nextRunAt: null });
	expect(await handOverSchedule(from.id, to.id)).toBe(true);
	expect(await getSchedule(from.id)).toBeNull();
	expect(await skippedServices(to.id)).toEqual(["a"]);
	expect(await handOverSchedule(from.id, to.id)).toBe(false);
});
