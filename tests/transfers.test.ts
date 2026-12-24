import { expect, test } from "bun:test";
import { Backups } from "../src/controller/backups.ts";
import {
	createBackup,
	createDestination,
	createMove,
	finishBackup,
	finishMove,
	getBackup,
	getMove,
	getPlan,
	getTransfer,
	savePlan,
	setMoveBackup,
} from "../src/controller/db/backups.ts";
import { saveServiceSetting, serviceSettings } from "../src/controller/db/updates.ts";
import { createHost, enrollHost } from "../src/controller/db/hosts.ts";
import { createStack, getStack } from "../src/controller/db/stacks.ts";
import { Deployments } from "../src/controller/deployments.ts";
import type { Hub } from "../src/controller/hub.ts";
import type { PathState } from "../src/shared/protocol.ts";

interface FakeItem {
	id: string;
	kind: string;
	label: string;
	path?: string;
	relativePath?: string;
	engine?: string;
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
	const end = Date.now() + 5000;
	for (;;) {
		const value = await read();
		if (ready(value)) return value;
		if (Date.now() > end) throw new Error("Transfer did not finish.");
		await Bun.sleep(10);
	}
}

async function setup(
	options: {
		failTargetStart?: boolean;
		failSourceDown?: boolean;
		databaseVolume?: boolean;
		/** Extra mounts of the source database container. */
		mounts?: { type: string; source?: string; name?: string; destination: string }[];
		/** Folders and files the inventory reports besides the stack files and volume. */
		localItems?: (directory: string) => FakeItem[];
		/** What the target says is at each path, missing when not listed. */
		pathStates?: Record<string, PathState>;
		/** The target agent predates the path check and direct transfers. */
		oldAgent?: boolean;
		/** The final pass of a direct transfer fails. */
		failFinalPass?: boolean;
		env?: string;
		sourceRestartsDuringBackup?: boolean;
		targetVolumeMismatch?: boolean;
		targetVolumeExists?: boolean;
		adopted?: boolean;
		compose?: string | ((directory: string) => string);
		destinationFailsOn?: "source" | "target";
	} = {},
) {
	const name = `transfer_${Math.random().toString(36).slice(2, 10)}`;
	const sourceHost = await createHost(`${name}-source`);
	const targetHost = await createHost(`${name}-target`);
	await enrollHost(sourceHost.token, `${name}-source`);
	await enrollHost(targetHost.token, `${name}-target`);
	const source = await createStack({
		hostId: sourceHost.host.id,
		name,
		directory: `/tmp/${name}`,
		file: "compose.yaml",
		adopted: options.adopted ?? false,
		compose:
			(typeof options.compose === "function" ? options.compose(`/tmp/${name}`) : options.compose) ??
			"services:\n  web:\n    image: nginx\n    volumes:\n      - data:/data\nvolumes:\n  data:\n",
		env: options.env ?? "TOKEN=example\n",
		message: null,
		userId: null,
		deployed: true,
	});
	const destinationId = await createDestination(`${name}-store`, { kind: "local", path: "/tmp/shared" }, "test-key");
	const events: string[] = [];
	const directories: string[] = [];
	const tested: string[] = [];
	const restores: { items: string[]; mappings?: Record<string, string>; directory: string | null }[] = [];
	const composes: string[] = [];
	const pathChecks: string[][] = [];
	const syncs: { method: string; hostId: number; params: any; sourceState?: string }[] = [];
	const states = new Map([
		[sourceHost.host.id, "running"],
		[targetHost.host.id, "none"],
	]);
	const items: FakeItem[] = [
		{ id: "files", kind: "files", label: "Stack files" },
		{ id: `volume:${name}_data`, kind: "volume", label: "Volume data" },
		{ id: "dump:db", kind: "dump", label: "Database dump", engine: "postgres" },
		...(options.localItems?.(`/tmp/${name}`) ?? []),
	];
	const hub = {
		isOnline: () => true,
		facts: () => ({ runtime: "docker" }),
		snapshot: (hostId: number) => ({
			containers:
				hostId === sourceHost.host.id
					? [
							{
								project: name,
								service: "db",
								name: `${name}-db-1`,
								state: states.get(hostId),
								mounts: [
									...(options.databaseVolume === false ? [] : [{ type: "volume", name: `${name}_data`, destination: "/var/lib/postgresql/data" }]),
									...(options.mounts ?? []),
								],
							},
						]
					: [],
		}),
		request: async (hostId: number, method: string, params: any) => {
			if (method.startsWith("sync.")) {
				if (options.oldAgent && hostId === targetHost.host.id) throw new Error(`Unknown method ${method}`);
				syncs.push({ method, hostId, params });
				if (method === "sync.open") return { port: 40123, addresses: ["10.0.0.2", "192.168.1.2"] };
				return { ok: true };
			}
			if (method === "backup.paths") {
				if (options.oldAgent) throw new Error("Unknown method backup.paths");
				pathChecks.push(params.paths!);
				return { paths: params.paths!.map((path: string) => ({ path, state: options.pathStates?.[path] ?? "missing" })) };
			}
			if (method === "backup.inventory")
				return hostId === targetHost.host.id && options.targetVolumeMismatch ? [items[0], { ...items[1], id: "volume:unexpected" }] : items;
			if (method === "backup.test") {
				const side = hostId === sourceHost.host.id ? "source" : "target";
				tested.push(side);
				if (options.destinationFailsOn === side) throw new Error("mount.nfs: access denied by server");
			}
			if (method === "backup.volume.check") return { existing: hostId === targetHost.host.id && options.targetVolumeExists ? [`${name}_data`] : [] };
			return { ok: true, note: "ok" };
		},
		runStack: async (hostId: number, params: { action: string; directory: string | null; compose: string }, sink: { end(error: string | null): void }) => {
			const side = hostId === sourceHost.host.id ? "source" : "target";
			events.push(`${side}:${params.action}`);
			if (side === "target") composes.push(params.compose);
			directories.push(`${side}:${params.action}:${params.directory}`);
			if (side === "target" && params.action === "deploy" && options.failTargetStart) sink.end("Target health check failed");
			else if (side === "source" && params.action === "down" && options.failSourceDown) sink.end("Source cleanup failed");
			else {
				if (params.action === "stop") states.set(hostId, "exited");
				if (params.action === "down") states.set(hostId, "none");
				if (params.action === "deploy") states.set(hostId, "running");
				sink.end(null);
			}
			return { directory: `/tmp/${name}-target` };
		},
		runJob: async (
			_hostId: number,
			method: string,
			params: { items: string[]; mappings?: Record<string, string>; directory: string | null },
			sink: { end(error: string | null, result?: unknown): void },
		) => {
			events.push(method);
			if (method === "backup.restore") restores.push({ items: params.items, mappings: params.mappings, directory: params.directory });
			if (method === "sync.send") {
				const phase = (params as unknown as { phase: number }).phase;
				events[events.length - 1] = `sync.send:${phase}`;
				syncs.push({ method, hostId: _hostId, params, sourceState: states.get(sourceHost.host.id) });
				if (phase === 2 && options.failFinalPass) {
					sink.end("The target answered 400.");
					return;
				}
			}
			if (method === "backup.run") {
				if (options.sourceRestartsDuringBackup) states.set(sourceHost.host.id, "running");
				sink.end(null, {
					items: items.filter((item) => item.kind !== "dump").map((item) => ({ ...item, file: `${item.id}.dmbak`, bytes: 10, sha256: "hash" })),
					bytes: 20,
				});
			} else sink.end(null);
		},
		publish: () => {},
	} as unknown as Hub;
	const deployments = new Deployments(hub);
	const backups = new Backups(hub, deployments);
	return {
		backups,
		deployments,
		source,
		sourceHostId: sourceHost.host.id,
		targetHostId: targetHost.host.id,
		destinationId,
		events,
		directories,
		tested,
		states,
		restores,
		composes,
		pathChecks,
		syncs,
	};
}

