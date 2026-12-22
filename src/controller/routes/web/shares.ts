import type { Web } from "@rabbit-company/web";
import { generateKey } from "../../../agent/backup/crypto.ts";
import { covers, parseRules } from "../../../shared/firewall.ts";
import type { DestinationConfig } from "../../../shared/protocol.ts";
import {
	isNfsVersion,
	mountOf,
	newestNfsVersion,
	NFS_VERSIONS,
	nfsClient,
	sharePasswordProblem,
	shareProblem,
	shareUserProblem,
	type NfsVersion,
	type ShareAccess,
	type SharesStatus,
} from "../../../shared/shares.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { knownArrays } from "../../db/arrays.ts";
import { audit } from "../../db/audit.ts";
import { createDestination } from "../../db/backups.ts";
import { getFirewall, type StoredFirewall } from "../../db/firewall.ts";
import { getHost, listHosts, type Host } from "../../db/hosts.ts";
import {
	createShare,
	createShareUser,
	deleteShare,
	deleteShareUser,
	getShare,
	getShareUser,
	listShares,
	listShareUsers,
	setFileSharing,
	setNfsVersions,
	setShareUserPassword,
	updateShare,
	type Share,
	type ShareInput,
} from "../../db/shares.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { agentMessage, sharingProblem, type ShareOperations } from "../../shares.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import {
	confirmPage,
	connectGuide,
	destinationFromSharePage,
	shareConnectPage,
	shareFormPage,
	sharesTab,
	shareUserPage,
	type DestinationForm,
	type ShareForm,
} from "../../ssr/pages/shares.ts";
import type { AppContext, AppState } from "../../types.ts";
import type { KeyFlash } from "./backups.ts";
import { codeAccepted } from "./disks.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

/** The name other machines reach a host at, as far as RabbitHop knows. */
export function serverName(host: Host): string {
	return host.hostname ?? host.facts?.hostname ?? host.name;
}

/** Ports a share needs that the host firewall, as RabbitHop set it, drops. */
export function blockedPorts(firewall: StoredFirewall | null, smb: boolean, nfs: boolean, nfsv3 = false): string[] {
	if (!firewall || (firewall.status !== "active" && firewall.status !== "pending")) return [];
	const rules = parseRules(firewall.rules).rules.filter((r) => r.scope === "host");
	const dropped = (port: number) => {
		const first = rules.find((r) => covers(r, port, "tcp"));
		return first ? first.action === "deny" : firewall.hostDefault === "drop";
	};
	const out: string[] = [];
	if (smb && dropped(445)) out.push("445 for SMB");
	if (nfs && dropped(2049)) out.push("2049 for NFS");
	if (nfs && nfsv3 && dropped(111)) out.push("111 for NFSv3");
	return out;
}

/** Mount points of arrays and disks on a host, where shares usually go. */
async function placesOf(hub: Hub, host: Host): Promise<string[]> {
	const found = new Set<string>();
	for (const fs of hub.latest(host.id)?.host?.filesystems ?? []) found.add(fs.mount);
	for (const a of hub.storage(host.id)?.arrays ?? []) for (const m of a.mounts ?? []) found.add(m);
	for (const a of await knownArrays(host.id)) found.add(a.mountPoint);
	return [...found].filter((m) => m !== "/" && !m.startsWith("/boot")).sort();
}

/** The Shares tab of a host. */
export async function sharesBody(hub: Hub, ops: ShareOperations, host: Host, auth: Auth): Promise<SafeHtml> {
	const [shares, users] = await Promise.all([listShares(host.id), listShareUsers(host.id)]);
	let status: SharesStatus | null = null;
	let statusError: string | null = null;
	if (host.fileSharing) {
		if (!hub.isOnline(host.id)) statusError = "The agent is offline, so the state of the shares is unknown.";
		else
			try {
				status = await ops.status(host);
			} catch (err) {
				statusError = agentMessage(err);
			}
	}
	const wanted = await ops.digest(host);
	const stale = status !== null && (shares.length > 0 || users.length > 0 || status.digest !== null) && status.digest !== wanted;
	return sharesTab({
		hostId: host.id,
		csrf: auth.session.csrf,
		on: host.fileSharing,
		admin: auth.user.role === "admin",
		shares,
		users,
		status,
		statusError,
		stale,
		blocked: blockedPorts(
			await getFirewall(host.id),
			shares.some((s) => s.smb),
			shares.some((s) => s.nfs),
			host.nfsVersions.includes("3"),
		),
		nfsVersions: host.nfsVersions,
		server: serverName(host),
	});
}

