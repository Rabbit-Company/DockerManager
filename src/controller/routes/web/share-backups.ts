import type { Web } from "@rabbit-company/web";
import { checkCsrf, clientIp, field, formData, NO_STORE, page, redirect, type Auth } from "../../auth.ts";
import { audit } from "../../db/audit.ts";
import { getDestination, listDestinations } from "../../db/backups.ts";
import { getHost, type Host } from "../../db/hosts.ts";
import { getShareBackup, getSharePlan, getShareTask, listShareBackups, listShareTasks, saveSharePlan, type SharePlan } from "../../db/share-backups.ts";
import { getShare, type Share } from "../../db/shares.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { checkSchedule, nextRun } from "../../lib/schedule.ts";
import { restoreFolderName, restoreNameProblem, type ShareBackups } from "../../share-backups.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import { shareBackupPage, shareBackupsPage, shareTaskPage, snapshotBrowsePage, snapshotRestorePage } from "../../ssr/pages/share-backups.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

/** A path inside a snapshot, as a browser sends it: names joined with /, nothing that climbs out. */
export function snapshotPath(value: string): string | null {
	const path = value.trim().replace(/^\/+|\/+$/g, "");
	if (path === "") return "";
	if (path.length > 4096 || path.includes("\0")) return null;
	return path.split("/").every((part) => part !== "" && part !== "." && part !== "..") ? path : null;
}

