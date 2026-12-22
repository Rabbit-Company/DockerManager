import type { Web } from "@rabbit-company/web";
import { SPINDOWN_MINUTES, type BlockDisk, type MdArray } from "../../../shared/protocol.ts";
import {
	arrayNameProblem,
	createParamsProblem,
	defaultMountPoint,
	diskOfMember,
	FILESYSTEMS,
	levelInfo,
	minimumReplacement,
	mountPointProblem,
	type ArrayFilesystem,
	type CreateArrayParams,
	type RaidLevel,
} from "../../../shared/raid.ts";
import { checkCsrf, clientIp, field, formData, NO_STORE, page, redirect, type Auth } from "../../auth.ts";
import { knownArrayByUuid, setDiskManagement } from "../../db/arrays.ts";
import { setSmartTests, setSpindown } from "../../db/drives.ts";
import { pushSpindown } from "../../self-tests.ts";
import { audit } from "../../db/audit.ts";
import { getHost, type Host } from "../../db/hosts.ts";
import { claimTotpStep, totpSecret } from "../../db/users.ts";
import { DiskOperations, managementProblem } from "../../disks.ts";
import type { Hub } from "../../hub.ts";
import { ApiError, notFound } from "../../lib/errors.ts";
import { matchedStep } from "../../lib/totp.ts";
import type { SafeHtml } from "../../ssr/html.ts";
import { shell, type Crumb } from "../../ssr/layout.ts";
import {
	arrayPage,
	deleteArrayPage,
	diskJobPage,
	EMPTY_FORM,
	importCandidates,
	importPage,
	memberRole,
	mountPointOf,
	newArrayPage,
	pickDiskPage,
	removeMemberPage,
	reviewArrayPage,
	serialHint,
	type ArrayForm,
	type ImportCandidate,
} from "../../ssr/pages/disks.ts";
import type { AppContext, AppState } from "../../types.ts";
import { flash, intParam, popFlash, requireAuth, treeHosts } from "./common.ts";

/** A fresh code from the person's authenticator. Each code works once. */
export async function codeAccepted(auth: Auth, raw: string): Promise<boolean> {
	const code = raw.replace(/\s/g, "");
	if (!/^\d{6}$/.test(code)) return false;
	const secret = await totpSecret(auth.user.id);
	if (!secret) return false;
	const step = await matchedStep(code, secret);
	return step !== null && (await claimTotpStep(auth.user.id, step));
}

function readForm(form: FormData): ArrayForm {
	const level = field(form, "level");
	const filesystem = field(form, "filesystem");
	return {
		name: field(form, "name").trim().toLowerCase(),
		level: (levelInfo(level) ? level : "raid1") as RaidLevel,
		filesystem: (FILESYSTEMS.includes(filesystem as ArrayFilesystem) ? filesystem : "ext4") as ArrayFilesystem,
		mountPoint: field(form, "mount_point"),
		disks: [
			...new Set(
				form
					.getAll("disk")
					.filter((v): v is string => typeof v === "string")
					.slice(0, 64),
			),
		],
	};
}