function readShareForm(form: FormData, users: string[]): ShareForm {
	const access: ShareForm["access"] = {};
	for (const name of users) {
		const v = field(form, `access:${name}`);
		access[name] = v === "read" || v === "write" ? v : "";
	}
	return {
		name: field(form, "name").trim().toLowerCase(),
		path: field(form, "path")
			.trim()
			.replace(/(.)\/+$/, "$1"),
		owner: field(form, "owner").trim(),
		smb: field(form, "smb") === "1",
		access,
		nfs: field(form, "nfs") === "1",
		clients: field(form, "clients").slice(0, 4000),
		readOnly: field(form, "read_only") === "1",
		insecure: field(form, "insecure") === "1",
		timeMachine: field(form, "time_machine") === "1",
		maxSizeGb: field(form, "tm_max_gb").trim().slice(0, 10),
		recycle: field(form, "recycle") === "1",
		recycleDays: field(form, "recycle_days").trim().slice(0, 5),
	};
}

function formOf(share: Share): ShareForm {
	return {
		name: share.name,
		path: share.path,
		owner: share.owner,
		smb: share.smb !== null,
		access: Object.fromEntries((share.smb ?? []).map((a) => [a.user, a.access])),
		nfs: share.nfs !== null,
		clients: (share.nfs?.clients ?? []).join("\n"),
		readOnly: share.nfs?.readOnly ?? false,
		insecure: share.nfs?.insecure ?? false,
		timeMachine: share.timeMachine !== null,
		maxSizeGb: share.timeMachine?.maxSizeGb ? String(share.timeMachine.maxSizeGb) : "",
		recycle: share.recycle !== null,
		recycleDays: String(share.recycle?.days ?? 30),
	};
}

/** The form as a share, or what is wrong with it. */
export function shareInput(form: ShareForm, users: string[], places: string[], owners: string[] | null): { input: ShareInput } | { problem: string } {
	const clients: string[] = [];
	for (const line of form.clients.split(/[\n,]+/)) {
		if (line.trim() === "") continue;
		const client = nfsClient(line);
		if (!client) return { problem: `${line.trim()} is not an address, network or host name.` };
		if (!clients.includes(client)) clients.push(client);
	}
	const access = users.filter((u) => form.access[u]).map((u) => ({ user: u, access: form.access[u] as ShareAccess }));
	const input: ShareInput = {
		name: form.name,
		path: form.path,
		mount: mountOf(form.path, ["/", ...places]) ?? "/",
		owner: form.owner,
		smb: form.smb ? access : null,
		nfs: form.nfs ? { clients, readOnly: form.readOnly, insecure: form.insecure } : null,
		timeMachine: form.smb && form.timeMachine ? { maxSizeGb: form.maxSizeGb === "" ? null : /^\d+$/.test(form.maxSizeGb) ? Number(form.maxSizeGb) : -1 } : null,
		recycle: form.smb && form.recycle ? { days: /^\d+$/.test(form.recycleDays) ? Number(form.recycleDays) : -1 } : null,
	};
	const problem = shareProblem({ ...input, smb: input.smb ? { users: input.smb } : null }, users);
	if (problem) return { problem };
	if (owners && !owners.includes(input.owner)) return { problem: `${input.owner} is not a regular user on this host.` };
	if (users.includes(input.owner)) return { problem: "A share user cannot own a share. Pick a regular Linux user." };
	return { input };
}

