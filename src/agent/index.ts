import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { APP_NAME, VERSION } from "../shared/version.ts";
import { Collector } from "./collector.ts";
import { backoff, AgentSession, type Logger } from "./connection.ts";
import { findSocket, RuntimeClient, socketCandidates } from "./docker.ts";
import { SampleBuffer } from "./metrics.ts";
import { Firewall, run as runCommand } from "./firewall.ts";
import { dirname, join } from "node:path";
import { defaultStacksDir, StackService } from "./stacks.ts";
import { enroll, readState, statePath, writeState } from "./state.ts";
import { CheckHistory } from "./checks.ts";
import { RaidManager } from "./raid.ts";
import { ShareManager } from "./shares.ts";
import { Spindown } from "./spindown.ts";
import { UpsMonitor } from "./ups.ts";
import { FileBrowser } from "./files.ts";
import { readStorage, StorageMonitor } from "./storage.ts";
import { SystemPackages } from "./system.ts";

const SYSTEM_CHECK_MS = 6 * 3_600_000;

const log: Logger = {
	info: (m) => console.log(`[agent] ${m}`),
	warn: (m) => console.warn(`[agent] ${m}`),
	error: (m) => console.error(`[agent] ${m}`),
};

const USAGE = `${APP_NAME} agent ${VERSION}

Usage:
  agent enroll --url <controller> --token <join token>   connect this host to a controller
  agent run                                              run the agent (the default)
  agent decrypt --key <recovery key> <file>              write a backup file decrypted to stdout, a gzip tar or dump
  agent snapshots --key <recovery key> --repo <folder>   list the share snapshots in a copy of a repository folder
  agent restore-share --key <recovery key> --repo <folder> --to <empty folder> [--snapshot <name>] [--path <file or folder>]
                                                         restore a share snapshot from a copy of a repository folder, the newest by default
  agent version

Environment:
  AGENT_STATE        state file (default /etc/rabbithop/agent.json as root, ./data/agent.json otherwise)
  STACKS_DIR         where new stacks are written (default /opt/rabbithop/stacks as root, ./data/stacks otherwise)
  CONTAINER_SOCKET   Docker or Podman socket (default: first of ${socketCandidates().join(", ")})`;

async function runtimeClient(): Promise<RuntimeClient> {
	for (let attempt = 0; ; attempt++) {
		const socket = findSocket();
		if (socket) {
			const client = new RuntimeClient(socket);
			try {
				await client.connect();
				log.info(`Using ${client.runtime} at ${socket}`);
				return client;
			} catch (err) {
				log.warn(`${socket} did not answer: ${(err as Error).message}`);
			}
		} else if (attempt === 0) {
			log.warn(`No Docker or Podman socket found. Looked at ${socketCandidates().join(", ")}`);
		}
		await Bun.sleep(10_000);
	}
}

