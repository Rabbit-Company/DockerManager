import { expect, test } from "bun:test";
import { changedFilesystems, filesystemSetting, keepsHistory, raisesAlerts } from "../src/controller/db/filesystems.ts";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { MetricsStore } from "../src/controller/db/metrics.ts";
import type { MetricsSample } from "../src/shared/protocol.ts";
import { get, post, signIn, testApp } from "./helpers.ts";

test("history and alerts are switched per filesystem on the host's Settings tab", async () => {
	const { app } = testApp();
	const user = await signIn(app);
	const { host, token } = await createHost("disks");
	await enrollHost(token, "disks.example");

	const now = Math.floor(Date.now() / 1000);
	const sample: MetricsSample = {
		t: now - 30,
		interval: 10,
		host: {
			cpu: 0.1,
			cpus: 2,
			mem: 1,
			memTotal: 2,
			load1: 0,
			netRx: 0,
			netTx: 0,
			blkRead: 0,
			blkWrite: 0,
			filesystems: [
				{ mount: "/", fstype: "ext4", size: 100, used: 40, avail: 50 },
				{ mount: "/media/usb", fstype: "vfat", size: 10, used: 1, avail: 9 },
			],
		},
		containers: [],
	};
	const store = new MetricsStore();
	store.add(host.id, [sample]);
	await store.flush();
	const mounts = async () => {
		const res = await get(app, `/hosts/${host.id}/metrics.json?range=1h`, user.cookie);
		return ((await res.json()) as { filesystems: { mount: string }[] }).filesystems.map((f) => f.mount);
	};
	expect(await mounts()).toEqual(["/", "/media/usb"]);

	const res = await post(
		app,
		`/hosts/${host.id}/filesystems`,
		{ _csrf: user.csrf, mount: "/media/usb", alerts: "/media/usb" } as Record<string, string>,
		user.cookie,
	);
	expect(res.status).toBe(303);
	expect(filesystemSetting(host.id, "/media/usb")).toEqual({ mount: "/media/usb", history: false, alerts: true });
	expect(keepsHistory(host.id, "/")).toBe(true);
	expect(await mounts()).toEqual(["/"]);

	const page = await (await get(app, `/hosts/${host.id}?tab=settings`, user.cookie)).text();
	expect(page).toContain("Filesystems saved.");
	expect(page).toContain("/media/usb");
	expect(page).toContain("not reported now");

	const form = new URLSearchParams();
	form.set("_csrf", user.csrf);
	for (const m of ["/", "/media/usb"]) form.append("mount", m);
	form.append("history", "/");
	form.append("history", "/media/usb");
	form.append("alerts", "/media/usb");
	await app.handle(
		new Request(`http://controller.test/hosts/${host.id}/filesystems`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: user.cookie },
			body: form,
		}),
	);
	expect(raisesAlerts(host.id, "/")).toBe(false);
	expect(keepsHistory(host.id, "/media/usb")).toBe(true);
	expect(changedFilesystems(host.id).map((s) => s.mount)).toEqual(["/"]);
});
