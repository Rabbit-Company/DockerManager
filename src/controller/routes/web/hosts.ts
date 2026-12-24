import type { Web } from "@rabbit-company/web";
import type { ShareOperations } from "../../shares.ts";
import { sharesBody } from "./shares.ts";
import { powerPanelFor } from "./ups.ts";
import { listUpsDevices } from "../../db/ups.ts";
import { upsStrip } from "../../ssr/pages/ups.ts";
import type { UpsWatcher } from "../../ups.ts";
import { CONTAINER_ACTIONS, type ContainerAction, type ContainerDetail } from "../../../shared/protocol.ts";
import { checkHostName, isContainerRef, isImageId } from "../../../shared/validate.ts";
import { checkCsrf, clientIp, field, formData, NO_STORE, page, redirect, safeNext, type Auth } from "../../auth.ts";
import { config } from "../../config.ts";
import { audit, listAudit } from "../../db/audit.ts";
import { chartView, HOST_TARGET, isRange, MIN_WINDOW, readSeries, readWindow } from "../../db/metrics.ts";
import { getVersion, listAllStacks, listStacks, type Stack } from "../../db/stacks.ts";
import { countUpdates } from "../../ssr/pages/updates.ts";
import type { Updates } from "../../updates.ts";
import type { FirewallManager } from "../../firewall.ts";
import type { SystemUpdates } from "../../system.ts";
import { systemBody } from "./system.ts";
import { firewallBody } from "./firewall.ts";
import { stacksTab } from "../../ssr/pages/stacks.ts";
import { filesystemSetting, forgetHostFilesystems, keepsHistory, saveFilesystemSettings } from "../../db/filesystems.ts";
import { createHost, deleteHost, getHost, listHosts, renameHost, renewJoinToken, type Host } from "../../db/hosts.ts";
import { AgentOffline, type Hub } from "../../hub.ts";
import { badRequest, notFound } from "../../lib/errors.ts";
import { html, type SafeHtml } from "../../ssr/html.ts";
import { activities } from "../../activity.ts";
import { activityPage, activityPanel } from "../../ssr/pages/activity.ts";
import { shell, type Crumb, type Flash, type Section } from "../../ssr/layout.ts";
import {
	actionButtons,
	auditPage,
	containerPage,
	hostPage,
	isHostTab,
	joinPage,
	newHostPage,
	overviewPage,
	consolePage,
	removeContainerPage,
	removeHostPage,
} from "../../ssr/pages/hosts.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, hostView, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";
import { agentUpdateCommand } from "../api/agent.ts";
import { getSchedule } from "../../db/schedules.ts";
import { onlyScheduled } from "./stacks.ts";
import { updateAgent } from "../../agent-update.ts";
import { ApiError } from "../../lib/errors.ts";
import { randomToken } from "../../lib/crypto.ts";
import { STYLE_NONCE_HEADER } from "../../security.ts";
import { seesAllHosts, seesHost, visible } from "../../permissions.ts";

interface JoinFlash extends Flash {
	joinToken?: string;
}

export function joinCommand(token: string, domain = config.server.domain): string {
	return `curl -fsSL ${domain}/install.sh | sudo sh -s -- --token ${token}`;
}

async function render(
	hub: Hub,
	auth: Auth,
	options: {
		title: string;
		section?: Section;
		crumbs?: Crumb[];
		watch?: string[];
		hostId?: number;
		containerId?: string;
		actions?: SafeHtml;
		flash?: Flash | null;
		console?: boolean;
	},
	content: SafeHtml,
	status = 200,
): Promise<Response> {
	const tree = await treeHosts(hub);
	const nonce = options.console ? randomToken(18) : undefined;
	const response = page(shell({ ...options, auth, tree, nonce, flash: options.flash === undefined ? popFlash(auth) : options.flash }, content), status);
	if (nonce) response.headers.set(STYLE_NONCE_HEADER, nonce);
	return response;
}

async function loadHost(ctx: AppContext): Promise<Host> {
	const host = await getHost(intParam(ctx.params.id));
	if (!host) throw notFound("This host does not exist.");
	return host;
}

function containerRef(ctx: AppContext): string {
	const ref = ctx.params.cid ?? "";
	if (!isContainerRef(ref)) throw notFound("This container does not exist.");
	return ref;
}

