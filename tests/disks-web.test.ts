import { beforeEach, describe, expect, test } from "bun:test";
import { generateTOTP } from "@rabbit-company/totp";
import { knownArrays, rememberArray } from "../src/controller/db/arrays.ts";
import { createHost, enrollHost, getHost } from "../src/controller/db/hosts.ts";
import { sql } from "../src/controller/db/index.ts";
import { managementProblem } from "../src/controller/disks.ts";
import { importCandidates } from "../src/controller/ssr/pages/disks.ts";
import type { Socket } from "../src/controller/hub.ts";
import type { BlockDisk, StorageReport } from "../src/shared/protocol.ts";
import { get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

class FakeSocket implements Socket {
	sent: any[] = [];
	send(data: string) {
		this.sent.push(JSON.parse(data));
	}
	close() {}
}

const TB = 4_000_787_030_016;
const free = (name: string, serial: string): BlockDisk => ({
	name,
	path: `/dev/${name}`,
	byId: `/dev/disk/by-id/ata-WDC_${serial}`,
	sizeBytes: TB,
	model: "WDC WD40EFRX",
	serial,
	transport: "sata",
	rotational: true,
	removable: false,
	readOnly: false,
	status: "free",
	reasons: [],
});

const report = (extra: Partial<StorageReport> = {}): StorageReport => ({
	takenAt: Date.now(),
	smartctl: "ok",
	drives: [],
	ata: [],
	arrays: [],
	disks: [
		{ ...free("nvme0n1", "SYS"), transport: "nvme", status: "system", reasons: ["holds /"] },
		free("sda", "WD-WCC7K1111111"),
		free("sdb", "WD-WCC7K2222222"),
	],
	inventoryError: null,
	management: { root: true, missing: [], xfs: false, busy: false },
	...extra,
});

/** A fresh authenticator code. Each code works once, so the last used step is reset first. */
async function code(user: SignedIn): Promise<string> {
	await sql`UPDATE users SET totp_last_step = 0`;
	return generateTOTP(user.secret);
}

describe("disk management on the web", () => {
	let ctx: { app: ReturnType<typeof testApp>["app"]; hub: ReturnType<typeof testApp>["hub"]; user: SignedIn; hostId: number; agent: FakeSocket };

	const send = (message: unknown) => ctx.hub.receive(ctx.hostId, ctx.agent, JSON.stringify(message));
	const page = async (path: string) => (await get(ctx.app, path, ctx.user.cookie)).text();

	beforeEach(async () => {
		const { app, hub } = testApp();
		const user = await signIn(app);
		const { host, token } = await createHost(`nas-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "nas.lan");
		const agent = new FakeSocket();
		hub.attach(host.id, agent);
		ctx = { app, hub, user, hostId: host.id, agent };
		send({ type: "storage", storage: report() });
	});

	test("is off until turned on with an authenticator code", async () => {
		const blocked = await get(ctx.app, `/hosts/${ctx.hostId}/disks/new`, ctx.user.cookie);
		expect(blocked.status).toBe(303);
		expect(await page(`/hosts/${ctx.hostId}?tab=storage`)).toContain("turn on disk management");
		const wrong = await post(ctx.app, `/hosts/${ctx.hostId}/disks/management`, { _csrf: ctx.user.csrf, on: "1", code: "000000" }, ctx.user.cookie);
		expect(wrong.status).toBe(303);
		expect((await getHost(ctx.hostId))!.diskManagement).toBe(false);
		await post(ctx.app, `/hosts/${ctx.hostId}/disks/management`, { _csrf: ctx.user.csrf, on: "1", code: await code(ctx.user) }, ctx.user.cookie);
		expect((await getHost(ctx.hostId))!.diskManagement).toBe(true);
		expect(await page(`/hosts/${ctx.hostId}?tab=storage`)).toContain(`href="/hosts/${ctx.hostId}/disks/new"`);
		await post(ctx.app, `/hosts/${ctx.hostId}/disks/management`, { _csrf: ctx.user.csrf, on: "0" }, ctx.user.cookie);
		expect((await getHost(ctx.hostId))!.diskManagement).toBe(false);
	});

	test("creates an array after the serials and a code are confirmed", async () => {
		await sql`UPDATE hosts SET disk_management = 1 WHERE id = ${ctx.hostId}`;
		const form = await page(`/hosts/${ctx.hostId}/disks/new`);
		expect(form).toContain('value="sda"');
		expect(form).not.toContain('value="nvme0n1"');
		const values = { _csrf: ctx.user.csrf, name: "tank", level: "raid1", filesystem: "ext4", mount_point: "", disk: "sda" };
		const tooFew = await (await post(ctx.app, `/hosts/${ctx.hostId}/disks/review`, values, ctx.user.cookie)).text();
		expect(tooFew).toContain("RAID 1 needs at least 2 disks.");
		const body = new URLSearchParams({ ...values });
		body.append("disk", "sdb");
		const review = await (
			await ctx.app.handle(
				new Request(`http://controller.test/hosts/${ctx.hostId}/disks/review`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: ctx.user.cookie },
					body,
				}),
			)
		).text();
		expect(review).toContain("These disks will be erased");
		expect(review).toContain("/srv/tank");
		const create = async (extra: Record<string, string>) => {
			const b = new URLSearchParams({ _csrf: ctx.user.csrf, name: "tank", level: "raid1", filesystem: "ext4", mount_point: "/srv/tank", ...extra });
			b.append("disk", "sda");
			b.append("disk", "sdb");
			return ctx.app.handle(
				new Request(`http://controller.test/hosts/${ctx.hostId}/disks/create`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: ctx.user.cookie },
					body: b,
				}),
			);
		};
		const wrongSerial = await create({ confirm_sda: "1111", confirm_sdb: "9999", code: await code(ctx.user) });
		expect(await wrongSerial.text()).toContain("does not match the serial of /dev/sdb");
		expect(ctx.agent.sent.some((m) => m.method === "disks.create")).toBe(false);
		const wrongCode = await create({ confirm_sda: "1111", confirm_sdb: "2222", code: "000000" });
		expect(await wrongCode.text()).toContain("authenticator code did not work");

		const started = create({ confirm_sda: "1111", confirm_sdb: "2222", code: await code(ctx.user) });
		await Bun.sleep(20);
		const req = ctx.agent.sent.find((m) => m.method === "disks.create");
		expect(req.params).toMatchObject({
			name: "tank",
			level: "raid1",
			filesystem: "ext4",
			mountPoint: "/srv/tank",
			disks: [
				{ name: "sda", serial: "WD-WCC7K1111111", sizeBytes: TB },
				{ name: "sdb", serial: "WD-WCC7K2222222", sizeBytes: TB },
			],
		});
		send({ type: "res", id: req.id, ok: true, result: { ok: true } });
		const response = await started;
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe(`/hosts/${ctx.hostId}/disks/job`);
		send({ type: "stream", stream: req.params.stream, data: "Partitioning /dev/sda\n" });
		send({
			type: "stream.end",
			stream: req.params.stream,
			result: { device: "/dev/md127", name: "tank", uuid: "aaaa:bbbb", level: "raid1", filesystem: "ext4", mountPoint: "/srv/tank" },
		});
		await Bun.sleep(20);
		expect(await knownArrays(ctx.hostId)).toEqual([{ uuid: "aaaa:bbbb", name: "tank", level: "raid1", filesystem: "ext4", mountPoint: "/srv/tank" }]);
		const job = await page(`/hosts/${ctx.hostId}/disks/job`);
		expect(job).toContain("Create array tank finished");
		expect(job).toContain("Partitioning /dev/sda");
	});

	test("replaces a member and starts a check from the array page", async () => {
		await sql`UPDATE hosts SET disk_management = 1 WHERE id = ${ctx.hostId}`;
		const array = {
			device: "/dev/md127",
			level: "raid1",
			state: "clean",
			raidDisks: 2,
			degraded: 1,
			syncAction: "idle",
			members: ["sdx1", "sdy1"],
			name: "tank",
			memberStates: [
				{ name: "sdx1", state: "in_sync", slot: 0 },
				{ name: "sdy1", state: "faulty", slot: 1 },
			],
			mounts: ["/srv/tank"],
			system: false,
		};
		const disks = [...report().disks!, { ...free("sdx", "WD-X"), status: "in-use" as const, reasons: ["member of md127"] }];
		send({ type: "storage", storage: report({ arrays: [array], disks }) });
		const view = await page(`/hosts/${ctx.hostId}/disks/arrays/md127`);
		expect(view).toContain(`/hosts/${ctx.hostId}/disks/arrays/md127/replace/sdy1`);
		expect(view).toContain(`/hosts/${ctx.hostId}/disks/arrays/md127/remove/sdy1`);
		expect(view).not.toContain(`/hosts/${ctx.hostId}/disks/arrays/md127/remove/sdx1`);
		expect(view).toContain("1 member is missing");
		expect(await page(`/hosts/${ctx.hostId}/disks/arrays/md127/replace/sdy1`)).toContain('value="sda"');

		const replace = async (values: Record<string, string>) => {
			const b = new URLSearchParams({ _csrf: ctx.user.csrf, ...values });
			b.append("member", "sdx1");
			b.append("member", "sdy1");
			return ctx.app.handle(
				new Request(`http://controller.test/hosts/${ctx.hostId}/disks/arrays/md127/replace/sdy1`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: ctx.user.cookie },
					body: b,
				}),
			);
		};
		expect(await (await replace({ disk: "sda", confirm: "0000", code: await code(ctx.user) })).text()).toContain("does not match the serial of /dev/sda");
		const started = replace({ disk: "sda", confirm: "1111", code: await code(ctx.user) });
		await Bun.sleep(20);
		const req = ctx.agent.sent.find((m) => m.method === "disks.member");
		expect(req.params).toMatchObject({
			device: "md127",
			members: ["sdx1", "sdy1"],
			action: "replace",
			member: "sdy1",
			disk: { name: "sda", serial: "WD-WCC7K1111111", sizeBytes: TB },
		});
		send({ type: "res", id: req.id, ok: true, result: { ok: true } });
		expect((await started).headers.get("location")).toBe(`/hosts/${ctx.hostId}/disks/job`);
		send({ type: "stream.end", stream: req.params.stream });
		await Bun.sleep(10);

		const checking = post(ctx.app, `/hosts/${ctx.hostId}/disks/arrays/md127/check`, { _csrf: ctx.user.csrf, action: "check" }, ctx.user.cookie);
		await Bun.sleep(20);
		const check = ctx.agent.sent.find((m) => m.method === "disks.check");
		expect(check.params).toEqual({ device: "md127", action: "check" });
		send({ type: "res", id: check.id, ok: true, result: { ok: true } });
		expect((await checking).status).toBe(303);
	});

	test("imports an array found on the disks at the place it was mounted before", async () => {
		await sql`UPDATE hosts SET disk_management = 1 WHERE id = ${ctx.hostId}`;
		const uuid = "aaaa1111:bbbb2222:cccc3333:dddd4444";
		await rememberArray(ctx.hostId, { uuid, name: "tank", level: "raid1", filesystem: "ext4", mountPoint: "/srv/media" });
		send({ type: "storage", storage: report({ dormant: [{ uuid, name: "tank", level: "raid1", devices: ["sdx1", "sdy1"] }] }) });
		const tab = await page(`/hosts/${ctx.hostId}?tab=storage`);
		expect(tab).toContain("Arrays to set up");
		expect(tab).toContain(`/hosts/${ctx.hostId}/disks/import?uuid=${encodeURIComponent(uuid)}`);
		const form = await page(`/hosts/${ctx.hostId}/disks/import?uuid=${encodeURIComponent(uuid)}`);
		expect(form).toContain('value="/srv/media"');
		expect(form).toContain("RabbitHop mounted it at");
		const bad = await post(ctx.app, `/hosts/${ctx.hostId}/disks/import`, { _csrf: ctx.user.csrf, uuid, mount_point: "/etc" }, ctx.user.cookie);
		expect(await bad.text()).toContain("belongs to the system");
		const started = post(ctx.app, `/hosts/${ctx.hostId}/disks/import`, { _csrf: ctx.user.csrf, uuid, mount_point: "/srv/media" }, ctx.user.cookie);
		await Bun.sleep(20);
		const req = ctx.agent.sent.find((m) => m.method === "disks.import");
		expect(req.params).toMatchObject({ uuid, mountPoint: "/srv/media" });
		send({ type: "res", id: req.id, ok: true, result: { ok: true } });
		expect((await started).headers.get("location")).toBe(`/hosts/${ctx.hostId}/disks/job`);
	});

	test("deletes an array after its name and a code are typed, and never offers the system's arrays", async () => {
		await sql`UPDATE hosts SET disk_management = 1 WHERE id = ${ctx.hostId}`;
		const array = {
			device: "/dev/md127",
			level: "raid1",
			state: "clean",
			raidDisks: 2,
			degraded: 0,
			syncAction: "idle",
			members: ["sda1", "sdb1"],
			name: "tank",
		};
		send({
			type: "storage",
			storage: report({
				arrays: [
					{ ...array, mounts: ["/srv/tank"], system: false },
					{
						device: "/dev/md0",
						level: "raid1",
						state: "clean",
						raidDisks: 2,
						degraded: 0,
						syncAction: "idle",
						members: ["nvme0n1p2"],
						system: true,
						mounts: ["/"],
					},
				],
			}),
		});
		const tab = await page(`/hosts/${ctx.hostId}?tab=storage`);
		expect(tab).toContain(`href="/hosts/${ctx.hostId}/disks/arrays/md127"`);
		expect(await page(`/hosts/${ctx.hostId}/disks/arrays/md127`)).toContain(`/hosts/${ctx.hostId}/disks/arrays/md127/delete`);
		const system = await page(`/hosts/${ctx.hostId}/disks/arrays/md0`);
		expect(system).not.toContain(`/hosts/${ctx.hostId}/disks/arrays/md0/delete`);
		expect(system).toContain("holds the running system");
		expect((await get(ctx.app, `/hosts/${ctx.hostId}/disks/arrays/md0/delete`, ctx.user.cookie)).status).toBe(303);
		const remove = (values: Record<string, string>) => {
			const b = new URLSearchParams({ _csrf: ctx.user.csrf, ...values });
			b.append("member", "sda1");
			b.append("member", "sdb1");
			return ctx.app.handle(
				new Request(`http://controller.test/hosts/${ctx.hostId}/disks/arrays/md127/delete`, {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: ctx.user.cookie },
					body: b,
				}),
			);
		};
		expect(await (await remove({ confirm: "md127", code: await code(ctx.user) })).text()).toContain("Type tank exactly");
		const started = remove({ confirm: "tank", code: await code(ctx.user) });
		await Bun.sleep(20);
		const req = ctx.agent.sent.find((m) => m.method === "disks.delete");
		expect(req.params).toMatchObject({ device: "md127", members: ["sda1", "sdb1"] });
		send({ type: "res", id: req.id, ok: true, result: { ok: true } });
		expect((await started).status).toBe(303);
	});
});

