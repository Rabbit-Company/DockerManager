import { describe, expect, test } from "bun:test";
import { Activities, activities } from "../src/controller/activity.ts";
import { Hub, type Socket } from "../src/controller/hub.ts";
import { LiveJobs } from "../src/controller/jobs.ts";
import { activityPanel, jobProgress } from "../src/controller/ssr/pages/activity.ts";
import { describePart, describeProgress, duration, isJobProgress, percent, type JobProgress } from "../src/shared/progress.ts";
import { parseAgentMessage } from "../src/shared/protocol.ts";

const MB = 1024 * 1024;
const info = (hostIds: number[], title = "Backup of app") => ({ title, href: "/hosts/1/stacks/1/backups/1", hostIds });

describe("progress text", () => {
	test("only well formed reports are taken", () => {
		expect(isJobProgress({ done: 1, total: 2, unit: "bytes" })).toBe(true);
		expect(isJobProgress({ done: 1, total: null, unit: "items", label: "Files", part: [1, 3] })).toBe(true);
		expect(isJobProgress({ done: -1, total: 2, unit: "bytes" })).toBe(false);
		expect(isJobProgress({ done: 1, total: 2, unit: "parsecs" })).toBe(false);
		expect(isJobProgress({ done: 1, total: 2, unit: "bytes", part: [1] })).toBe(false);
		expect(isJobProgress({ done: Number.NaN, total: 2, unit: "bytes" })).toBe(false);
		expect(isJobProgress({ done: 1, total: 2, unit: "bytes", label: "x".repeat(301) })).toBe(false);
	});

	test("shares stay below 100 while running, and a passed estimate counts as unknown", () => {
		expect(percent({ done: 50, total: 200, unit: "bytes" })).toBe(25);
		expect(percent({ done: 200, total: 200, unit: "bytes" })).toBe(99);
		expect(percent({ done: 300, total: 200, unit: "bytes" })).toBeNull();
		expect(percent({ done: 1, total: null, unit: "bytes" })).toBeNull();
		expect(percent(null)).toBeNull();
	});

	test("describes what is known", () => {
		expect(describeProgress({ done: 10 * MB, total: 40 * MB, unit: "bytes" }, 2 * MB)).toBe("25% | 10 MB of 40 MB | 2 MB/s | about 15s left");
		expect(describeProgress({ done: 50 * MB, total: 40 * MB, unit: "bytes" }, null)).toBe("50 MB so far");
		expect(describeProgress({ done: 3, total: null, unit: "items" }, null)).toBe("3 so far");
		expect(describeProgress(null, 5)).toBe("");
		expect(describePart({ done: 0, total: 1, unit: "bytes", label: "Volume data", part: [2, 5] })).toBe("Volume data (2 of 5)");
		expect(describePart({ done: 0, total: 1, unit: "bytes" })).toBe("");
		expect([duration(45), duration(182), duration(3900)]).toEqual(["45s", "3m 2s", "1h 5m"]);
	});
});

describe("activities", () => {
	test("keeps the last line of output as the step, without its time", () => {
		const list = new Activities();
		list.start("backup:1", info([1]));
		list.output("backup:1", "2026-12-24 10:00:00 Reading volumes\n2026-12-24 10:00:01 Packing app_data\n\n");
		expect(list.get("backup:1")?.step).toBe("Packing app_data");
		list.output("backup:1", `${"x".repeat(300)}\n`);
		expect(list.get("backup:1")?.step).toHaveLength(160);
	});

	test("measures a rate between reports and starts again when the count does", async () => {
		const list = new Activities();
		list.start("backup:1", info([1]));
		list.progress("backup:1", { done: 0, total: 100 * MB, unit: "bytes" });
		expect(list.get("backup:1")?.rate).toBeNull();
		await Bun.sleep(520);
		list.progress("backup:1", { done: 10 * MB, total: 100 * MB, unit: "bytes" });
		const rate = list.get("backup:1")!.rate!;
		expect(rate).toBeGreaterThan(10 * MB);
		expect(rate).toBeLessThan(25 * MB);
		// The restore after its check counts from zero again: the old rate stays until the next sample.
		list.progress("backup:1", { done: 0, total: 100 * MB, unit: "bytes" });
		expect(list.get("backup:1")?.rate).toBe(rate);
		list.progress("backup:1", { done: 3, total: 9, unit: "items" });
		expect(list.get("backup:1")?.rate).toBeNull();
		list.finish("backup:1", false);
		expect(list.get("backup:1")).toMatchObject({ status: "failed", rate: null });
		// Reports after the end are ignored.
		list.progress("backup:1", { done: 5, total: 9, unit: "items" });
		expect(list.get("backup:1")?.progress?.done).toBe(3);
	});

	test("lists running jobs first, only on hosts the account sees", () => {
		const list = new Activities();
		list.start("backup:1", info([1], "one"));
		list.start("move:2", info([1, 2], "move"));
		list.start("backup:3", info([3], "three"));
		list.start("system:0", info([], "controller"));
		list.finish("backup:1", true);
		const onlyTwo = list.list((id) => id === 2, false).map((entry) => entry.title);
		expect(onlyTwo).toEqual(["move"]);
		const strict = new Activities();
		strict.start("netcheck", { ...info([1, 2], "checks"), everyHost: true });
		expect(strict.list((id) => id === 2, false)).toEqual([]);
		expect(strict.list((id) => id <= 2, false).map((entry) => entry.title)).toEqual(["checks"]);
		const all = list.list(() => true, true).map((entry) => entry.title);
		expect(all.at(-1)).toBe("one");
		expect(all.slice(0, 3).sort()).toEqual(["controller", "move", "three"]);
	});

	test("keeps at most 25 finished jobs", () => {
		const list = new Activities();
		for (let i = 0; i < 30; i++) {
			list.start(`backup:${i}`, info([1]));
			list.finish(`backup:${i}`, true);
		}
		expect(list.list(() => true, true)).toHaveLength(25);
	});

	test("announces changes at most once a second", async () => {
		const list = new Activities();
		const sent: [string, string][] = [];
		list.attach((topic, data) => sent.push([topic, data]));
		list.start("backup:1", info([1]));
		for (let i = 0; i < 20; i++) list.output("backup:1", `line ${i}\n`);
		expect(sent).toHaveLength(0);
		await Bun.sleep(1100);
		expect(sent).toEqual([["activity", '{"type":"activity"}']]);
	});
});