function failure(err: unknown): string {
	if (err instanceof AgentOffline) return err.message;
	return `The agent reported: ${(err as Error).message}`;
}

export function hostRoutes(
	app: Web<AppState>,
	hub: Hub,
	updates: Updates,
	firewall: FirewallManager,
	system: SystemUpdates,
	shares: ShareOperations,
	upsWatcher?: UpsWatcher,
): void {
	async function scheduledStacks(stacks: Stack[]): Promise<Map<number, boolean>> {
		const out = new Map<number, boolean>();
		for (const stack of stacks) {
			const schedule = await getSchedule(stack.id);
			if (!schedule) continue;
			out.set(stack.id, onlyScheduled(schedule, (await getVersion(stack.id, stack.currentVersion))?.compose ?? ""));
		}
		return out;
	}

	async function updateCounts(stacks: Stack[]): Promise<Map<number, number | null>> {
		const out = new Map<number, number | null>();
		for (const stack of stacks) {
			const list = await updates.forStack(stack);
			out.set(stack.id, list.some((u) => u.checkedAt !== null) ? countUpdates(list) : null);
		}
		return out;
	}

	app.get("/", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const allHosts = seesAllHosts();
		const hosts = visible(await listHosts(), (h) => h.id);
		const views = hosts.map((h) => hostView(hub, h));
		const stacks = visible(await listAllStacks(), (s) => s.hostId);
		const available = [...(await updateCounts(stacks)).values()].reduce<number>((a, b) => a + (b ?? 0), 0);
		const actions = auth.user.role === "admin" ? html`<a class="button primary" href="/hosts/new">Add host</a>` : undefined;
		const ups = allHosts ? (await listUpsDevices()).map((d) => ({ id: d.id, name: d.name, status: upsWatcher?.get(d.id) ?? null })) : [];
		const watch = allHosts ? ["hosts", "metrics"] : ["hosts", ...hosts.map((h) => `metrics:${h.id}`)];
		return render(hub, auth, { title: "Datacenter", watch, actions }, html`${upsStrip(ups)}${overviewPage(views, available)}`);
	});

	app.get("/hosts/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return render(hub, auth, { title: "Add host", crumbs: [{ label: "Datacenter", href: "/" }] }, newHostPage(auth.session.csrf));
	});

	app.post("/hosts", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const name = checkHostName(field(form, "name"));
		if (!name.ok) {
			return render(
				hub,
				auth,
				{ title: "Add host", crumbs: [{ label: "Datacenter", href: "/" }] },
				newHostPage(auth.session.csrf, field(form, "name"), name.error),
				400,
			);
		}
		const { host, token } = await createHost(name.value);
		await audit({ userId: auth.user.id, hostId: host.id, action: "host.create", target: host.name, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: `Created ${host.name}. Run the command below on the server.`, joinToken: token } as JoinFlash);
		return redirect(`/hosts/${host.id}/join`);
	});

	app.get("/hosts/:id/join", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		const note = popFlash<JoinFlash>(auth);
		const command = note?.joinToken ? joinCommand(note.joinToken) : null;
		return render(
			hub,
			auth,
			{
				title: `Join ${host.name}`,
				crumbs: [{ label: "Datacenter", href: "/" }, { label: host.name, href: `/hosts/${host.id}` }, { label: "Join" }],
				watch: [`host:${host.id}`],
				hostId: host.id,
				flash: note ? { kind: note.kind, text: note.text } : null,
			},
			joinPage({ host, command, minutes: config.agents.joinTokenMinutes, csrf: auth.session.csrf, domain: config.server.domain }),
		);
	});

	app.post("/hosts/:id/join", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await loadHost(ctx);
		const token = await renewJoinToken(host.id);
		if (!token) throw notFound("This host does not exist.");
		await audit({ userId: auth.user.id, hostId: host.id, action: "host.join_token", target: host.name, ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: "New join command created.", joinToken: token } as JoinFlash);
		return redirect(`/hosts/${host.id}/join`);
	});

	app.get("/hosts/:id", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		const params = new URL(ctx.req.url).searchParams;
		const requested = params.get("tab");
		const tab = isHostTab(requested) ? requested : "containers";
		const charts = chartView(params, undefined, auth.user.prefs.chartRange);
		const stacks = await listStacks(host.id);
		return render(
			hub,
			auth,
			{
				title: host.name,
				crumbs: [{ label: "Datacenter", href: "/" }, { label: host.name }],
				watch: [`host:${host.id}`, `metrics:${host.id}`, ...(tab === "system" ? [`system:${host.id}`] : [])],
				hostId: host.id,
			},
			hostPage(hostView(hub, host), tab, auth.session.csrf, {
				range: charts.range,
				window: charts.window,
				stacks: new Map(stacks.map((s) => [s.name, s.id])),
				updateCommand: agentUpdateCommand(),
				settings: tab === "settings" ? await powerPanelFor(hub, host, auth) : undefined,
				body:
					tab === "stacks"
						? stacksTab(hostView(hub, host), stacks, auth.session.csrf, await updateCounts(stacks), await scheduledStacks(stacks))
						: tab === "firewall"
							? await firewallBody(hub, firewall, host.id, auth.session.csrf)
							: tab === "shares"
								? await sharesBody(hub, shares, host, auth)
								: tab === "system"
									? systemBody(hub, system, hostView(hub, host), auth.session.csrf)
									: undefined,
			}),
		);
	});

	app.post("/hosts/:id/filesystems", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await loadHost(ctx);
		const values = (name: string) => form.getAll(name).filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 250);
		const mounts = [...new Set(values("mount"))].slice(0, 200);
		const history = new Set(values("history"));
		const alerts = new Set(values("alerts"));
		const settings = mounts.map((mount) => ({ mount, history: history.has(mount), alerts: alerts.has(mount) }));
		const changed = settings.filter((s) => {
			const before = filesystemSetting(host.id, s.mount);
			return before.history !== s.history || before.alerts !== s.alerts;
		});
		if (changed.length > 0) {
			await saveFilesystemSettings(host.id, changed);
			const describe = (s: (typeof changed)[number]) => `${s.mount} history ${s.history ? "on" : "off"}, alerts ${s.alerts ? "on" : "off"}`;
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: "host.filesystems",
				target: changed.map(describe).join("; ").slice(0, 500),
				ip: clientIp(ctx),
			});
		}
		flash(auth, { kind: "ok", text: changed.length > 0 ? "Filesystems saved." : "Nothing changed." });
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.post("/hosts/:id/rename", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await loadHost(ctx);
		const name = checkHostName(field(form, "name"));
		if (!name.ok) {
			flash(auth, { kind: "error", text: name.error });
			return redirect(`/hosts/${host.id}?tab=settings`);
		}
		if (name.value !== host.name) {
			await renameHost(host.id, name.value);
			await audit({ userId: auth.user.id, hostId: host.id, action: "host.rename", target: `${host.name} -> ${name.value}`, ip: clientIp(ctx) });
		}
		flash(auth, { kind: "ok", text: "Saved." });
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.post("/hosts/:id/images/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await loadHost(ctx);
		const id = field(form, "image");
		if (!isImageId(id)) throw badRequest("Choose an image by its full ID.");
		const image = hub.snapshot(host.id)?.images.find((item) => item.id === id);
		const name = image?.tags[0] ?? id.slice(0, 19);
		try {
			await hub.request(host.id, "image.remove", { id }, 60_000);
			await audit({ userId: auth.user.id, hostId: host.id, action: "image.remove", target: id, ip: clientIp(ctx) });
			await hub.request(host.id, "snapshot.refresh", {}, 30_000).catch(() => {});
			flash(auth, { kind: "ok", text: `Removed image ${name}.` });
		} catch (err) {
			await audit({ userId: auth.user.id, hostId: host.id, action: "image.remove", target: id, ok: false, detail: (err as Error).message, ip: clientIp(ctx) });
			flash(auth, { kind: "error", text: `Could not remove image ${name}. ${failure(err)}` });
		}
		return redirect(`/hosts/${host.id}?tab=images`);
	});

	app.post("/hosts/:id/agent/update", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await loadHost(ctx);
		try {
			const version = await updateAgent(hub, host.id, { id: auth.user.id, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: `The agent is updating to ${version}. It reconnects in a few seconds and this page follows.` });
		} catch (err) {
			flash(auth, { kind: "error", text: err instanceof ApiError ? err.message : `Could not update the agent. ${failure(err)}` });
		}
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.get("/hosts/:id/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		return render(
			hub,
			auth,
			{
				title: `Remove ${host.name}`,
				crumbs: [{ label: "Datacenter", href: "/" }, { label: host.name, href: `/hosts/${host.id}` }, { label: "Remove" }],
				hostId: host.id,
			},
			removeHostPage(host, auth.session.csrf),
		);
	});

	app.post("/hosts/:id/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		checkCsrf(auth, await formData(ctx));
		const host = await loadHost(ctx);
		await audit({ userId: auth.user.id, hostId: host.id, action: "host.remove", target: host.name, ip: clientIp(ctx) });
		await deleteHost(host.id);
		forgetHostFilesystems(host.id);
		hub.disconnect(host.id);
		flash(auth, { kind: "ok", text: `Removed ${host.name}.` });
		return redirect("/");
	});

	app.get("/hosts/:id/containers/:cid", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		const ref = containerRef(ctx);
		const summary = hub.snapshot(host.id)?.containers.find((c) => c.id === ref || c.name === ref);
		if (!summary)
			throw notFound(hub.isOnline(host.id) ? "This container no longer exists on the host." : "The agent is offline, so this container cannot be shown.");
		let detail: ContainerDetail | null = null;
		let detailError: string | null = null;
		if (hub.isOnline(host.id)) {
			try {
				detail = await hub.request(host.id, "container.inspect", { id: summary.id }, 10_000);
			} catch (err) {
				detailError = (err as Error).message;
			}
		}
		const path = `/hosts/${host.id}/containers/${summary.id}`;
		const state = detail?.state ?? summary.state;
		const actions = html`${state === "running" && hub.isOnline(host.id) ? html`<a class="button" href="${path}/console">Console</a>` : ""}
			${actionButtons(host.id, { id: summary.id, state }, auth.session.csrf, path)} <a class="button danger" href="${path}/remove">Remove</a>`;
		return render(
			hub,
			auth,
			{
				title: summary.name,
				crumbs: [{ label: "Datacenter", href: "/" }, { label: host.name, href: `/hosts/${host.id}` }, { label: summary.name }],
				watch: [`host:${host.id}`, `metrics:${host.id}`],
				hostId: host.id,
				containerId: summary.id,
				actions,
			},
			containerPage({
				hostId: host.id,
				online: hub.isOnline(host.id),
				summary,
				detail,
				detailError,
				csrf: auth.session.csrf,
				latest: hub.latest(host.id),
				disk: hub.disk(host.id),
				cpus: hub.latest(host.id)?.host?.cpus ?? (hub.facts(host.id) ?? host.facts)?.cpus ?? null,
				networkUnit: auth.user.prefs.networkUnit,
				...chartView(new URL(ctx.req.url).searchParams, undefined, auth.user.prefs.chartRange),
			}),
		);
	});

	app.get("/hosts/:id/containers/:cid/console", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		const ref = containerRef(ctx);
		const summary = hub.snapshot(host.id)?.containers.find((c) => c.id === ref || c.name === ref);
		if (!summary)
			throw notFound(hub.isOnline(host.id) ? "This container no longer exists on the host." : "The agent is offline, so this container cannot be shown.");
		const path = `/hosts/${host.id}/containers/${summary.id}`;
		return render(
			hub,
			auth,
			{
				title: `Console of ${summary.name}`,
				crumbs: [
					{ label: "Datacenter", href: "/" },
					{ label: host.name, href: `/hosts/${host.id}` },
					{ label: summary.name, href: path },
					{ label: "Console" },
				],
				hostId: host.id,
				containerId: summary.id,
				console: summary.state === "running",
			},
			consolePage({ hostId: host.id, container: summary, back: path }),
		);
	});

	app.post("/hosts/:id/containers/:cid/action", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await loadHost(ctx);
		const ref = containerRef(ctx);
		const action = field(form, "action") as ContainerAction;
		const next = safeNext(field(form, "next"), `/hosts/${host.id}/containers/${ref}`);
		if (!CONTAINER_ACTIONS.includes(action) || action === "remove") throw notFound("Unknown action.");
		const name = hub.snapshot(host.id)?.containers.find((c) => c.id === ref)?.name ?? ref.slice(0, 12);
		try {
			await hub.request(host.id, "container.action", { id: ref, action }, 60_000);
			await audit({ userId: auth.user.id, hostId: host.id, action: `container.${action}`, target: name, ip: clientIp(ctx) });
			const done = { start: "Started", stop: "Stopped", restart: "Restarted" }[action as "start" | "stop" | "restart"];
			flash(auth, { kind: "ok", text: `${done} ${name}.` });
		} catch (err) {
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: `container.${action}`,
				target: name,
				ok: false,
				detail: (err as Error).message,
				ip: clientIp(ctx),
			});
			flash(auth, { kind: "error", text: `Could not ${action} ${name}. ${failure(err)}` });
		}
		return redirect(next);
	});

	app.get("/hosts/:id/containers/:cid/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await loadHost(ctx);
		const ref = containerRef(ctx);
		const summary = hub.snapshot(host.id)?.containers.find((c) => c.id === ref);
		if (!summary) throw notFound("This container no longer exists on the host.");
		return render(
			hub,
			auth,
			{
				title: `Remove ${summary.name}`,
				crumbs: [
					{ label: "Datacenter", href: "/" },
					{ label: host.name, href: `/hosts/${host.id}` },
					{ label: summary.name, href: `/hosts/${host.id}/containers/${summary.id}` },
					{ label: "Remove" },
				],
				hostId: host.id,
				containerId: summary.id,
			},
			removeContainerPage(host.id, summary, auth.session.csrf),
		);
	});

	app.post("/hosts/:id/containers/:cid/remove", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await loadHost(ctx);
		const ref = containerRef(ctx);
		const name = hub.snapshot(host.id)?.containers.find((c) => c.id === ref)?.name ?? ref.slice(0, 12);
		try {
			await hub.request(host.id, "container.action", { id: ref, action: "remove", removeVolumes: field(form, "volumes") === "1" }, 60_000);
			await audit({ userId: auth.user.id, hostId: host.id, action: "container.remove", target: name, ip: clientIp(ctx) });
			flash(auth, { kind: "ok", text: `Removed ${name}.` });
			return redirect(`/hosts/${host.id}`);
		} catch (err) {
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: "container.remove",
				target: name,
				ok: false,
				detail: (err as Error).message,
				ip: clientIp(ctx),
			});
			flash(auth, { kind: "error", text: `Could not remove ${name}. ${failure(err)}` });
			return redirect(`/hosts/${host.id}/containers/${ref}`);
		}
	});

	app.get("/hosts/:id/metrics.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response)
			return Response.json({ error: "unauthorized", message: "Sign in first." }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const host = await loadHost(ctx);
		const params = new URL(ctx.req.url).searchParams;
		const range = params.get("range");
		const stacks = await listStacks(host.id);
		const target = params.get("target") ?? HOST_TARGET;
		if (target.length > 255) throw badRequest("Unknown target.");
		let series;
		if (params.has("from") || params.has("to")) {
			const from = Number(params.get("from"));
			const to = Number(params.get("to"));
			const now = Math.floor(Date.now() / 1000);
			if (!Number.isInteger(from) || !Number.isInteger(to) || to - from < MIN_WINDOW || from < now - 400 * 86_400 || to > now + 3600)
				throw badRequest("The time window is not valid.");
			series = await readWindow(host.id, target, from, to, config.metrics, now);
		} else {
			if (!isRange(range)) throw badRequest("Unknown range.");
			series = await readSeries(host.id, target, range);
		}
		const cpus = (hub.facts(host.id) ?? host.facts)?.cpus ?? null;
		if (series.filesystems) series.filesystems = series.filesystems.filter((f) => keepsHistory(host.id, f.mount));
		return Response.json({ ...series, cpus }, { headers: { "Cache-Control": NO_STORE } });
	});

	app.get("/audit", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return render(
			hub,
			auth,
			{ title: "Audit log", section: "audit", crumbs: [{ label: "Datacenter", href: "/" }, { label: "Audit log" }] },
			auditPage(await listAudit({ limit: 200 })),
		);
	});

	app.get("/activity", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return render(
			hub,
			auth,
			{ title: "Activity", crumbs: [{ label: "Datacenter", href: "/" }, { label: "Activity" }] },
			activityPage(activities.list(seesHost, seesAllHosts())),
		);
	});

	// The list alone, for the header menu and the activity page to refresh themselves.
	app.get("/activity/panel", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return page(activityPanel(activities.list(seesHost, seesAllHosts())));
	});
}
