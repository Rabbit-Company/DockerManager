import { beforeEach, describe, expect, test } from "bun:test";
import { generateTOTP } from "@rabbit-company/totp";
import { getDestination } from "../src/controller/db/backups.ts";
import { createHost, enrollHost, getHost } from "../src/controller/db/hosts.ts";
import { sql } from "../src/controller/db/index.ts";
import { getShareUser, listShares, listShareUsers, sharesConfigFor } from "../src/controller/db/shares.ts";
import type { Hub, Socket } from "../src/controller/hub.ts";
import type { SharesConfig, SharesStatus } from "../src/shared/shares.ts";
import { get, post, signIn, testApp, type SignedIn } from "./helpers.ts";

/** Answers share requests the way an agent would. */
class FakeAgent implements Socket {
	sent: any[] = [];
	applied: SharesConfig[] = [];
	digest: string | null = null;
	fail: string | null = null;
	ownedBy = "ziga";
	hostId = 0;
	hub!: Hub;

	send(data: string) {
		const m = JSON.parse(data);
		this.sent.push(m);
		if (m.method === "shares.owner") {
			queueMicrotask(() => this.hub.receive(this.hostId, this, JSON.stringify({ type: "res", id: m.id, ok: true, result: { started: true } })));
			return;
		}
		if (m.method !== "shares.inspect" && m.method !== "shares.apply") return;
		queueMicrotask(() => {
			let reply: unknown;
			if (m.method === "shares.apply" && this.fail) reply = { type: "res", id: m.id, ok: false, error: this.fail };
			else if (m.method === "shares.apply") {
				this.applied.push(m.params);
				this.digest = m.params.digest;
				reply = { type: "res", id: m.id, ok: true, result: { notes: [], skipped: [] } };
			} else {
				const status: SharesStatus = {
					samba: { installed: true, active: true },
					nfs: { installed: false, active: false },
					digest: this.digest,
					owners: [{ name: "ziga", uid: 1000, group: "ziga" }],
					folders: m.params.shares.map((s: { name: string }) => ({ name: s.name, state: "ok", ownedBy: this.ownedBy })),
					sessions: [{ user: "alice", machine: "192.168.1.20", share: "media" }],
				};
				reply = { type: "res", id: m.id, ok: true, result: status };
			}
			this.hub.receive(this.hostId, this, JSON.stringify(reply));
		});
	}
	close() {}
}

async function code(user: SignedIn): Promise<string> {
	await sql`UPDATE users SET totp_last_step = 0`;
	return generateTOTP(user.secret);
}