test("a transfer stops the source, copies volumes and starts the target", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup();
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(move?.keepSource).toBe(false);
	expect(move?.backupId).toBeNumber();
	expect(move?.targetStackId).toBeNumber();
	expect(events).toEqual(["source:stop", "backup.run", "backup.verify", "target:prepare", "backup.restore", "target:deploy", "source:down"]);
	expect(states.get(source.hostId)).toBe("none");
	expect(states.get(targetHostId)).toBe("running");
	expect((await getStack(source.id))?.deployedVersion).toBeNull();
});

test("after a transfer the backup plan follows the stack and the old copy cannot start", async () => {
	const { backups, deployments, source, targetHostId, destinationId } = await setup();
	await savePlan({
		stackId: source.id,
		destinationId,
		schedule: "0 3 * * *",
		mode: "stop",
		items: null,
		keepDaily: 7,
		keepWeekly: 4,
		keepMonthly: 6,
		enabled: true,
		nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
	});
	await saveServiceSetting(source.id, "web", { policy: "patch", auto: "patch" });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	const targetId = move!.targetStackId!;
	expect(await getPlan(source.id)).toBeNull();
	expect(await getPlan(targetId)).toMatchObject({ schedule: "0 3 * * *", keepDaily: 7, enabled: true });
	expect((await serviceSettings(targetId)).get("web")).toEqual({ policy: "patch", auto: "patch" });
	expect(move?.output).toContain("The backup plan and update settings now belong to the stack on the new host.");
	const old = (await getStack(source.id))!;
	expect(old.movedTo).toBe(targetId);
	for (const action of ["deploy", "start", "restart"] as const)
		await expect(deployments.start(old, action, { id: null, ip: null })).rejects.toThrow("transferred to another host");
	await expect(backups.move(old, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow("Deploy the stack");
});

test("a failed target start stops the target and restarts the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ failTargetStart: true });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("failed");
	expect(events.slice(-3)).toEqual(["target:deploy", "target:stop", "source:deploy"]);
	expect(states.get(source.hostId)).toBe("running");
	expect(states.get(targetHostId)).toBe("exited");
});

test("a failed source cleanup stops the target and restarts the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ failSourceDown: true });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("failed");
	expect(events.slice(-4)).toEqual(["target:deploy", "source:down", "target:stop", "source:deploy"]);
	expect(states.get(source.hostId)).toBe("running");
	expect(states.get(targetHostId)).toBe("exited");
});

