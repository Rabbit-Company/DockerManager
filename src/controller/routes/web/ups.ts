import type { Web } from "@rabbit-company/web";
import { listNut, nutSourceProblem, type NutSource } from "../../../shared/nut.ts";
import { upsPolicyProblem, upsReading } from "../../../shared/ups.ts";
import { checkCsrf, clientIp, field, formData, page, redirect, type Auth } from "../../auth.ts";
import { audit } from "../../db/audit.ts";
import { getHost, listHosts, type Host } from "../../db/hosts.ts";
import {
	createUpsDevice,
	deleteUpsDevice,
	getHostPower,
	getUpsDevice,
	listHostPower,
	listUpsDevices,
	setHostPower,
	updateUpsDevice,
	upsDeviceNamed,
	type UpsDevice,
} from "../../db/ups.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import { EMPTY_UPS_FORM, powerPanel, upsDetailPage, upsEditPage, upsListPage, type UpsForm } from "../../ssr/pages/ups.ts";
import { isRange } from "../../db/metrics.ts";
import { batteryHint, fullBatteryHours, listOutages, readUpsSeries } from "../../db/ups-history.ts";
import type { UpsWatcher } from "../../ups.ts";
import type { AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

const UPS: Crumb = { label: "UPS", href: "/ups" };

function admin(auth: Auth): void {
	if (auth.user.role !== "admin") throw new ApiError(403, "forbidden", "Only admins can change UPS settings.");
}

function readForm(form: FormData): UpsForm {
	const get = (key: string) => (field(form, key) ?? "").trim();
	return { name: get("name"), address: get("address"), port: get("port"), ups: get("ups"), username: get("username"), password: field(form, "password") ?? "" };
}

function formOf(d: UpsDevice): UpsForm {
	return { name: d.name, address: d.source.address, port: String(d.source.port), ups: d.source.ups, username: d.source.username ?? "", password: "" };
}

/** The Power panel of a host's Settings tab. */
export async function powerPanelFor(hub: Hub, host: Host, auth: Auth): Promise<SafeHtml> {
	return powerPanel({
		hostId: host.id,
		csrf: auth.session.csrf,
		admin: auth.user.role === "admin",
		devices: await listUpsDevices(),
		power: await getHostPower(host.id),
		state: hub.ups(host.id),
	});
}

export function upsRoutes(app: Web<AppState>, hub: Hub, watcher: UpsWatcher): void {
	async function render(auth: Auth, title: string, crumbs: Crumb[], content: SafeHtml, status = 200) {
		const tree = await treeHosts(hub);
		return page(shell({ title, crumbs, section: "ups", auth, tree, flash: popFlash(auth) }, content), status);
	}

	const hostNames = async (deviceId: number) => {
		const names = new Map((await listHosts()).map((h) => [h.id, h.name]));
		return (await listHostPower()).filter((p) => p.deviceId === deviceId).map((p) => names.get(p.hostId) ?? `host ${p.hostId}`);
	};

	const list = async (auth: Auth, form = EMPTY_UPS_FORM, error: string | null = null) => {
		const devices = await Promise.all(
			(await listUpsDevices()).map(async (device) => ({ device, status: watcher.get(device.id), hosts: await hostNames(device.id) })),
		);
		const content = upsListPage({ csrf: auth.session.csrf, admin: auth.user.role === "admin", devices, form, error });
		return render(auth, "UPS", [{ label: "Datacenter", href: "/" }, { label: "UPS" }], content, error ? 400 : 200);
	};

	/** Checks the form and that the UPS answers. Finds the UPS name when it was left empty. */
	const check = async (form: UpsForm, keep: UpsDevice | null): Promise<{ source: NutSource; name: string } | { problem: string }> => {
		const name = form.name.trim();
		if (!/^[^<>"\n]{1,64}$/.test(name)) return { problem: "Give the UPS a name of up to 64 characters." };
		const same = await upsDeviceNamed(name);
		if (same && same.id !== keep?.id) return { problem: `A UPS named ${name} already exists.` };
		const username = form.username === "" ? null : form.username;
		const password = form.password !== "" ? form.password : keep && username !== null && keep.source.username === username ? keep.source.password : null;
		const source: NutSource = { address: form.address, port: Number(form.port), ups: form.ups || "ups", username, password };
		const problem = nutSourceProblem(source);
		if (problem) return { problem };
		try {
			if (form.ups === "") {
				const names = await listNut(source);
				if (names.length === 0) return { problem: "The NUT server serves no UPS." };
				source.ups = names[0]!;
			}
			const reading = upsReading(await watcher.read(source));
			if (reading.flags.length === 0) return { problem: "The UPS answered without a status. Check the UPS name." };
		} catch (err) {
			return { problem: (err as Error).message };
		}
		return { source, name };
	};

	app.get("/ups", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		return list(auth);
	});

	app.post("/ups", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const values = readForm(form);
		const result = await check(values, null);
		if ("problem" in result) return list(auth, values, result.problem);
		const id = await createUpsDevice(result.name, result.source);
		await audit({ userId: auth.user.id, action: "ups.create", target: `${result.name} (${result.source.ups}@${result.source.address})`, ip: clientIp(ctx) });
		await watcher.poll();
		flash(auth, { kind: "ok", text: `${result.name} added. Pick it on the Settings tab of each host it powers.` });
		return redirect(`/ups#ups-${id}`);
	});

	const loadDevice = async (id: string | undefined) => {
		const device = await getUpsDevice(intParam(id));
		if (!device) throw notFound("This UPS does not exist.");
		return device;
	};

	const edit = async (auth: Auth, device: UpsDevice, form: UpsForm, error: string | null = null) =>
		render(
			auth,
			device.name,
			[{ label: "Datacenter", href: "/" }, UPS, { label: device.name }],
			upsEditPage({ csrf: auth.session.csrf, device, form, hosts: await hostNames(device.id), error }),
			error ? 400 : 200,
		);

	app.get("/ups/:id", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const device = await loadDevice(ctx.params.id);
		const requested = new URL(ctx.req.url).searchParams.get("range");
		const range = isRange(requested) ? requested : "24h";
		const content = upsDetailPage({
			device,
			status: watcher.get(device.id),
			hosts: await hostNames(device.id),
			range,
			outages: await listOutages(device.id),
			hint: batteryHint(await fullBatteryHours(device.id)),
			admin: auth.user.role === "admin",
		});
		return render(auth, device.name, [{ label: "Datacenter", href: "/" }, UPS, { label: device.name }], content);
	});

	app.get("/ups/:id/history.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const device = await loadDevice(ctx.params.id);
		const requested = new URL(ctx.req.url).searchParams.get("range");
		const series = await readUpsSeries(device.id, isRange(requested) ? requested : "24h");
		return Response.json(series, { headers: { "Cache-Control": "no-store" } });
	});

	app.get("/ups/:id/edit", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const device = await loadDevice(ctx.params.id);
		return edit(auth, device, formOf(device));
	});

	app.post("/ups/:id", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const device = await loadDevice(ctx.params.id);
		const values = readForm(form);
		const result = await check(values, device);
		if ("problem" in result) return edit(auth, device, values, result.problem);
		await updateUpsDevice(device.id, result.name, result.source);
		await audit({ userId: auth.user.id, action: "ups.update", target: `${result.name} (${result.source.ups}@${result.source.address})`, ip: clientIp(ctx) });
		const failed = await watcher.pushDevice(device.id);
		await watcher.poll();
		flash(
			auth,
			failed.length === 0
				? { kind: "ok", text: `${result.name} saved.` }
				: { kind: "error", text: `${result.name} saved, but ${failed.length} host(s) did not take it yet. They get it when they connect again.` },
		);
		return redirect(`/ups/${device.id}`);
	});

	app.post("/ups/:id/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const device = await loadDevice(ctx.params.id);
		const hosts = (await listHostPower()).filter((p) => p.deviceId === device.id).map((p) => p.hostId);
		await deleteUpsDevice(device.id);
		// The hosts' rows went with the UPS, so this tells their agents to stop watching it.
		await Promise.all(hosts.map((id) => watcher.pushHost(id).catch(() => {})));
		await audit({ userId: auth.user.id, action: "ups.delete", target: device.name, ip: clientIp(ctx) });
		await watcher.poll();
		flash(auth, { kind: "ok", text: `${device.name} removed.` });
		return redirect("/ups");
	});

	app.post("/hosts/:id/power", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await getHost(intParam(ctx.params.id));
		if (!host) throw notFound("This host does not exist.");
		const back = redirect(`/hosts/${host.id}?tab=settings`);
		const deviceField = field(form, "device") ?? "";
		const device = deviceField === "" ? null : await getUpsDevice(Number(deviceField));
		if (deviceField !== "" && !device) throw new ApiError(400, "bad_ups", "Pick one of the UPS.");
		const policy = {
			chargePercent: Number(field(form, "charge")),
			runtimeMinutes: Number(field(form, "runtime")),
			batteryMinutes: Number(field(form, "battery")),
		};
		const problem = device ? upsPolicyProblem(policy) : null;
		if (problem) {
			flash(auth, { kind: "error", text: problem });
			return back;
		}
		await setHostPower(host.id, device ? { deviceId: device.id, policy } : null);
		await audit({
			userId: auth.user.id,
			hostId: host.id,
			action: "host.power",
			target: device ? `${device.name}: ${policy.chargePercent}%, ${policy.runtimeMinutes} min left, ${policy.batteryMinutes} min on battery` : "none",
			ip: clientIp(ctx),
		});
		const sent = hub.isOnline(host.id)
			? await watcher.pushHost(host.id).then(
					() => null,
					(err: Error) => err.message,
				)
			: "the host is offline";
		flash(
			auth,
			sent
				? { kind: "error", text: `Saved, but the host did not take it yet: ${sent}. It gets it when it connects again.` }
				: { kind: "ok", text: device ? `This host now shuts down on ${device.name}'s battery.` : "This host no longer watches a UPS." },
		);
		return back;
	});
}