export function diskRoutes(app: Web<AppState>, hub: Hub, disks: DiskOperations): void {
	const load = async (ctx: AppContext): Promise<Host> => {
		const host = await getHost(intParam(ctx.params.id));
		if (!host) throw notFound("This host does not exist.");
		return host;
	};
	const storageTab = (host: Host) => `/hosts/${host.id}?tab=storage`;
	const crumbs = (host: Host, label: string): Crumb[] => [{ label: "Datacenter", href: "/" }, { label: host.name, href: storageTab(host) }, { label }];
	const render = async (auth: Auth, host: Host, title: string, content: SafeHtml, watch: string[] = []) =>
		page(shell({ title, crumbs: crumbs(host, title), hostId: host.id, watch, auth, tree: await treeHosts(hub), flash: popFlash(auth) }, content));
	const user = (auth: Auth, ctx: AppContext) => ({ id: auth.user.id, ip: clientIp(ctx) });
	const admin = (auth: Auth) => {
		if (auth.user.role !== "admin") throw new ApiError(403, "forbidden", "Only admins can change disks.");
	};
	/** Sends the person back to the Storage tab when the host cannot take disk changes now. */
	const usable = (auth: Auth, host: Host): Response | null => {
		const problem = managementProblem(host, hub.storage(host.id), hub.isOnline(host.id));
		if (!problem) return null;
		flash(auth, { kind: "error", text: problem });
		return redirect(storageTab(host));
	};
	const free = (host: Host): BlockDisk[] => (hub.storage(host.id)?.disks ?? []).filter((d) => d.status === "free" && !d.readOnly);
	const xfs = (host: Host) => hub.storage(host.id)?.management?.xfs === true;
	/** The form checked against the host as last reported. Returns the request, or a problem to show. */
	const resolve = (host: Host, form: ArrayForm): { params: CreateArrayParams; chosen: BlockDisk[] } | { problem: string } => {
		const available = free(host);
		const chosen = form.disks.map((name) => available.find((d) => d.name === name));
		if (chosen.some((d) => !d)) return { problem: "A picked disk is not free any more. Pick again." };
		const list = chosen as BlockDisk[];
		const params: CreateArrayParams = {
			name: form.name,
			level: form.level,
			filesystem: form.filesystem,
			mountPoint: mountPointOf(form),
			disks: list.map((d) => ({ name: d.name, serial: d.serial, sizeBytes: d.sizeBytes })),
		};
		const problem = createParamsProblem(params) ?? (params.filesystem === "xfs" && !xfs(host) ? "Install xfsprogs on the host for XFS, or pick ext4." : null);
		if (problem) return { problem };
		if ((hub.storage(host.id)?.arrays ?? []).some((a) => a.name === params.name)) return { problem: `An array named ${params.name} already exists.` };
		return { params, chosen: list };
	};

	app.post("/hosts/:id/disks/management", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const on = field(form, "on") === "1";
		if (on && !(await codeAccepted(auth, field(form, "code")))) {
			await audit({ userId: auth.user.id, hostId: host.id, action: "host.disk_management", target: "on", ok: false, detail: "wrong code", ip: clientIp(ctx) });
			flash(auth, { kind: "error", text: "That code did not work. Wait for the next one and try again." });
			return redirect(`/hosts/${host.id}?tab=settings`);
		}
		await setDiskManagement(host.id, on);
		await audit({ userId: auth.user.id, hostId: host.id, action: "host.disk_management", target: on ? "on" : "off", ip: clientIp(ctx) });
		flash(auth, { kind: "ok", text: on ? "Disk management is on for this host." : "Disk management is off for this host." });
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.post("/hosts/:id/disks/care", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const smartTests = field(form, "smart_tests") === "1";
		const spindown = Number(field(form, "spindown") ?? "0");
		if (!SPINDOWN_MINUTES.includes(spindown as never)) throw new ApiError(400, "bad_spindown", "Pick one of the spin-down times.");
		await setSmartTests(host.id, smartTests);
		await setSpindown(host.id, spindown);
		await audit({
			userId: auth.user.id,
			hostId: host.id,
			action: "host.drive_care",
			target: `self-tests ${smartTests ? "on" : "off"}, spin-down ${spindown} min`,
			ip: clientIp(ctx),
		});
		let pushed: string | null = null;
		if (spindown !== host.spindownMinutes && hub.isOnline(host.id))
			pushed = await pushSpindown(hub, host.id, spindown).then(
				() => null,
				(err: Error) => err.message,
			);
		flash(auth, pushed ? { kind: "error", text: `Saved, but the host did not take the spin-down time: ${pushed}` } : { kind: "ok", text: "Drive care saved." });
		return redirect(`/hosts/${host.id}?tab=settings`);
	});

	app.get("/hosts/:id/disks/new", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		return render(auth, host, "Create array", newArrayPage({ hostId: host.id, csrf: auth.session.csrf, free: free(host), xfs: xfs(host), form: EMPTY_FORM }));
	});

	app.post("/hosts/:id/disks/review", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const values = readForm(form);
		const result = resolve(host, values);
		if ("problem" in result)
			return render(
				auth,
				host,
				"Create array",
				newArrayPage({ hostId: host.id, csrf: auth.session.csrf, free: free(host), xfs: xfs(host), form: values, error: result.problem }),
			);
		return render(auth, host, "Review the array", reviewArrayPage({ hostId: host.id, csrf: auth.session.csrf, params: result.params, disks: result.chosen }));
	});

	app.post("/hosts/:id/disks/create", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const values = readForm(form);
		const result = resolve(host, values);
		if ("problem" in result)
			return render(
				auth,
				host,
				"Create array",
				newArrayPage({ hostId: host.id, csrf: auth.session.csrf, free: free(host), xfs: xfs(host), form: values, error: result.problem }),
			);
		const again = (error: string) =>
			render(auth, host, "Review the array", reviewArrayPage({ hostId: host.id, csrf: auth.session.csrf, params: result.params, disks: result.chosen, error }));
		const wrong = result.chosen.filter((d) => field(form, `confirm_${d.name}`).trim().toLowerCase() !== serialHint(d).toLowerCase());
		if (wrong.length > 0) return again(`The confirmation does not match the serial of ${wrong.map((d) => d.path).join(", ")}. Check the disks and type again.`);
		if (!(await codeAccepted(auth, field(form, "code")))) {
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: "disks.create",
				target: result.params.name,
				ok: false,
				detail: "wrong code",
				ip: clientIp(ctx),
			});
			return again("That authenticator code did not work. Wait for the next one and try again.");
		}
		try {
			await disks.create(host, result.params, user(auth, ctx));
		} catch (err) {
			return again((err as Error).message);
		}
		return redirect(`/hosts/${host.id}/disks/job`);
	});

	const findArray = (host: Host, device: string) => {
		if (!/^md\d{1,4}$/.test(device)) throw notFound("This array does not exist.");
		const array = hub.storage(host.id)?.arrays.find((a) => a.device === `/dev/${device}`);
		if (!array) throw notFound("This array does not exist.");
		return array;
	};

	app.get("/hosts/:id/disks/arrays/:md/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const array = findArray(host, ctx.params.md ?? "");
		if (array.system) {
			flash(auth, { kind: "error", text: `${array.device} holds the running system, so it cannot be deleted here.` });
			return redirect(storageTab(host));
		}
		return render(auth, host, `Delete ${array.name ?? array.device}`, deleteArrayPage({ hostId: host.id, csrf: auth.session.csrf, array }));
	});

	app.post("/hosts/:id/disks/arrays/:md/delete", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const device = ctx.params.md ?? "";
		const array = findArray(host, device);
		const again = (error: string) =>
			render(auth, host, `Delete ${array.name ?? array.device}`, deleteArrayPage({ hostId: host.id, csrf: auth.session.csrf, array, error }));
		const members = form
			.getAll("member")
			.filter((v): v is string => typeof v === "string")
			.slice(0, 64);
		if ([...members].sort().join(",") !== [...array.members].sort().join(","))
			return again("The array changed since this page was opened. Check it and try again.");
		if (field(form, "confirm").trim() !== (array.name ?? device)) return again(`Type ${array.name ?? device} exactly to confirm.`);
		if (!(await codeAccepted(auth, field(form, "code")))) {
			await audit({
				userId: auth.user.id,
				hostId: host.id,
				action: "disks.delete",
				target: array.name ?? device,
				ok: false,
				detail: "wrong code",
				ip: clientIp(ctx),
			});
			return again("That authenticator code did not work. Wait for the next one and try again.");
		}
		try {
			await disks.delete(host, { device, members }, user(auth, ctx));
		} catch (err) {
			return again((err as Error).message);
		}
		return redirect(`/hosts/${host.id}/disks/job`);
	});

	/** Free disks big enough to stand in for a working member of the array, and how many were too small. */
	const candidates = (host: Host, array: MdArray): { disks: BlockDisk[]; tooSmall: number; minimum: number } => {
		const all = hub.storage(host.id)?.disks ?? [];
		const names = all.map((d) => d.name);
		const source = (array.memberStates ?? []).find((m) => memberRole(m.state, m.slot) === "working")?.name ?? array.members[0];
		const sourceDisk = source ? all.find((d) => d.name === diskOfMember(source, names)) : undefined;
		const minimum = sourceDisk ? minimumReplacement(sourceDisk.sizeBytes, source === sourceDisk.name) : 0;
		const freeDisks = free(host);
		const fit = freeDisks.filter((d) => d.sizeBytes >= minimum);
		return { disks: fit, tooSmall: freeDisks.length - fit.length, minimum };
	};
	const seenMembers = (form: FormData) =>
		form
			.getAll("member")
			.filter((v): v is string => typeof v === "string")
			.slice(0, 64);
	const sameMembers = (array: MdArray, seen: string[]) => [...seen].sort().join(",") === [...array.members].sort().join(",");
	const memberName = (value: string | undefined): string => {
		if (!value || !/^[a-z][a-z0-9]{1,31}$/.test(value)) throw notFound("This member does not exist.");
		return value;
	};
	const arrayBack = (host: Host, array: MdArray) => `/hosts/${host.id}/disks/arrays/${array.device.slice(5)}`;
	const title = (array: MdArray) => array.name ?? array.device;

	app.get("/hosts/:id/disks/arrays/:md", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = findArray(host, ctx.params.md ?? "");
		const manage = auth.user.role === "admin" && managementProblem(host, hub.storage(host.id), hub.isOnline(host.id)) === null;
		return render(
			auth,
			host,
			title(array),
			arrayPage({ hostId: host.id, csrf: auth.session.csrf, array, disks: hub.storage(host.id)?.disks ?? [], free: free(host).length, manage }),
			[`host:${host.id}`],
		);
	});

	const pick = (auth: Auth, host: Host, array: MdArray, action: "replace" | "add", member: string | null, error?: string, picked?: string) => {
		const c = candidates(host, array);
		const state = member ? (array.memberStates ?? []).find((m) => m.name === member)?.state : undefined;
		return render(
			auth,
			host,
			action === "replace" ? `Replace ${member}` : "Add a disk",
			pickDiskPage({ hostId: host.id, csrf: auth.session.csrf, array, action, member, member_state: state, ...c, error, picked }),
		);
	};

	/** Checks a pick form and starts the change. Returns the page to show. */
	const submitPick = async (auth: Auth, ctx: AppContext, host: Host, array: MdArray, action: "replace" | "add", member: string | null): Promise<Response> => {
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const seen = seenMembers(form);
		if (!sameMembers(array, seen)) return pick(auth, host, array, action, member, "The array changed since this page was opened. Check it and try again.");
		const name = field(form, "disk");
		const disk = candidates(host, array).disks.find((d) => d.name === name);
		if (!disk) return pick(auth, host, array, action, member, "Pick one of the listed disks.");
		if (field(form, "confirm").trim().toLowerCase() !== serialHint(disk).toLowerCase())
			return pick(auth, host, array, action, member, `The confirmation does not match the serial of ${disk.path}. Check the disk and type again.`, name);
		if (!(await codeAccepted(auth, field(form, "code")))) {
			await audit({ userId: auth.user.id, hostId: host.id, action: "disks.member", target: title(array), ok: false, detail: "wrong code", ip: clientIp(ctx) });
			return pick(auth, host, array, action, member, "That authenticator code did not work. Wait for the next one and try again.", name);
		}
		try {
			await disks.member(
				host,
				{ device: array.device.slice(5), members: seen, action, member, disk: { name: disk.name, serial: disk.serial, sizeBytes: disk.sizeBytes } },
				user(auth, ctx),
			);
		} catch (err) {
			return pick(auth, host, array, action, member, (err as Error).message, name);
		}
		return redirect(`/hosts/${host.id}/disks/job`);
	};

	const changeable = (auth: Auth, host: Host, md: string): MdArray | Response => {
		admin(auth);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const array = findArray(host, md);
		if (array.level === "raid0" || array.level === "linear") {
			flash(auth, { kind: "error", text: `${array.level} has no redundancy, so its members cannot be changed.` });
			return redirect(arrayBack(host, array));
		}
		return array;
	};

	app.get("/hosts/:id/disks/arrays/:md/replace/:member", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		const member = memberName(ctx.params.member);
		if (!array.members.includes(member)) throw notFound("This member does not exist.");
		return pick(auth, host, array, "replace", member);
	});

	app.post("/hosts/:id/disks/arrays/:md/replace/:member", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		const member = memberName(ctx.params.member);
		if (!array.members.includes(member)) throw notFound("This member does not exist.");
		return submitPick(auth, ctx, host, array, "replace", member);
	});

	app.get("/hosts/:id/disks/arrays/:md/add", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		return pick(auth, host, array, "add", null);
	});

	app.post("/hosts/:id/disks/arrays/:md/add", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		return submitPick(auth, ctx, host, array, "add", null);
	});

	const removable = (array: MdArray, member: string): string | null => {
		const m = (array.memberStates ?? []).find((s) => s.name === member);
		if (!m) return null;
		const role = memberRole(m.state, m.slot);
		return role === "faulty" || role === "spare" ? role : null;
	};

	app.get("/hosts/:id/disks/arrays/:md/remove/:member", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		const member = memberName(ctx.params.member);
		const role = removable(array, member);
		if (!role) {
			flash(auth, { kind: "error", text: `Only a faulty or spare member can be removed. Replace ${member} instead.` });
			return redirect(arrayBack(host, array));
		}
		return render(auth, host, `Remove ${member}`, removeMemberPage({ hostId: host.id, csrf: auth.session.csrf, array, member, role }));
	});

	app.post("/hosts/:id/disks/arrays/:md/remove/:member", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		const member = memberName(ctx.params.member);
		const role = removable(array, member);
		if (!role) {
			flash(auth, { kind: "error", text: `Only a faulty or spare member can be removed. Replace ${member} instead.` });
			return redirect(arrayBack(host, array));
		}
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const again = (error: string) =>
			render(auth, host, `Remove ${member}`, removeMemberPage({ hostId: host.id, csrf: auth.session.csrf, array, member, role, error }));
		const seen = seenMembers(form);
		if (!sameMembers(array, seen)) return again("The array changed since this page was opened. Check it and try again.");
		if (!(await codeAccepted(auth, field(form, "code")))) {
			await audit({ userId: auth.user.id, hostId: host.id, action: "disks.member", target: title(array), ok: false, detail: "wrong code", ip: clientIp(ctx) });
			return again("That authenticator code did not work. Wait for the next one and try again.");
		}
		try {
			await disks.member(host, { device: array.device.slice(5), members: seen, action: "remove", member, disk: null }, user(auth, ctx));
		} catch (err) {
			return again((err as Error).message);
		}
		return redirect(`/hosts/${host.id}/disks/job`);
	});

	app.post("/hosts/:id/disks/arrays/:md/check", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		const host = await load(ctx);
		const array = changeable(auth, host, ctx.params.md ?? "");
		if (array instanceof Response) return array;
		const action = field(form, "action") === "idle" ? "idle" : "check";
		try {
			await disks.check(host, array.device.slice(5), action, user(auth, ctx));
			flash(auth, {
				kind: "ok",
				text: action === "check" ? `A check of ${title(array)} started. Its progress shows here.` : `The check of ${title(array)} stopped.`,
			});
		} catch (err) {
			flash(auth, { kind: "error", text: (err as Error).message });
		}
		return redirect(arrayBack(host, array));
	});

	const candidate = (host: Host, uuid: string): ImportCandidate | null => {
		const report = hub.storage(host.id);
		const want = uuid.toLowerCase();
		return importCandidates(report?.arrays ?? [], report?.dormant ?? []).find((c) => c.uuid.toLowerCase() === want) ?? null;
	};
	const importForm = async (auth: Auth, host: Host, c: ImportCandidate, mountPoint: string | null, error?: string) => {
		const known = await knownArrayByUuid(c.uuid);
		const value = mountPoint ?? c.mountedAt ?? known?.mountPoint ?? defaultMountPoint(c.name && arrayNameProblem(c.name) === null ? c.name : "array");
		return render(
			auth,
			host,
			`Import ${c.name ?? c.device ?? "array"}`,
			importPage({ hostId: host.id, csrf: auth.session.csrf, candidate: c, mountPoint: value, knownAt: known?.mountPoint ?? null, error }),
		);
	};

	app.get("/hosts/:id/disks/import", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const c = candidate(host, new URL(ctx.req.url).searchParams.get("uuid") ?? "");
		if (!c) {
			flash(auth, { kind: "error", text: "That array is set up already or is gone." });
			return redirect(storageTab(host));
		}
		return importForm(auth, host, c, null);
	});

	app.post("/hosts/:id/disks/import", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const form = await formData(ctx);
		checkCsrf(auth, form);
		admin(auth);
		const host = await load(ctx);
		const blocked = usable(auth, host);
		if (blocked) return blocked;
		const c = candidate(host, field(form, "uuid"));
		if (!c) {
			flash(auth, { kind: "error", text: "That array is set up already or is gone." });
			return redirect(storageTab(host));
		}
		const mountPoint = c.mountedAt ?? field(form, "mount_point").trim().replace(/\/+$/, "");
		const problem = c.mountedAt ? null : mountPointProblem(mountPoint);
		if (problem) return importForm(auth, host, c, mountPoint, problem);
		try {
			await disks.import(host, { uuid: c.uuid, mountPoint }, user(auth, ctx), c.name ?? c.device ?? c.uuid.slice(0, 8));
		} catch (err) {
			return importForm(auth, host, c, mountPoint, (err as Error).message);
		}
		return redirect(`/hosts/${host.id}/disks/job`);
	});

	app.get("/hosts/:id/disks/job", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return auth;
		const host = await load(ctx);
		return render(
			auth,
			host,
			disks.title(host.id) ?? "Disk operation",
			diskJobPage({ hostId: host.id, running: disks.running(host.id), title: disks.title(host.id), live: disks.live(host.id), last: disks.last(host.id) }),
			[`disks:${host.id}`],
		);
	});

	app.get("/hosts/:id/disks/job/output.json", async (ctx) => {
		const auth = await requireAuth(ctx);
		if (auth instanceof Response) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": NO_STORE } });
		const host = await load(ctx);
		const live = disks.live(host.id);
		const output = live?.output ?? disks.last(host.id)?.output ?? "";
		return Response.json({ output, total: live?.total ?? output.length, running: live !== null }, { headers: { "Cache-Control": NO_STORE } });
	});
}