test("a database without a named volume is refused before stopping the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ databaseVolume: false });
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow("neither a named volume nor a mounted folder");
	expect(events).toEqual([]);
	expect(states.get(source.hostId)).toBe("running");
});

test("a completed backup cannot transfer a database stored outside named volumes", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({ databaseVolume: false });
	const backupId = await createBackup({
		stackId: source.id,
		stackVersion: 1,
		destinationId,
		setPath: `test/${source.name}`,
		trigger: "manual",
		mode: "stop",
		userId: null,
	});
	await finishBackup(backupId, "ok", "complete", [{ id: "files", kind: "files", label: "Stack files", file: "files.dmbak", bytes: 10, sha256: "hash" }]);
	await expect(backups.transfer((await getBackup(backupId))!, targetHostId, { id: null, ip: null })).rejects.toThrow(
		"neither a named volume nor a mounted folder",
	);
	expect(events).toEqual([]);
});

test("a target volume collision is refused before stopping the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ targetVolumeExists: true });
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow("target already has these volumes");
	expect(events).toEqual([]);
	expect(states.get(source.hostId)).toBe("running");
});

const media = (directory: string): FakeItem[] => [
	{ id: "bind:/srv/media", kind: "bind", label: "Host path /srv/media", path: "/srv/media" },
	{ id: "bind:/srv/media/cache", kind: "bind", label: "Host path /srv/media/cache", path: "/srv/media/cache" },
	{ id: `bind:${directory}/config`, kind: "bind", label: "Bind mount of web", path: `${directory}/config`, relativePath: "config" },
];
const mediaCompose = (directory: string) =>
	`services:\n  web:\n    image: nginx\n    volumes:\n      - data:/data\n      - /srv/media:/media\n      - /srv/media/cache:/cache\n      - ${directory}/config:/config\nvolumes:\n  data:\n`;

test("folders from the host are restored before the target containers are created", async () => {
	const { backups, source, targetHostId, destinationId, events, restores, composes, pathChecks } = await setup({ localItems: media, compose: mediaCompose });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null }, false, { "bind:/srv/media": " /mnt/pool/media " });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(events).toEqual([
		"source:stop",
		"backup.run",
		"backup.verify",
		"target:stage",
		"backup.restore",
		"target:create",
		"backup.restore",
		"target:deploy",
		"source:down",
	]);
	expect(pathChecks).toEqual([["/mnt/pool/media"], ["/mnt/pool/media"]]);
	expect(restores[0]).toEqual({
		items: ["bind:/srv/media", "bind:/srv/media/cache", `bind:/tmp/${source.name}/config`],
		mappings: { "bind:/srv/media": "/mnt/pool/media", "bind:/srv/media/cache": "/mnt/pool/media/cache" },
		directory: `/tmp/${source.name}-target`,
	});
	expect(restores[1]).toEqual({ items: [`volume:${source.name}_data`], mappings: undefined, directory: `/tmp/${source.name}-target` });
	for (const compose of composes) {
		expect(compose).toContain("- /mnt/pool/media:/media");
		expect(compose).toContain("- /mnt/pool/media/cache:/cache");
		expect(compose).toContain("- ./config:/config");
	}
});