describe("shares on the web", () => {
	let ctx: { app: ReturnType<typeof testApp>["app"]; hub: Hub; user: SignedIn; hostId: number; agent: FakeAgent };
	const page = async (path: string) => (await get(ctx.app, path, ctx.user.cookie)).text();
	const send = (path: string, values: Record<string, string>) => post(ctx.app, path, { _csrf: ctx.user.csrf, ...values }, ctx.user.cookie);

	beforeEach(async () => {
		const { app, hub } = testApp();
		const user = await signIn(app);
		const { host, token } = await createHost(`nas-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(token, "nas.lan");
		const agent = new FakeAgent();
		agent.hub = hub;
		agent.hostId = host.id;
		hub.attach(host.id, agent);
		ctx = { app, hub, user, hostId: host.id, agent };
	});

	test("is off until turned on with an authenticator code", async () => {
		expect(await page(`/hosts/${ctx.hostId}?tab=shares`)).toContain("File sharing is off");
		expect((await get(ctx.app, `/hosts/${ctx.hostId}/shares/new`, ctx.user.cookie)).status).toBe(303);
		await send(`/hosts/${ctx.hostId}/shares/sharing`, { on: "1", code: "000000" });
		expect((await getHost(ctx.hostId))!.fileSharing).toBe(false);
		await send(`/hosts/${ctx.hostId}/shares/sharing`, { on: "1", code: await code(ctx.user) });
		expect((await getHost(ctx.hostId))!.fileSharing).toBe(true);
		expect(await page(`/hosts/${ctx.hostId}?tab=settings`)).toContain("File sharing");
	});

	test("adds a user and a share, applies them and lists who is connected", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		const short = await (await send(`/hosts/${ctx.hostId}/shares/users`, { name: "alice", password: "short", confirm: "short" })).text();
		expect(short).toContain("at least 8");
		const owner = await (await send(`/hosts/${ctx.hostId}/shares/users`, { name: "ziga", password: "correct horse", confirm: "correct horse" })).text();
		expect(owner).toContain("regular user on this host");
		const added = await send(`/hosts/${ctx.hostId}/shares/users`, { name: "alice", password: "correct horse", confirm: "correct horse" });
		expect(added.headers.get("location")).toBe(`/hosts/${ctx.hostId}?tab=shares`);
		expect(ctx.agent.applied.at(-1)!.users).toEqual([{ name: "alice", password: "correct horse" }]);

		const form = await page(`/hosts/${ctx.hostId}/shares/new`);
		expect(form).toContain("ziga (id 1000, group ziga)");
		expect(form).toContain('name="access:alice"');
		const bad = await (
			await send(`/hosts/${ctx.hostId}/shares`, { name: "media", path: "/etc/media", owner: "ziga", smb: "1", "access:alice": "write" })
		).text();
		expect(bad).toContain("belongs to the system");
		await send(`/hosts/${ctx.hostId}/shares`, {
			name: "media",
			path: "/srv/tank/media/",
			owner: "ziga",
			smb: "1",
			"access:alice": "write",
			nfs: "1",
			clients: "192.168.1.0/24",
		});
		const [share] = await listShares(ctx.hostId);
		expect(share).toMatchObject({
			name: "media",
			path: "/srv/tank/media",
			owner: "ziga",
			smb: [{ user: "alice", access: "write" }],
			nfs: { clients: ["192.168.1.0/24"], readOnly: false },
		});
		expect(ctx.agent.applied.at(-1)!.shares.map((s) => s.name)).toEqual(["media"]);

		const tab = await page(`/hosts/${ctx.hostId}?tab=shares`);
		expect(tab).toContain("\\\\nas.lan\\media");
		expect(tab).toContain("nas.lan:/srv/tank/media");
		expect(tab).toContain("Connected now");
		expect(tab).toContain(`/hosts/${ctx.hostId}/shares/${share!.id}/connect`);
		const connect = await page(`/hosts/${ctx.hostId}/shares/${share!.id}/connect?server=192.168.1.10`);
		expect(connect).toContain("//192.168.1.10/media /mnt/media cifs");
		expect(connect).toContain("192.168.1.10:/srv/tank/media /mnt/media nfs nfsvers=4.2");
		expect(connect).not.toContain("correct horse");
		expect(await page(`/hosts/${ctx.hostId}/shares/${share!.id}/connect?server=${encodeURIComponent("x;rm -rf /")}`)).toContain("//nas.lan/media");
		expect(tab).not.toContain("does not have the latest share settings");
		expect(tab).toContain("apt install nfs-kernel-server");

		ctx.agent.digest = "0".repeat(64);
		expect(await page(`/hosts/${ctx.hostId}?tab=shares`)).toContain("does not have the latest share settings");
		await send(`/hosts/${ctx.hostId}/shares/apply`, {});
		expect(ctx.agent.digest).toBe((await sharesConfigFor(ctx.hostId)).digest);
	});

	test("keeps a user that is the only one of a share, and makes a backup destination from a share", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		await send(`/hosts/${ctx.hostId}/shares/users`, { name: "alice", password: "correct horse", confirm: "correct horse" });
		await send(`/hosts/${ctx.hostId}/shares`, { name: "backups", path: "/srv/tank/backups", owner: "ziga", smb: "1", "access:alice": "write" });
		const [share] = await listShares(ctx.hostId);
		const userId = (await listShareUsers(ctx.hostId))[0]!.id;
		await send(`/hosts/${ctx.hostId}/shares/users/${userId}/delete`, {});
		expect(await getShareUser(ctx.hostId, Number(userId))).not.toBeNull();

		const made = await send(`/hosts/${ctx.hostId}/shares/${share!.id}/destination`, { name: "NAS backups", server: "nas.lan", user: "alice" });
		const location = made.headers.get("location")!;
		expect(location).toMatch(/^\/backups\/destinations\/\d+$/);
		const destination = await getDestination(Number(location.split("/").at(-1)));
		expect(destination!.config).toEqual({ kind: "smb", share: "//nas.lan/backups", username: "alice", password: "correct horse", version: "3.0" });

		await send(`/hosts/${ctx.hostId}/shares/${share!.id}/delete`, {});
		expect(await listShares(ctx.hostId)).toEqual([]);
		await send(`/hosts/${ctx.hostId}/shares/users/${userId}/delete`, {});
		expect(await getShareUser(ctx.hostId, Number(userId))).toBeNull();
		expect(ctx.agent.applied.at(-1)).toMatchObject({ users: [], shares: [] });
	});

	test("makes an NFS backup destination and lets the backing up hosts in", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		const other = await createHost(`app-${Math.random().toString(36).slice(2, 8)}`);
		await enrollHost(other.token, "app.lan");
		await send(`/hosts/${ctx.hostId}/shares`, { name: "backups", path: "/srv/tank/backups", owner: "ziga", nfs: "1", clients: "192.168.1.5", read_only: "1" });
		const [share] = await listShares(ctx.hostId);
		const readOnly = await page(`/hosts/${ctx.hostId}/shares/${share!.id}/destination`);
		expect(readOnly).toContain("read only over NFS");
		await send(`/hosts/${ctx.hostId}/shares/${share!.id}`, { name: "backups", path: "/srv/tank/backups", owner: "ziga", nfs: "1", clients: "192.168.1.5" });

		const form = await page(`/hosts/${ctx.hostId}/shares/${share!.id}/destination`);
		const clients = /<textarea name="clients"[^>]*>([^<]*)<\/textarea>/.exec(form)![1]!.split("\n");
		expect(clients).toContain("app.lan");
		expect(clients).not.toContain("nas.lan");
		expect(new Set(clients).size).toBe(clients.length);
		expect(form).toContain("Mounted with NFS 4.2");
		const bad = await (
			await send(`/hosts/${ctx.hostId}/shares/${share!.id}/destination`, { protocol: "nfs", name: "NAS", server: "nas.lan", clients: "app lan" })
		).text();
		expect(bad).toContain("app lan is not an address");
		const made = await send(`/hosts/${ctx.hostId}/shares/${share!.id}/destination`, { protocol: "nfs", name: "NAS", server: "nas.lan", clients: "app.lan" });
		const location = made.headers.get("location")!;
		expect(location).toMatch(/^\/backups\/destinations\/\d+$/);
		expect((await getDestination(Number(location.split("/").at(-1))))!.config).toEqual({
			kind: "nfs",
			export: "nas.lan:/srv/tank/backups",
			options: "rw,nfsvers=4.2",
		});
		expect((await listShares(ctx.hostId))[0]!.nfs!.clients).toEqual(["192.168.1.5", "app.lan"]);
		expect(ctx.agent.applied.at(-1)!.shares[0]!.nfs!.clients).toEqual(["192.168.1.5", "app.lan"]);
	});

	test("sets the NFS versions of the host", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		expect(await page(`/hosts/${ctx.hostId}?tab=shares`)).toContain('name="version" value="4.2" checked');
		const body = new URLSearchParams({ _csrf: ctx.user.csrf });
		body.append("version", "3");
		body.append("version", "4.2");
		await ctx.app.handle(
			new Request(`http://controller.test/hosts/${ctx.hostId}/shares/nfs-versions`, {
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "http://controller.test", Cookie: ctx.user.cookie },
				body,
			}),
		);
		expect((await getHost(ctx.hostId))!.nfsVersions).toEqual(["3", "4.2"]);
		expect(ctx.agent.applied).toEqual([]);
		await send(`/hosts/${ctx.hostId}/shares`, { name: "media", path: "/srv/tank/media", owner: "ziga", nfs: "1", clients: "192.168.1.0/24" });
		expect(ctx.agent.applied.at(-1)!.nfsVersions).toEqual(["3", "4.2"]);
		await send(`/hosts/${ctx.hostId}/shares/nfs-versions`, {});
		expect((await getHost(ctx.hostId))!.nfsVersions).toEqual(["3", "4.2"]);
	});

	test("offers to give a folder to the share's owner, and lets macOS clients in", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		await send(`/hosts/${ctx.hostId}/shares`, { name: "media", path: "/srv/tank/media", owner: "ziga", nfs: "1", clients: "192.168.1.0/24", insecure: "1" });
		const [share] = await listShares(ctx.hostId);
		expect(share!.nfs).toEqual({ clients: ["192.168.1.0/24"], readOnly: false, insecure: true });
		expect(ctx.agent.applied.at(-1)!.shares[0]!.nfs!.insecure).toBe(true);
		expect(await page(`/hosts/${ctx.hostId}?tab=shares`)).not.toContain("Give to ziga");
		ctx.agent.ownedBy = "root";
		const tab = await page(`/hosts/${ctx.hostId}?tab=shares`);
		expect(tab).toContain("Owned by root, so writes fail.");
		expect(tab).toContain(`action="/hosts/${ctx.hostId}/shares/${share!.id}/owner"`);
		await send(`/hosts/${ctx.hostId}/shares/${share!.id}/owner`, {});
		expect(ctx.agent.sent.find((m) => m.method === "shares.owner")!.params).toEqual({ path: "/srv/tank/media", mount: "/", owner: "ziga" });
	});

	test("offers Time Machine and a recycle bin on SMB shares", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		await send(`/hosts/${ctx.hostId}/shares/users`, { name: "mac", password: "correct horse", confirm: "correct horse" });
		const base = { name: "tm", path: "/srv/tank/tm", owner: "ziga", smb: "1", "access:mac": "write" };
		const bad = await (await send(`/hosts/${ctx.hostId}/shares`, { ...base, time_machine: "1", tm_max_gb: "lots" })).text();
		expect(bad).toContain("size limit");
		await send(`/hosts/${ctx.hostId}/shares`, { ...base, time_machine: "1", tm_max_gb: "800", recycle: "1", recycle_days: "14" });
		const [share] = await listShares(ctx.hostId);
		expect(share).toMatchObject({ timeMachine: { maxSizeGb: 800 }, recycle: { days: 14 } });
		expect(ctx.agent.applied.at(-1)!.shares[0]).toMatchObject({ timeMachine: { maxSizeGb: 800 }, recycle: { days: 14 } });
		const tab = await page(`/hosts/${ctx.hostId}?tab=shares`);
		expect(tab).toContain("Time Machine, up to 800 GB");
		expect(tab).toContain("Recycle bin, 14 days");
		expect(await page(`/hosts/${ctx.hostId}/shares/${share!.id}/connect`)).toContain("tmutil setdestination -ap smb://mac@nas.lan/tm");
	});

	test("saves the change and says so when the host refuses it", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		ctx.agent.fail = "Install Samba on this host for SMB shares: apt install samba";
		await send(`/hosts/${ctx.hostId}/shares/users`, { name: "alice", password: "correct horse", confirm: "correct horse" });
		const tab = await page(`/hosts/${ctx.hostId}?tab=shares`);
		expect(tab).toContain("the host did not take it: Install Samba");
		expect(tab).toContain("alice");
	});

	test("lets only admins change shares", async () => {
		await sql`UPDATE hosts SET file_sharing = 1 WHERE id = ${ctx.hostId}`;
		await sql`UPDATE users SET role = 'viewer' WHERE username = ${ctx.user.username}`;
		expect((await get(ctx.app, `/hosts/${ctx.hostId}/shares/new`, ctx.user.cookie)).status).toBe(403);
		expect(await page(`/hosts/${ctx.hostId}?tab=shares`)).not.toContain("Add share");
	});
});