async function run(): Promise<void> {
	const state = readState();
	if (state === null) {
		log.error(`Not enrolled. Run "agent enroll --url <controller> --token <token>" first. State file: ${statePath()}`);
		process.exit(2);
	}
	const runtime = await runtimeClient();
	let session: AgentSession | null = null;
	let stopping = false;
	const buffer = new SampleBuffer();
	const collector = new Collector(
		runtime,
		(sample) => {
			if (!session?.offerSample(sample)) buffer.push(sample);
		},
		(disk) => session?.offerDisk(disk),
		log,
	);
	collector.start();
	const raid = new RaidManager();
	const shares = new ShareManager();
	/** Deleted files in recycle bins expire; checked a few minutes after start and then every 6 hours. */
	const emptyBins = () => void shares.emptyRecycleBins(log.warn).catch((err: Error) => log.warn(`Emptying recycle bins failed: ${err.message}`));
	setTimeout(emptyBins, 5 * 60_000).unref?.();
	setInterval(emptyBins, 6 * 3_600_000).unref?.();
	const files = new FileBrowser((path) => shares.servedFolder(path));
	const ups = new UpsMonitor(join(dirname(statePath()), "ups.json"), (report) => session?.offerUps(report), log.warn);
	ups.start();
	const spindown = new Spindown(join(dirname(statePath()), "spindown.json"));
	const checks = new CheckHistory(join(dirname(statePath()), "raid-checks.json"));
	const storage = new StorageMonitor(
		(report) => {
			void spindown.apply(report.ata ?? [], log.warn);
			session?.offerStorage(report);
		},
		log.warn,
		(options) => readStorage(undefined, undefined, { ...options, management: () => raid.status(), checks }),
	);
	storage.start();
	const stacks = new StackService(
		runtime.socket,
		defaultStacksDir(),
		(project) => runtime.projectLabels(project),
		undefined,
		(project) => runtime.projectStatus(project),
	);
	log.info(`Stacks are kept in ${stacks.stacksDir}`);
	const firewall = new Firewall(runCommand, join(dirname(statePath()), "firewall.json"));
	firewall.onEvent = (event, detail) => {
		log.warn(`Firewall: ${detail}`);
		session?.firewallEvent(event, detail);
	};
	await firewall.start().catch((err: Error) => log.error(`Restoring the firewall failed: ${err.message}`));
	setInterval(() => void firewall.ensure().catch(() => {}), 60_000);
	const system = new SystemPackages();
	const checkSystem = () =>
		void system
			.check(false)
			.then((report) => session?.offerSystem(report))
			.catch((err: Error) => log.warn(`Package check failed: ${err.message}`));
	setTimeout(checkSystem, 20_000);
	setInterval(checkSystem, SYSTEM_CHECK_MS);
	const stop = () => {
		stopping = true;
		collector.stop();
		storage.stop();
		ups.stop();
		session?.close();
		setTimeout(() => process.exit(0), 1000).unref();
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

	for (let attempt = 0; !stopping;) {
		const started = Date.now();
		session = new AgentSession(
			state,
			runtime,
			log,
			{ buffer, lastDisk: () => collector.lastDisk },
			stacks,
			firewall,
			undefined,
			() => storage.last,
			system,
			raid,
			() => storage.refresh(),
			shares,
			spindown,
			ups,
			files,
		);
		await session.run();
		if (stopping) break;
		attempt = Date.now() - started > 60_000 ? 0 : attempt + 1;
		const wait = backoff(attempt);
		log.info(`Disconnected, retrying in ${Math.round(wait / 1000)} s`);
		await Bun.sleep(wait);
	}
}

const args = Bun.argv.slice(2);
const keyOption = args.indexOf("--key");
if (keyOption >= 0 && /^[-_A-Za-z0-9]{43}$/.test(args[keyOption + 1] ?? "")) args.splice(keyOption, 2, `--key=${args[keyOption + 1]}`);
const { positionals, values } = parseArgs({
	args,
	allowPositionals: true,
	options: {
		url: { type: "string" },
		token: { type: "string" },
		key: { type: "string" },
		repo: { type: "string" },
		to: { type: "string" },
		snapshot: { type: "string" },
		path: { type: "string" },
		help: { type: "boolean", short: "h" },
	},
});
const command = positionals[0] ?? "run";

if (values.help || command === "help") {
	console.log(USAGE);
} else if (command === "version") {
	console.log(VERSION);
} else if (command === "enroll") {
	if (!values.url || !values.token) {
		console.error(USAGE);
		process.exit(2);
	}
	const state = await enroll(values.url, values.token, hostname());
	writeState(state);
	log.info(`Enrolled as host ${state.hostId}. State saved to ${statePath()}`);
} else if (command === "decrypt") {
	const file = positionals[1];
	if (!values.key || !file) {
		console.error(USAGE);
		process.exit(2);
	}
	const { decryptStream } = await import("./backup/crypto.ts");
	try {
		await Bun.write(Bun.stdout, new Response(Bun.file(file).stream().pipeThrough(decryptStream(values.key))));
	} catch (err) {
		console.error(`[agent] ${(err as Error).message}`);
		process.exit(1);
	}
} else if (command === "snapshots" || command === "restore-share") {
	if (!values.key || !values.repo || (command === "restore-share" && !values.to)) {
		console.error(USAGE);
		process.exit(2);
	}
	const { FileStore } = await import("./backup/stores.ts");
	const { describeSnapshots, listSnapshots, restoreFolder } = await import("./backup/repo.ts");
	const { resolve } = await import("node:path");
	const { bytes } = await import("../shared/units.ts");
	// The repository folder is read as it is, for example after copying it down from S3 with rclone or the aws command.
	const store = new FileStore(resolve(values.repo));
	try {
		if (command === "snapshots") {
			for (const s of await describeSnapshots(store, values.key, ""))
				console.log(`${s.name}  ${s.header.created}  ${s.header.share}  ${s.trailer.files} file(s), ${bytes(s.trailer.bytes)}`);
		} else {
			const snapshot = values.snapshot ?? (await listSnapshots(store, "")).at(-1);
			if (!snapshot) throw new Error(`No snapshot found in ${values.repo}/snapshots.`);
			await restoreFolder(
				{
					destination: { kind: "local", path: resolve(values.repo) },
					key: values.key,
					repo: "",
					snapshot,
					path: values.path ?? "",
					target: resolve(values.to!),
				},
				(text) => process.stdout.write(text),
				async () => store,
			);
		}
	} catch (err) {
		console.error(`[agent] ${(err as Error).message}`);
		process.exit(1);
	}
} else if (command === "run") {
	await run();
} else {
	console.error(USAGE);
	process.exit(2);
}