test("a completed backup with folders transfers them to the paths typed for the new host", async () => {
	const { backups, source, targetHostId, destinationId, events, restores, composes } = await setup({ localItems: media, compose: mediaCompose });
	const backup = await completeBackup(source, destinationId, media(source.directory!));
	await expect(backups.transfer(backup, targetHostId, { id: null, ip: null }, undefined, { "bind:/srv/media/cache": "/srv/cache" })).rejects.toThrow(
		"does not use",
	);
	const id = await backups.transfer(backup, targetHostId, { id: null, ip: null }, undefined, { "bind:/srv/media": "/data/media" });
	await until(
		() => getTransfer(id),
		(value) => value !== null && value.status !== "running",
	);
	expect((await getTransfer(id))?.status).toBe("ok");
	expect(events).toEqual(["backup.verify", "target:stage", "backup.restore", "target:create", "backup.restore"]);
	expect(restores[0]?.mappings).toEqual({ "bind:/srv/media": "/data/media", "bind:/srv/media/cache": "/data/media/cache" });
	expect((await getTransfer(id))?.output).toContain("Host path /srv/media goes to /data/media");
	expect(composes[0]).toContain("- /data/media:/media");
	expect(composes[0]).toContain("- ./config:/config");
	expect(composes[0]).not.toContain(source.directory!);
});

test("a target path that is already used is refused before stopping the source", async () => {
	for (const [state, message] of [
		["used", "/srv/media on transfer_"],
		["mount", "is a mounted disk"],
		["unsafe", "cannot be used for Host path /srv/media"],
	] as const) {
		const { backups, source, targetHostId, destinationId, events, states } = await setup({ localItems: media, pathStates: { "/srv/media": state } });
		const error = (await backups.move(source, targetHostId, destinationId, { id: null, ip: null }).catch((err: Error) => err)) as Error;
		expect(error.message).toContain(message);
		expect(events).toEqual([]);
		expect(states.get(source.hostId)).toBe("running");
	}
	const { backups, source, targetHostId, destinationId, events } = await setup({ localItems: media, pathStates: { "/srv/media": "empty" } });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	expect(
		(
			await until(
				() => getMove(id),
				(value) => value !== null && value.status !== "running",
			)
		)?.status,
	).toBe("ok");
	expect(events).toContain("target:stage");
});

test("a file that exists on the target is refused even when a folder there would be empty", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({
		localItems: () => [{ id: "file:/etc/app.conf", kind: "file", label: "Host path /etc/app.conf", path: "/etc/app.conf" }],
		pathStates: { "/etc/app.conf": "empty" },
	});
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow("/etc/app.conf on transfer_");
	expect(events).toEqual([]);
});

test("a stack with folders from the host needs an updated target agent", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({ localItems: media, oldAgent: true });
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow(`Update the agent on ${source.name}-target`);
	expect(events).toEqual([]);
	const { backups: plain, source: other, targetHostId: target, destinationId: store, events: steps } = await setup({ oldAgent: true });
	const id = await plain.move(other, target, store, { id: null, ip: null });
	expect(
		(
			await until(
				() => getMove(id),
				(value) => value !== null && value.status !== "running",
			)
		)?.status,
	).toBe("ok");
	expect(steps).toContain("target:prepare");
});