export function shareRoutes(app: Web<AppState>, hub: Hub, ops: ShareOperations): void {
	const load = async (ctx: AppContext): Promise<Host> => {
		const host = await getHost(intParam(ctx.params.id));
		if (!host) throw notFound("This host does not exist.");
		return host;
	};
	const tab = (host: Host) => `/hosts/${host.id}?tab=shares`;
	const crumbs = (host: Host, label: string): Crumb[] => [{ label: "Datacenter", href: "/" }, { label: host.name, href: tab(host) }, { label }];
	const render = async (auth: Auth, host: Host, title: string, content: SafeHtml, status = 200) =>
		page(shell({ title, crumbs: crumbs(host, title), hostId: host.id, auth, tree: await treeHosts(hub), flash: popFlash(auth) }, content), status);
	const user = (auth: Auth, ctx: AppContext) => ({ id: auth.user.id, ip: clientIp(ctx) });
	const admin = (auth: Auth) => {
		if (auth.user.role !== "admin") throw new ApiError(403, "forbidden", "Only admins can change shares.");
	};
	const usable = (auth: Auth, host: Host): Response | null => {
		const problem = sharingProblem(host, hub.isOnline(host.id));
		if (!problem) return null;
		flash(auth, { kind: "error", text: problem });
		return redirect(tab(host));
	};
	/** Starts a change: signed in admin, valid form, host that takes shares. */
	const begin = async (ctx: AppContext, post: boolean) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return { stop: auth };
		const form = post ? await formData(ctx) : null;
		if (form) checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return { stop: blocked };
		return { auth, host, form: form ?? new FormData() };
	};
	/** Sends the setup to the host and says how it went. */
	const applyAndReport = async (auth: Auth, ctx: AppContext, host: Host, reason: string, done: string) => {
		try {
			const result = await ops.apply(host, user(auth, ctx), reason);
			const left =
				result.skipped.length > 0
					? ` Left out ${result.skipped.join(", ")}, because ${result.skipped.length === 1 ? "its filesystem is" : "their filesystems are"} not mounted.`
					: "";
			flash(auth, { kind: left ? "error" : "ok", text: `${done}${left}` });
		} catch (err) {
			flash(auth, { kind: "error", text: `Saved, but the host did not take it: ${(err as Error).message}` });
		}
		return redirect(tab(host));
	};
	const owners = async (host: Host) => {
		try {
			return (await ops.status(host)).owners;
		} catch {
			return null;
		}
	};
	const sharePage = async (auth: Auth, host: Host, shareId: number | null, form: ShareForm, error?: string) => {
		const [users, places, ownerList] = await Promise.all([listShareUsers(host.id), placesOf(hub, host), owners(host)]);
		const onSystem = form.path !== "" && (mountOf(form.path, ["/", ...places]) ?? "/") === "/";
		return render(
			auth,
			host,
			shareId === null ? "Add share" : form.name,
			shareFormPage({ hostId: host.id, csrf: auth.session.csrf, shareId, form, users, owners: ownerList, places, onSystem, error }),
			error ? 400 : 200,
		);
	};

	app.post("/hosts/:id/shares/sharing", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const on = field(form, "on") === "1";
		if (on && !(await codeAccepted(auth, field(form, "code")))) {
			await audit({ userId: auth.user.id, hostId: host.id, action: "host.file_sharing", target: "on", ok: false, detail: "wrong code", ip: clientIp(ctx) });
			flash(auth, { kind: "error", text: "That code did not work. Wait for the next one and try again." });
			return redirect(`/hosts/${host.id}?tab=settings`);
		}
		await setFileSharing(host.id, on);
		await audit({ userId: auth.user.id, hostId: host.id, action: "host.file_sharing", target: on ? "on" : "off", ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: on ? "File sharing is on for this host." : "File sharing is off for this host. Shares already set up stay on it." });
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.post("/hosts/:id/shares/apply", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		return applyAndReport(s.auth, ctx, s.host, "apply", "The host has the latest share settings.");
	});

	app.post("/hosts/:id/shares/nfs-versions", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const picked = s.form.getAll("version").filter((v): v is NfsVersion => typeof v === "string" && isNfsVersion(v));
		const versions = NFS_VERSIONS.filter((v) => picked.includes(v));
		if (versions.length === 0) {
			flash(s.auth, { kind: "error", text: "Turn on at least one NFS version." });
			return redirect(tab(s.host));
		}
		if (versions.join(",") === s.host.nfsVersions.join(",")) return redirect(tab(s.host));
		await setNfsVersions(s.host.id, versions);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "shares.nfs_versions", target: versions.join(", "), ip: clientIp(ctx) });
		const nfsShares = (await listShares(s.host.id)).some((x) => x.nfs);
		if (!nfsShares) {
			flash(s.auth, { kind: "ok", text: `Saved. NFS ${versions.join(", ")} takes effect with the first NFS share.` });
			return redirect(tab(s.host));
		}
		return applyAndReport(s.auth, ctx, s.host, "nfs versions", `The NFS server now offers ${versions.join(", ")}.`);
	});

	app.get("/hosts/:id/shares/new", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const [places, ownerList] = await Promise.all([placesOf(hub, s.host), owners(s.host)]);
		return sharePage(s.auth, s.host, null, {
			name: "",
			path: `${places[0] ?? "/srv"}/`,
			owner: ownerList?.[0]?.name ?? "",
			smb: true,
			access: {},
			nfs: false,
			clients: "",
			readOnly: false,
			insecure: false,
			timeMachine: false,
			maxSizeGb: "",
			recycle: false,
			recycleDays: "30",
		});
	});

	app.post("/hosts/:id/shares", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const users = (await listShareUsers(s.host.id)).map((u) => u.name);
		const form = readShareForm(s.form, users);
		const checked = shareInput(form, users, await placesOf(hub, s.host), (await owners(s.host))?.map((o) => o.name) ?? null);
		if ("problem" in checked) return sharePage(s.auth, s.host, null, form, checked.problem);
		const id = await createShare(s.host.id, checked.input);
		if (id === null) return sharePage(s.auth, s.host, null, form, `A share named ${form.name} exists already.`);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.create", target: form.name, detail: form.path, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `create ${form.name}`, `Added ${form.name}.`);
	});

	app.get("/hosts/:id/shares/users/new", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		return render(s.auth, s.host, "Add share user", shareUserPage({ hostId: s.host.id, csrf: s.auth.session.csrf, user: null, name: "", shares: [] }));
	});

	const passwords = (form: FormData): string | { problem: string } => {
		const password = field(form, "password");
		const problem = sharePasswordProblem(password);
		if (problem) return { problem };
		if (field(form, "confirm") !== password) return { problem: "The passwords do not match." };
		return password;
	};

	app.post("/hosts/:id/shares/users", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const name = field(s.form, "name").trim().toLowerCase();
		const again = (error: string) =>
			render(s.auth, s.host, "Add share user", shareUserPage({ hostId: s.host.id, csrf: s.auth.session.csrf, user: null, name, shares: [], error }), 400);
		const nameProblem = shareUserProblem(name);
		if (nameProblem) return again(nameProblem);
		const status = await owners(s.host);
		if (status?.some((o) => o.name === name)) return again(`${name} is a regular user on this host. Pick another name, so its login stays apart.`);
		const password = passwords(s.form);
		if (typeof password !== "string") return again(password.problem);
		const id = await createShareUser(s.host.id, name, password);
		if (id === null) return again(`There is a share user ${name} already.`);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.user.create", target: name, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `add user ${name}`, `Added ${name}. Give it access to shares by editing them.`);
	});

	const loadUser = async (host: Host, ctx: AppContext) => {
		const found = await getShareUser(host.id, intParam(ctx.params.uid));
		if (!found) throw notFound("This share user does not exist.");
		return found;
	};
	const sharesOf = async (host: Host, name: string) => (await listShares(host.id)).filter((x) => x.smb?.some((a) => a.user === name));

	app.get("/hosts/:id/shares/users/:uid", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const u = await loadUser(s.host, ctx);
		const shares = (await sharesOf(s.host, u.name)).map((x) => x.name);
		return render(s.auth, s.host, u.name, shareUserPage({ hostId: s.host.id, csrf: s.auth.session.csrf, user: u, name: u.name, shares }));
	});

	app.post("/hosts/:id/shares/users/:uid", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const u = await loadUser(s.host, ctx);
		const password = passwords(s.form);
		if (typeof password !== "string") {
			const shares = (await sharesOf(s.host, u.name)).map((x) => x.name);
			return render(
				s.auth,
				s.host,
				u.name,
				shareUserPage({ hostId: s.host.id, csrf: s.auth.session.csrf, user: u, name: u.name, shares, error: password.problem }),
				400,
			);
		}
		await setShareUserPassword(s.host.id, u.id, password);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.user.password", target: u.name, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `password of ${u.name}`, `Changed the password of ${u.name}.`);
	});

	const lastUserOf = (shares: Share[], name: string) => shares.filter((x) => x.smb && x.smb.length === 1 && x.smb[0]!.user === name).map((x) => x.name);

	app.get("/hosts/:id/shares/users/:uid/delete", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const u = await loadUser(s.host, ctx);
		const shares = await sharesOf(s.host, u.name);
		const only = lastUserOf(shares, u.name);
		return render(
			s.auth,
			s.host,
			`Delete ${u.name}`,
			confirmPage({
				action: `/hosts/${s.host.id}/shares/users/${u.id}/delete`,
				back: `/hosts/${s.host.id}/shares/users/${u.id}`,
				csrf: s.auth.session.csrf,
				title: `Delete ${u.name}`,
				lines: [
					shares.length > 0 ? `${u.name} loses access to ${shares.map((x) => x.name).join(", ")}.` : `${u.name} has access to no share.`,
					"Files stay as they are. Computers that connect as this user stop working.",
				],
				button: "Delete user",
				error: only.length > 0 ? `${u.name} is the only SMB user of ${only.join(", ")}. Give another user access or turn SMB off there first.` : null,
			}),
		);
	});

	app.post("/hosts/:id/shares/users/:uid/delete", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const u = await loadUser(s.host, ctx);
		const only = lastUserOf(await listShares(s.host.id), u.name);
		if (only.length > 0) {
			flash(s.auth, { kind: "error", text: `${u.name} is the only SMB user of ${only.join(", ")}. Give another user access or turn SMB off there first.` });
			return redirect(`/hosts/${s.host.id}/shares/users/${u.id}/delete`);
		}
		await deleteShareUser(s.host.id, u.id);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.user.delete", target: u.name, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `delete user ${u.name}`, `Deleted ${u.name}.`);
	});

	const loadShare = async (host: Host, ctx: AppContext) => {
		const found = await getShare(host.id, intParam(ctx.params.sid));
		if (!found) throw notFound("This share does not exist.");
		return found;
	};

	app.get("/hosts/:id/shares/:sid", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		return sharePage(s.auth, s.host, share.id, formOf(share));
	});

	app.post("/hosts/:id/shares/:sid", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		const users = (await listShareUsers(s.host.id)).map((u) => u.name);
		const form = readShareForm(s.form, users);
		const checked = shareInput(form, users, await placesOf(hub, s.host), (await owners(s.host))?.map((o) => o.name) ?? null);
		if ("problem" in checked) return sharePage(s.auth, s.host, share.id, form, checked.problem);
		if (!(await updateShare(s.host.id, share.id, checked.input)))
			return sharePage(s.auth, s.host, share.id, form, `A share named ${form.name} exists already.`);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.update", target: form.name, detail: form.path, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `update ${form.name}`, `Saved ${form.name}.`);
	});

	/** How other computers mount a share. Holds no secrets, so anyone signed in may read it. */
	app.get("/hosts/:id/shares/:sid/connect", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const share = await loadShare(host, ctx);
		const asked = (new URL(ctx.req.url).searchParams.get("server") ?? "").trim();
		const server = /^[\w.-]{1,253}$/.test(asked) ? asked : serverName(host);
		const sections = connectGuide({ server, share, nfsVersions: host.nfsVersions, owner: share.owner });
		return render(auth, host, `Connect to ${share.name}`, shareConnectPage({ hostId: host.id, share, server, sections, admin: auth.user.role === "admin" }));
	});

	app.post("/hosts/:id/shares/:sid/owner", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		try {
			await ops.giveToOwner(s.host, share, user(s.auth, ctx));
			flash(s.auth, {
				kind: "ok",
				text: `Giving ${share.path} and everything in it to ${share.owner}. A big folder takes a while; it runs on in the background.`,
			});
		} catch (err) {
			flash(s.auth, { kind: "error", text: (err as Error).message });
		}
		return redirect(tab(s.host));
	});

	app.get("/hosts/:id/shares/:sid/delete", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		return render(
			s.auth,
			s.host,
			`Delete ${share.name}`,
			confirmPage({
				action: `/hosts/${s.host.id}/shares/${share.id}/delete`,
				back: `/hosts/${s.host.id}/shares/${share.id}`,
				csrf: s.auth.session.csrf,
				title: `Delete ${share.name}`,
				lines: [`The host stops offering ${share.path}. The folder and its files stay.`],
				button: "Delete share",
			}),
		);
	});

	app.post("/hosts/:id/shares/:sid/delete", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		await deleteShare(s.host.id, share.id);
		await audit({ userId: s.auth.user.id, hostId: s.host.id, action: "share.delete", target: share.name, detail: share.path, ip: clientIp(ctx) });
		return applyAndReport(s.auth, ctx, s.host, `delete ${share.name}`, `Deleted ${share.name}. ${share.path} and its files are still there.`);
	});

	/** Names of the other hosts, as NFS clients that will back up to a share. */
	const otherHosts = async (host: Host, share: Share) => {
		const own = nfsClient(serverName(host));
		const names = (await listHosts()).filter((h) => h.id !== host.id).map((h) => nfsClient(serverName(h)));
		return [...new Set(names)].filter((c): c is string => c !== null && c !== own && !(share.nfs?.clients ?? []).includes(c));
	};

	const destinationPage = (auth: Auth, host: Host, share: Share, form: DestinationForm, error?: string) =>
		render(
			auth,
			host,
			`Back up to ${share.name}`,
			destinationFromSharePage({
				hostId: host.id,
				shareId: share.id,
				csrf: auth.session.csrf,
				share: share.name,
				writers: share.smb ? share.smb.filter((a) => a.access === "write").map((a) => a.user) : null,
				nfs: share.nfs ? { ...share.nfs, version: newestNfsVersion(host.nfsVersions) } : null,
				form,
				error,
			}),
			error ? 400 : 200,
		);

	app.get("/hosts/:id/shares/:sid/destination", async (ctx) => {
		const s = await begin(ctx, false);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		return destinationPage(s.auth, s.host, share, {
			protocol: share.smb ? "smb" : "nfs",
			name: `${s.host.name} ${share.name}`,
			server: serverName(s.host),
			user: "",
			clients: (await otherHosts(s.host, share)).join("\n"),
		});
	});

	app.post("/hosts/:id/shares/:sid/destination", async (ctx) => {
		const s = await begin(ctx, true);
		if ("stop" in s) return s.stop;
		const share = await loadShare(s.host, ctx);
		const form: DestinationForm = {
			protocol: field(s.form, "protocol") === "nfs" ? "nfs" : "smb",
			name: field(s.form, "name").trim().slice(0, 100),
			server: field(s.form, "server").trim(),
			user: field(s.form, "user"),
			clients: field(s.form, "clients").slice(0, 4000),
		};
		const again = (error: string) => destinationPage(s.auth, s.host, share, form, error);
		if (form.name === "") return again("Name the destination.");
		if (!/^[\w.-]+$/.test(form.server)) return again("Use a host name or an address, such as nas.lan or 192.168.1.10.");

		let config: DestinationConfig;
		if (form.protocol === "smb") {
			if (!share.smb?.some((a) => a.user === form.user && a.access === "write")) return again("Pick a user that may write to the share.");
			const account = (await listShareUsers(s.host.id)).find((u) => u.name === form.user);
			const password = account ? (await getShareUser(s.host.id, account.id))?.password : undefined;
			if (!password) return again("That share user is gone.");
			config = { kind: "smb", share: `//${form.server}/${share.name}`, username: form.user, password, version: "3.0" };
		} else {
			if (!share.nfs) return again("This share is not on NFS.");
			if (share.nfs.readOnly) return again(`${share.name} is read only over NFS. Turn read only off first.`);
			const version = newestNfsVersion(s.host.nfsVersions);
			if (!version) return again("This host offers no NFS version.");
			const added: string[] = [];
			for (const line of form.clients.split(/[\n,]+/)) {
				if (line.trim() === "") continue;
				const client = nfsClient(line);
				if (!client) return again(`${line.trim()} is not an address, network or host name.`);
				if (!share.nfs.clients.includes(client) && !added.includes(client)) added.push(client);
			}
			if (share.nfs.clients.length + added.length > 64) return again("A share takes at most 64 NFS clients.");
			if (added.length > 0) {
				await updateShare(s.host.id, share.id, { ...share, nfs: { ...share.nfs, clients: [...share.nfs.clients, ...added] } });
				await audit({
					userId: s.auth.user.id,
					hostId: s.host.id,
					action: "share.update",
					target: share.name,
					detail: `NFS clients for backups: ${added.join(", ")}`,
					ip: clientIp(ctx),
				});
				try {
					await ops.apply(s.host, user(s.auth, ctx), `backup clients for ${share.name}`);
				} catch (err) {
					return again(`Added the clients to ${share.name}, but the host did not take it: ${(err as Error).message}`);
				}
			}
			config = { kind: "nfs", export: `${form.server}:${share.path}`, options: `rw,nfsvers=${version}` };
		}
		const key = generateKey();
		let id: number;
		try {
			id = await createDestination(form.name, config, key);
		} catch {
			return again("A destination with this name exists already.");
		}
		await audit({
			userId: s.auth.user.id,
			hostId: s.host.id,
			action: "backup.destination.create",
			target: form.name,
			detail: `from share ${share.name} over ${form.protocol.toUpperCase()}`,
			ip: clientIp(ctx),
		});
		flash(s.auth, { kind: "ok", text: "Added the destination. Save the recovery key now.", recoveryKey: key } as KeyFlash);
		return redirect(`/backups/destinations/${id}`);
	});
}