export function shareBackupRoutes(app: Web<AppState>, hub: Hub, backups: ShareBackups): void {
	const base = (host: Host, share: Share) => `/hosts/${host.id}/shares/${share.id}/backups`;
	const crumbs = (host: Host, share: Share): Crumb[] => [
		{ label: "Datacenter", href: "/" },
		{ label: host.name, href: `/hosts/${host.id}?tab=shares` },
		{ label: `${share.name} backups`, href: base(host, share) },
	];
	const render = async (auth: Auth, host: Host, share: Share, title: string, content: SafeHtml, watch: string[] = []) =>
		page(shell({ title, crumbs: crumbs(host, share), hostId: host.id, watch, auth, tree: await treeHosts(hub), flash: popFlash(auth) }, content));
	const user = (auth: Auth, ctx: AppContext) => ({ id: auth.user.id, ip: clientIp(ctx) });
	const isAdmin = (auth: Auth) => auth.user.role === "admin";
	const admin = (auth: Auth) => {
		if (!isAdmin(auth)) throw new ApiError(403, "forbidden", "Only admins can back up, browse and restore shares.");
	};

	async function load(ctx: AppContext): Promise<{ host: Host; share: Share }> {
		const host = await getHost(intParam(ctx.params.id));
		const share = host ? await getShare(host.id, intParam(ctx.params.sid)) : null;
		if (!host || !share) throw notFound("This share does not exist.");
		return { host, share };
	}

	async function loadBackup(ctx: AppContext) {
		const { host, share } = await load(ctx);
		const backup = await getShareBackup(intParam(ctx.params.bid));
		if (!backup || backup.shareId !== share.id) throw notFound("This backup does not exist.");
		return { host, share, backup };
	}

	const failed = (auth: Auth, err: unknown, back: string) => {
		if (!(err instanceof Error)) throw err;
		flash(auth, { kind: "error", text: err.message });
		return redirect(back);
	};

	app.get("/hosts/:id/shares/:sid/backups", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const { host, share } = await load(ctx);
		return render(
			auth,
			host,
			share,
			`Backups of ${share.name}`,
			shareBackupsPage({
				hostId: host.id,
				share,
				plan: await getSharePlan(share.id),
				destinations: await listDestinations(),
				backups: await listShareBackups(share.id),
				tasks: await listShareTasks(share.id),
				csrf: auth.session.csrf,
				busy: backups.running(share.id) !== null,
				admin: isAdmin(auth),
			}),
		);
	});

	app.post("/hosts/:id/shares/:sid/backups", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const { host, share } = await load(ctx);
		const back = base(host, share);
		const destinationId = Number(field(form, "destination"));
		if (!(await getDestination(destinationId))) throw notFound("This destination does not exist.");
		const preset = field(form, "preset");
		const schedule = checkSchedule(preset === "custom" ? field(form, "cron") : preset);
		if (!schedule.ok) {
			flash(auth, { kind: "error", text: `The schedule cannot be used. ${schedule.error}` });
			return redirect(back);
		}
		const count = (name: string, max: number) => Math.max(0, Math.min(max, Math.floor(Number(field(form, name)) || 0)));
		const enabled = field(form, "enabled") === "1";
		const plan: SharePlan = {
			shareId: share.id,
			destinationId,
			schedule: schedule.value,
			keepDaily: count("keep_daily", 365),
			keepWeekly: count("keep_weekly", 520),
			keepMonthly: count("keep_monthly", 240),
			includeRecycle: field(form, "include_recycle") === "1",
			enabled,
			nextRunAt: enabled ? (nextRun(schedule.value)?.toISOString() ?? null) : null,
		};
		if (plan.keepDaily + plan.keepWeekly + plan.keepMonthly === 0) plan.keepDaily = 1;
		await saveSharePlan(plan);
		await audit({ userId: auth.user.id, hostId: host.id, action: "share.backup.plan", target: share.name, ip: clientIp(ctx) });
		if (field(form, "intent") === "run") {
			try {
				const id = await backups.start(host, share, { destinationId, trigger: "manual", plan }, user(auth, ctx));
				return redirect(`${back}/${id}`);
			} catch (err) {
				return failed(auth, err, back);
			}
		}
		flash(auth, { kind: "ok", text: enabled ? "Saved the backup plan." : "Saved. Scheduled backups are paused." });
		return redirect(back);
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const { host, share, backup } = await loadBackup(ctx);
		const destination = (await listDestinations()).find((d) => d.id === backup.destinationId) ?? null;
		return render(
			auth,
			host,
			share,
			`Backup of ${share.name}`,
			shareBackupPage({
				hostId: host.id,
				share,
				backup,
				destination,
				live: backups.jobs.live(`sharebackup:${backup.id}`),
				csrf: auth.session.csrf,
				admin: isAdmin(auth),
				busy: backups.running(share.id) !== null,
			}),
			[`sharebackup:${backup.id}`],
		);
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid/output.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const { backup } = await loadBackup(ctx);
		const live = backups.jobs.live(`sharebackup:${backup.id}`);
		return Response.json(
			{ output: live?.output ?? backup.output, total: live?.total ?? backup.output.length, running: live !== null },
			{ headers: { "Cache-Control": NO_STORE } },
		);
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid/browse", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const { host, share, backup } = await loadBackup(ctx);
		const path = snapshotPath(new URL(ctx.req.url).searchParams.get("path") ?? "");
		if (path === null) throw new ApiError(400, "bad_path", "That is not a path inside the share.");
		let listing: Awaited<ReturnType<ShareBackups["browse"]>> | null = null;
		let error: string | null = null;
		try {
			listing = await backups.browse(host, backup, path);
		} catch (err) {
			error = (err as Error).message;
		}
		return render(
			auth,
			host,
			share,
			`Browse the backup of ${share.name}`,
			snapshotBrowsePage({ hostId: host.id, share, backup, path, entries: listing?.entries ?? null, truncated: listing?.truncated ?? false, error }),
		);
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid/restore", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const { host, share, backup } = await loadBackup(ctx);
		const path = snapshotPath(new URL(ctx.req.url).searchParams.get("path") ?? "");
		if (path === null) throw new ApiError(400, "bad_path", "That is not a path inside the share.");
		return render(
			auth,
			host,
			share,
			`Restore from ${share.name}`,
			snapshotRestorePage({ hostId: host.id, share, backup, path, folderName: restoreFolderName(backup), csrf: auth.session.csrf }),
		);
	});

	app.post("/hosts/:id/shares/:sid/backups/:bid/restore", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const { host, share, backup } = await loadBackup(ctx);
		const path = snapshotPath(field(form, "path"));
		if (path === null) throw new ApiError(400, "bad_path", "That is not a path inside the share.");
		const where = field(form, "where") === "host" ? "host" : "share";
		const name = field(form, "name").trim();
		const folder = field(form, "target")
			.trim()
			.replace(/(.)\/+$/, "$1");
		const again = (error: string) =>
			render(
				auth,
				host,
				share,
				`Restore from ${share.name}`,
				snapshotRestorePage({
					hostId: host.id,
					share,
					backup,
					path,
					folderName: restoreFolderName(backup),
					csrf: auth.session.csrf,
					error,
					values: { where, name, target: folder },
				}),
			);
		let target: string;
		if (where === "share") {
			const problem = restoreNameProblem(name);
			if (problem) return again(problem);
			target = name;
		} else {
			if (!folder.startsWith("/") || folder === "/" || folder.includes("\0") || folder.split("/").some((p) => p === "." || p === ".."))
				return again("Give an absolute folder on the host, such as /srv/restore.");
			target = folder;
		}
		try {
			const id = await backups.restore(host, share, backup, { path, target }, user(auth, ctx));
			return redirect(`${base(host, share)}/${backup.id}/tasks/${id}`);
		} catch (err) {
			return again((err as Error).message);
		}
	});

	app.post("/hosts/:id/shares/:sid/backups/:bid/verify", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const { host, share, backup } = await loadBackup(ctx);
		try {
			const id = await backups.verify(host, share, backup, field(form, "full") === "1", user(auth, ctx));
			return redirect(`${base(host, share)}/${backup.id}/tasks/${id}`);
		} catch (err) {
			return failed(auth, err, `${base(host, share)}/${backup.id}`);
		}
	});

	app.post("/hosts/:id/shares/:sid/backups/:bid/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		admin(auth);
		const { host, share, backup } = await loadBackup(ctx);
		try {
			const id = await backups.remove(host, share, backup, user(auth, ctx));
			return redirect(`${base(host, share)}/${backup.id}/tasks/${id}`);
		} catch (err) {
			return failed(auth, err, `${base(host, share)}/${backup.id}`);
		}
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid/tasks/:tid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const { host, share, backup } = await loadBackup(ctx);
		const task = await getShareTask(intParam(ctx.params.tid));
		if (!task || task.shareId !== share.id || task.backupId !== backup.id) throw notFound("This task does not exist.");
		return render(
			auth,
			host,
			share,
			`${task.kind === "restore" ? "Restore" : task.kind === "verify" ? "Check" : "Deletion"} of ${share.name}`,
			shareTaskPage({ hostId: host.id, share, backup, task, live: backups.jobs.live(`sharetask:${task.id}`) }),
			[`sharetask:${task.id}`],
		);
	});

	app.get("/hosts/:id/shares/:sid/backups/:bid/tasks/:tid/output.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const { share, backup } = await loadBackup(ctx);
		const task = await getShareTask(intParam(ctx.params.tid));
		if (!task || task.shareId !== share.id || task.backupId !== backup.id) throw notFound("This task does not exist.");
		const live = backups.jobs.live(`sharetask:${task.id}`);
		return Response.json(
			{ output: live?.output ?? task.output, total: live?.total ?? task.output.length, running: live !== null },
			{ headers: { "Cache-Control": NO_STORE } },
		);
	});
}