test("bad or overlapping target paths and a mounted stack folder are refused", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({ localItems: media });
	const refuse = (paths: Record<string, string>) => backups.move(source, targetHostId, destinationId, { id: null, ip: null }, false, paths);
	await expect(refuse({ "bind:/srv/media": "relative/path" })).rejects.toThrow("use an absolute path");
	await expect(refuse({ "bind:/srv/media": "/proc/media" })).rejects.toThrow("use an absolute path");
	await expect(refuse({ "bind:/srv/media/cache": "/srv/cache" })).rejects.toThrow("does not use");
	await expect(refuse({ "volume:x": "/srv/x" })).rejects.toThrow("does not use");
	expect(events).toEqual([]);
	const two = await setup({
		localItems: () => [
			{ id: "bind:/srv/a", kind: "bind", label: "Host path /srv/a", path: "/srv/a" },
			{ id: "bind:/srv/b", kind: "bind", label: "Host path /srv/b", path: "/srv/b" },
		],
	});
	await expect(two.backups.move(two.source, two.targetHostId, two.destinationId, { id: null, ip: null }, false, { "bind:/srv/b": "/srv/a/b" })).rejects.toThrow(
		"Give them separate paths",
	);
	const whole = await setup({ localItems: (directory) => [{ id: `bind:${directory}`, kind: "bind", label: "Host path stack", path: directory }] });
	await expect(whole.backups.move(whole.source, whole.targetHostId, whole.destinationId, { id: null, ip: null })).rejects.toThrow(
		"is the stack folder or holds it",
	);
	const parent = await setup({ localItems: () => [{ id: "bind:/tmp", kind: "bind", label: "Host path /tmp", path: "/tmp" }] });
	await expect(parent.backups.move(parent.source, parent.targetHostId, parent.destinationId, { id: null, ip: null })).rejects.toThrow(
		"is the stack folder or holds it",
	);
});

test("a moved path that .env still names is refused", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({
		localItems: media,
		compose: "services:\n  web:\n    image: nginx\n    volumes:\n      - data:/data\n      - ${MEDIA}:/media\nvolumes:\n  data:\n",
		env: "MEDIA=/srv/media\n",
	});
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null }, false, { "bind:/srv/media": "/mnt/media" })).rejects.toThrow(
		"/srv/media is also written where RabbitHop does not change it",
	);
	expect(events).toEqual([]);
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	expect(
		(
			await until(
				() => getMove(id),
				(value) => value !== null && value.status !== "running",
			)
		)?.status,
	).toBe("ok");
});

test("a database stored in a folder from the host can be transferred", async () => {
	const { backups, source, targetHostId, destinationId } = await setup({
		databaseVolume: false,
		mounts: [{ type: "bind", source: "/srv/pg", destination: "/var/lib/postgresql/data" }],
		localItems: () => [{ id: "bind:/srv/pg", kind: "bind", label: "Host path /srv/pg", path: "/srv/pg" }],
	});
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	expect(
		(
			await until(
				() => getMove(id),
				(value) => value !== null && value.status !== "running",
			)
		)?.status,
	).toBe("ok");
});

test("a backup without every folder the stack uses cannot be transferred", async () => {
	const { backups, source, targetHostId, destinationId, events } = await setup({ localItems: media });
	const backup = await completeBackup(source, destinationId, media(source.directory!).slice(1));
	await expect(backups.transfer(backup, targetHostId, { id: null, ip: null })).rejects.toThrow("missing stack files, a named volume or a folder");
	expect(events).toEqual([]);
});

test("a source restart during backup stops the transfer before starting the target", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ sourceRestartsDuringBackup: true });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("failed");
	expect(events).not.toContain("target:deploy");
	expect(states.get(source.hostId)).toBe("running");
});

test("a target volume mismatch prevents restore and restarts the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({ targetVolumeMismatch: true });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("failed");
	expect(events).toContain("target:prepare");
	expect(events).not.toContain("backup.restore");
	expect(events.at(-1)).toBe("source:deploy");
	expect(states.get(source.hostId)).toBe("running");
});

test("a backup cannot be deleted during a transfer", async () => {
	const { backups, source, targetHostId, destinationId } = await setup();
	const backupId = await createBackup({
		stackId: source.id,
		stackVersion: 1,
		destinationId,
		setPath: `test/${source.name}`,
		trigger: "manual",
		mode: "stop",
		userId: null,
	});
	await finishBackup(backupId, "ok", "complete");
	const moveId = await createMove(source.id, targetHostId, destinationId, null);
	await setMoveBackup(moveId, backupId);
	await expect(backups.remove((await getBackup(backupId))!, { id: null, ip: null })).rejects.toThrow("being transferred");
	await finishMove(moveId, "failed", "test complete");
});

