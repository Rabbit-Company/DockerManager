import type { Web } from "@rabbit-company/web";
import { checkCsrf, clientIp, formData, NO_STORE, page, redirect, type Auth } from "../../auth.ts";
import { getHost, type Host } from "../../db/hosts.ts";
import { AgentOffline, type Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import { offlineNote, type HostView } from "../../ssr/pages/hosts.ts";
import { rebootPage, systemTab, systemUpgradePage } from "../../ssr/pages/system.ts";
import type { SystemUpdates } from "../../system.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

/** The System tab of a host. */
export function systemBody(hub: Hub, system: SystemUpdates, view: HostView, csrf: string): SafeHtml {
	const report = hub.system(view.host.id);
	if (!view.online && report === null) return offlineNote(view);
	return systemTab({ hostId: view.host.id, report, running: system.running(view.host.id), last: system.last(view.host.id), csrf });
}

function failure(err: unknown): string {
	if (err instanceof AgentOffline || err instanceof ApiError) return err.message;
	return `The agent reported: ${(err as Error).message}`;
}

export function systemRoutes(app: Web<AppState>, hub: Hub, system: SystemUpdates): void {
	const load = async (ctx: AppContext): Promise<Host> => {
		const host = await getHost(intParam(ctx.params.id));
		if (!host) throw notFound("This host does not exist.");
		return host;
	};
	const back = (host: Host) => `/hosts/${host.id}?tab=system`;
	const crumbs = (host: Host, label: string): Crumb[] => [{ label: "Datacenter", href: "/" }, { label: host.name, href: back(host) }, { label }];
	const render = async (auth: Auth, host: Host, title: string, content: SafeHtml, watch: string[] = []) =>
		page(shell({ title, crumbs: crumbs(host, title), hostId: host.id, watch, auth, tree: await treeHosts(hub), flash: popFlash(auth) }, content));
	const user = (auth: Auth, ctx: AppContext) => ({ id: auth.user.id, ip: clientIp(ctx) });

	app.post("/hosts/:id/system/check", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await load(ctx);
		try {
			const report = await system.check(host.id, user(auth, ctx));
			if (report.error) flash(auth, { kind: "error", text: report.error });
			else {
				const n = report.packages.length;
				flash(auth, { kind: "ok", text: n === 0 ? "The system is up to date." : `${n} ${n === 1 ? "package" : "packages"} can be upgraded.` });
			}
		} catch (err) {
			flash(auth, { kind: "error", text: `Could not check for updates. ${failure(err)}` });
		}
		return redirect(back(host));
	});

	app.post("/hosts/:id/system/upgrade", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await load(ctx);
		try {
			await system.upgrade(host.id, user(auth, ctx));
		} catch (err) {
			flash(auth, { kind: "error", text: (err as Error).message });
			return redirect(back(host));
		}
		return redirect(`/hosts/${host.id}/system/upgrade`);
	});

	app.get("/hosts/:id/system/upgrade", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		return render(
			auth,
			host,
			"System upgrade",
			systemUpgradePage({ hostId: host.id, running: system.running(host.id), live: system.live(host.id), last: system.last(host.id) }),
			[`system:${host.id}`],
		);
	});

	app.get("/hosts/:id/system/upgrade/output.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const host = await load(ctx);
		const live = system.live(host.id);
		const output = live?.output ?? system.last(host.id)?.output ?? "";
		return Response.json({ output, total: live?.total ?? output.length, running: live !== null }, { headers: { "Cache-Control": NO_STORE } });
	});

	app.get("/hosts/:id/system/reboot", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const running = hub.snapshot(host.id)?.containers.filter((c) => c.state === "running").length ?? 0;
		return render(auth, host, `Reboot ${host.name}`, rebootPage({ hostId: host.id, hostName: host.name, csrf: auth.session.csrf, running }));
	});

	app.post("/hosts/:id/system/reboot", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await load(ctx);
		try {
			await system.reboot(host.id, user(auth, ctx));
			flash(auth, { kind: "ok", text: `${host.name} is rebooting. The agent reconnects when the host is back up.` });
		} catch (err) {
			flash(auth, { kind: "error", text: `Could not reboot ${host.name}. ${failure(err)}` });
		}
		return redirect(back(host));
	});
}