test("lists arrays that would not come back after a reboot", () => {
	const base = { device: "/dev/md127", level: "raid1", state: "clean", raidDisks: 2, degraded: 0, syncAction: "idle", members: ["sda1", "sdb1"], name: "tank" };
	const ok = { ...base, uuid: "a", filesystem: "ext4", mounts: ["/srv/tank"], persistent: { mdadmConf: true, fstab: true } };
	expect(importCandidates([ok], [])).toEqual([]);
	expect(importCandidates([{ ...ok, persistent: { mdadmConf: false, fstab: false } }], [])[0]?.missing).toEqual(["not in mdadm.conf", "not in /etc/fstab"]);
	expect(importCandidates([{ ...ok, mounts: [], persistent: { mdadmConf: true, fstab: true } }], [])[0]?.missing).toEqual(["not mounted"]);
	expect(importCandidates([{ ...ok, system: true, persistent: { mdadmConf: false, fstab: false } }], [])).toEqual([]);
	expect(importCandidates([{ ...base }], [])).toEqual([]);
});

test("says why disks cannot be changed", () => {
	const on = { diskManagement: true };
	expect(managementProblem({ diskManagement: false }, report(), true)).toContain("off for this host");
	expect(managementProblem(on, report(), false)).toBe("The agent is offline.");
	expect(managementProblem(on, { ...report(), management: undefined }, true)).toBe("Update the agent to manage disks.");
	expect(managementProblem(on, report({ management: { root: false, missing: [], xfs: false, busy: false } }), true)).toContain("root");
	expect(managementProblem(on, report({ management: { root: true, missing: ["gdisk", "mdadm"], xfs: false, busy: false } }), true)).toBe(
		"Install gdisk, mdadm on this host first.",
	);
	expect(managementProblem(on, report(), true)).toBeNull();
});