test("an adopted stack transfers as a managed stack and leaves its source folder in place", async () => {
	const { backups, source, targetHostId, destinationId, events, directories } = await setup({ adopted: true });
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(events).toEqual(["source:stop", "backup.run", "backup.verify", "target:prepare", "backup.restore", "target:deploy", "source:down"]);
	expect(directories).toContain(`source:down:${source.directory}`);
	expect(directories).toContain("target:prepare:null");
	expect(await getStack(move!.targetStackId!)).toMatchObject({ adopted: false, directory: `/tmp/${source.name}-target`, deployedVersion: 1 });
	expect((await getStack(source.id))?.movedTo).toBe(move!.targetStackId);
});

test("a stack that includes other compose files is refused before stopping the source", async () => {
	const { backups, source, targetHostId, destinationId, events, states } = await setup({
		adopted: true,
		compose: "include:\n  - other.yaml\nservices:\n  web:\n    build: .\n    env_file: app.env\n",
	});
	await expect(backups.move(source, targetHostId, destinationId, { id: null, ip: null })).rejects.toThrow("It includes other compose files.");
	expect(events).toEqual([]);
	expect(states.get(source.hostId)).toBe("running");
});

test("a stack that builds from its folder and reads an env file can be transferred", async () => {
	const { backups, source, targetHostId, destinationId, events, restores } = await setup({
		adopted: true,
		compose: "services:\n  web:\n    build: .\n    env_file: app.env\n    volumes:\n      - data:/data\nvolumes:\n  data:\n",
		localItems: (directory) => [
			{ id: `bind:${directory}`, kind: "bind", label: "Build context of web", path: directory, relativePath: "" },
			{ id: `file:${directory}/app.env`, kind: "file", label: "env_file of web", path: `${directory}/app.env`, relativePath: "app.env" },
		],
	});
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null });
	expect(
		(
			await until(
				() => getMove(id),
				(value) => value !== null && value.status !== "running",
			)
		)?.status,
	).toBe("ok");
	expect(events.slice(3, 6)).toEqual(["target:stage", "backup.restore", "target:create"]);
	expect(restores[0]?.items).toEqual([`bind:${source.directory}`, `file:${source.directory}/app.env`]);
});

test("a transfer can keep the stopped source containers for a manual check", async () => {
	const { backups, deployments, source, targetHostId, destinationId, events, states } = await setup();
	const id = await backups.move(source, targetHostId, destinationId, { id: null, ip: null }, true);
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(move?.keepSource).toBe(true);
	expect(events).toEqual(["source:stop", "backup.run", "backup.verify", "target:prepare", "backup.restore", "target:deploy"]);
	expect(states.get(source.hostId)).toBe("exited");
	expect(states.get(targetHostId)).toBe("running");
	expect(move?.output).toContain("Keeping the stopped source containers");
	const old = (await getStack(source.id))!;
	expect(old.movedTo).toBe(move!.targetStackId);
	await expect(deployments.start(old, "start", { id: null, ip: null })).rejects.toThrow("transferred to another host");
});

test("both hosts must reach the destination before the source is stopped", async () => {
	for (const side of ["source", "target"] as const) {
		const { backups, source, targetHostId, destinationId, events, tested, states } = await setup({ destinationFailsOn: side });
		const error = (await backups.move(source, targetHostId, destinationId, { id: null, ip: null }).catch((err: Error) => err)) as Error;
		expect(error.message).toContain(`${source.name}-${side} cannot use the backup destination ${source.name}-store`);
		expect(error.message).toContain("access denied by server");
		expect(tested.sort()).toEqual(["source", "target"]);
		expect(events).toEqual([]);
		expect(states.get(source.hostId)).toBe("running");
	}
});

async function completeBackup(source: { id: number; name: string }, destinationId: number, local: FakeItem[]) {
	const backupId = await createBackup({
		stackId: source.id,
		stackVersion: 1,
		destinationId,
		setPath: `test/${source.name}`,
		trigger: "manual",
		mode: "stop",
		userId: null,
	});
	await finishBackup(
		backupId,
		"ok",
		"complete",
		[{ id: "files", kind: "files", label: "Stack files" }, { id: `volume:${source.name}_data`, kind: "volume", label: "Volume data" }, ...local].map(
			(item) => ({ ...item, kind: item.kind as "files", file: `${item.id}.dmbak`, bytes: 10, sha256: "hash" }),
		),
	);
	return (await getBackup(backupId))!;
}