describe("jobs report progress", () => {
	test("a job's progress reaches its page and the activity list", () => {
		const sent: [string, string][] = [];
		const jobs = new LiveJobs((topic, data) => sent.push([topic, data]));
		const job = jobs.begin("backup:77", info([1]));
		job.progress({ done: 5, total: 10, unit: "bytes", label: "Volume data" });
		expect(JSON.parse(sent.find(([topic]) => topic === "backup:77")![1])).toMatchObject({ type: "job.progress", job: "backup:77", progress: { done: 5 } });
		expect(activities.get("backup:77")?.progress?.label).toBe("Volume data");
		job.finish(true);
		job.progress({ done: 9, total: 10, unit: "bytes" });
		expect(activities.get("backup:77")).toMatchObject({ status: "ok", progress: { done: 5 } });
	});

	test("the hub passes an agent's reports to the job that asked", async () => {
		const hub = new Hub({ publish: () => {}, saveFacts: async () => {}, touch: async () => {}, metrics: () => {}, warn: () => {} }, 500);
		const sent: any[] = [];
		const agent: Socket = { send: (data) => void sent.push(JSON.parse(data)), close: () => {} };
		hub.attach(4, agent);
		const reports: JobProgress[] = [];
		let ended = false;
		const running = hub.runJob(4, "backup.run", {} as never, { data: () => {}, end: () => (ended = true), progress: (p) => reports.push(p) });
		const request = sent.find((message) => message.method === "backup.run");
		const stream = request.params.stream as string;
		hub.receive(4, agent, JSON.stringify({ type: "stream.progress", stream, progress: { done: 1, total: 4, unit: "bytes" } }));
		// A report that is not one is dropped before it reaches the job.
		hub.receive(4, agent, JSON.stringify({ type: "stream.progress", stream, progress: { done: "lots" } }));
		hub.receive(4, agent, JSON.stringify({ type: "res", id: request.id, ok: true, result: {} }));
		hub.receive(4, agent, JSON.stringify({ type: "stream.end", stream }));
		await running;
		expect(reports).toEqual([{ done: 1, total: 4, unit: "bytes" }]);
		expect(ended).toBe(true);
		expect(parseAgentMessage(JSON.stringify({ type: "stream.progress", stream, progress: { done: 1, total: 4, unit: "bytes" } }))).not.toBeNull();
	});
});

describe("activity panel", () => {
	test("shows running and finished jobs, with titles escaped", () => {
		const list = new Activities();
		list.start("backup:1", info([1], "Backup of <b>app</b>"));
		list.progress("backup:1", { done: 25, total: 100, unit: "bytes", label: "Volume data", part: [1, 2] });
		list.start("deploy:2", info([1], "Deploy of web"));
		list.finish("deploy:2", false);
		const text = String(activityPanel(list.list(() => true, true)));
		expect(text).toContain("Backup of &lt;b&gt;app&lt;/b&gt;");
		expect(text).toContain("Volume data (1 of 2)");
		expect(text).toContain('value="25"');
		expect(text).toContain('data-activity-running="1"');
		expect(text).toMatch(/Failed after \d+s/);
		expect(text).toContain("data-activity-clear");
		const empty = String(activityPanel([]));
		expect(empty).toContain("Nothing running");
		expect(empty).not.toContain("data-activity-clear");
	});

	test("a job page's bar is hidden until there is progress to show", () => {
		expect(String(jobProgress("backup:5", null, true))).toMatch(/<div class="job-progress"[^>]*hidden/);
		const list = new Activities();
		list.start("backup:5", info([1]));
		list.progress("backup:5", { done: 1, total: null, unit: "bytes" });
		const shown = String(jobProgress("backup:5", list.get("backup:5"), true));
		expect(shown).not.toMatch(/<div class="job-progress"[^>]*hidden/);
		// No total yet: the bar moves without a value.
		expect(shown).not.toContain("value=");
	});
});
