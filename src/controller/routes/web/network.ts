import type { Web } from "@rabbit-company/web";
import { checkCsrf, clientIp, field, formData, page, redirect } from "../../auth.ts";
import { activities } from "../../activity.ts";
import { audit } from "../../db/audit.ts";
import { listHosts } from "../../db/hosts.ts";
import type { Hub } from "../../hub.ts";
import { notFound } from "../../lib/errors.ts";
import { NETWORK_JOB, type NetworkChecks } from "../../network.ts";
import { visible } from "../../permissions.ts";
import { shell } from "../../ssr/layout.ts";
import { networkPage } from "../../ssr/pages/network.ts";
import type { AppState } from "../../types.ts";
import { flash, popFlash, requireAuth, treeHosts } from "./common.ts";

export function networkRoutes(app: Web<AppState>, hub: Hub, network: NetworkChecks): void {
	/** Hosts that joined, and only those this account may see. */
	const joined = async () =>
		visible(
			(await listHosts()).filter((host) => host.enrolled),
			(host) => host.id,
		);

	app.get("/network", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const hosts = await joined();
		const content = networkPage({
			hosts: hosts.map((host) => ({ id: host.id, name: host.name, online: hub.isOnline(host.id), network: network.host(host.id) })),
			path: (from, to) => network.path(from, to),
			busy: network.busy,
			job: activities.get(NETWORK_JOB),
			csrf: auth.session.csrf,
		});
		const tree = await treeHosts(hub);
		return page(
			shell(
				{
					title: "Network",
					section: "network",
					auth,
					tree,
					watch: ["network", "hosts"],
					crumbs: [{ label: "Datacenter", href: "/" }, { label: "Network" }],
					flash: popFlash(auth),
				},
				content,
			),
		);
	});

	app.post("/network/check", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const all = await joined();
		const wanted = field(form, "host");
		const chosen = wanted ? all.filter((host) => String(host.id) === wanted) : all;
		if (wanted && chosen.length === 0) throw notFound("This host does not exist.");
		if (chosen.length === 0) {
			flash(auth, { kind: "error", text: "No hosts have joined yet." });
			return redirect("/network");
		}
		try {
			// The checks go on after this answer; the page fills in as results come.
			void network.start(chosen, all).catch(() => {});
		} catch (err) {
			flash(auth, { kind: "error", text: (err as Error).message });
			return redirect("/network");
		}
		await audit({
			userId: auth.user.id,
			hostId: chosen.length === 1 ? chosen[0]!.id : null,
			action: "network.check",
			ok: true,
			detail: chosen.length === 1 ? chosen[0]!.name : `${chosen.length} hosts`,
			ip: clientIp(ctx),
		});
		return redirect("/network");
	});
}