test("a direct transfer copies while the source runs and stops it only to send what changed", async () => {
	const { backups, source, targetHostId, events, states, syncs } = await setup();
	const id = await backups.move(source, targetHostId, null, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(move).toMatchObject({ destinationId: null, backupId: null });
	expect(events).toEqual(["target:stage", "target:create", "sync.send:1", "source:stop", "sync.send:2", "target:deploy", "source:down"]);
	const sends = syncs.filter((entry) => entry.method === "sync.send");
	expect(sends.map((entry) => entry.sourceState)).toEqual(["running", "exited"]);
	const open = syncs.find((entry) => entry.method === "sync.open")!;
	expect(open.hostId).toBe(targetHostId);
	expect(open.params.items).toEqual([{ id: `volume:${source.name}_data`, kind: "volume", volume: `${source.name}_data` }]);
	expect(sends[0]!.params).toMatchObject({ urls: ["http://10.0.0.2:40123", "http://192.168.1.2:40123"], phase: 1, session: open.params.session });
	expect(sends[0]!.params.key).toBe(open.params.key);
	expect(sends[0]!.params.token).toBe(open.params.token);
	expect(syncs.map((entry) => entry.method)).toContain("sync.close");
	expect(syncs.map((entry) => entry.method)).toContain("sync.forget");
	expect(states.get(targetHostId)).toBe("running");
	expect(move?.output).toContain(`Copying 1 named volume(s) while ${source.name} keeps running`);
	expect((await getStack(source.id))?.movedTo).toBe(move!.targetStackId);
});

test("a direct transfer sends folders before the containers are created, to their new paths", async () => {
	const { backups, source, targetHostId, events, syncs, composes } = await setup({ localItems: media, compose: mediaCompose });
	const id = await backups.move(source, targetHostId, null, { id: null, ip: null }, false, { "bind:/srv/media": "/mnt/pool/media" });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("ok");
	expect(events).toEqual(["target:stage", "sync.send:1", "target:create", "sync.send:1", "source:stop", "sync.send:2", "target:deploy", "source:down"]);
	const open = syncs.find((entry) => entry.method === "sync.open")!;
	expect(open.params.directory).toBe(`/tmp/${source.name}-target`);
	expect(open.params.items).toEqual([
		{ id: "bind:/srv/media", kind: "bind", path: "/mnt/pool/media" },
		{ id: `bind:/tmp/${source.name}/config`, kind: "bind", path: `/tmp/${source.name}-target/config` },
		{ id: `volume:${source.name}_data`, kind: "volume", volume: `${source.name}_data` },
	]);
	const sends = syncs.filter((entry) => entry.method === "sync.send");
	expect(sends[0]!.params.items.map((item: { id: string }) => item.id)).toEqual(["bind:/srv/media", `bind:/tmp/${source.name}/config`]);
	expect(sends[0]!.params.items[0]).toEqual({ id: "bind:/srv/media", kind: "bind", label: "Host path /srv/media", path: "/srv/media" });
	expect(sends[2]!.params.items).toHaveLength(3);
	expect(composes.at(-1)).toContain("- /mnt/pool/media/cache:/cache");
	expect(move?.output).toContain("Host path /srv/media goes to /mnt/pool/media");
});

test("a direct transfer needs updated agents and restarts the source when the final pass fails", async () => {
	const old = await setup({ oldAgent: true });
	await expect(old.backups.move(old.source, old.targetHostId, null, { id: null, ip: null })).rejects.toThrow(
		`Update the agent on ${old.source.name}-target to transfer directly`,
	);
	expect(old.events).toEqual([]);
	const { backups, source, targetHostId, events, states, syncs } = await setup({ failFinalPass: true });
	const id = await backups.move(source, targetHostId, null, { id: null, ip: null });
	const move = await until(
		() => getMove(id),
		(value) => value !== null && value.status !== "running",
	);
	expect(move?.status).toBe("failed");
	expect(move?.output).toContain("The target answered 400.");
	expect(events).not.toContain("target:deploy");
	expect(events.at(-1)).toBe("source:deploy");
	expect(states.get(source.hostId)).toBe("running");
	expect(syncs.filter((entry) => entry.method === "sync.close")).toHaveLength(1);
	const target = await getStack(move!.targetStackId!);
	expect(target).toMatchObject({ hostId: targetHostId, deployedVersion: null });
});
