import type { NetCheck } from "../shared/protocol.ts";
import { AgentOffline, type Hub } from "./hub.ts";
import { LiveJobs } from "./jobs.ts";
import { randomToken } from "./lib/crypto.ts";

/** What one agent reported about the controller and the internet. */
export interface HostNetwork {
	checkedAt: number;
	/** Round trip over the agent's live link, measured by the controller. */
	link: number | null;
	controller: NetCheck | null;
	internet: NetCheck[];
	/** Why the agent could not be checked at all, such as it being offline. */
	error: string | null;
}

/** The direct path from one agent to another, in the direction a transfer from the first would go. */
export interface PathResult {
	checkedAt: number;
	ok: boolean;
	address: string | null;
	ms: number | null;
	mbps: number | null;
	error: string | null;
}

export interface NetworkHost {
	id: number;
	name: string;
}

const pairKey = (from: number, to: number) => `${from}>${to}`;
/** Not a topic browsers may follow: the output names every host checked, so it is only shown through the pages. */
export const NETWORK_JOB = "netcheck";

/** Agents from before network checks answer with an unknown method. */
function explain(err: unknown): string {
	if (err instanceof AgentOffline) return "The agent is offline.";
	const message = (err as Error).message ?? String(err);
	return /Unknown method net\./.test(message) ? "Update the agent on this host to check its network." : message;
}

const roundTrip = (ms: number | null) => (ms === null ? "no answer" : `${ms} ms`);

/**
 * Checks how agents reach the controller, the internet and each other. Results are kept in memory until the next
 * check, and the page is told each time one comes in, so it fills in while the checks run.
 */
export class NetworkChecks {
	private readonly hosts = new Map<number, HostNetwork>();
	private readonly paths = new Map<string, PathResult>();
	private readonly jobs: LiveJobs;
	private running: Promise<void> | null = null;

	constructor(
		private readonly hub: Hub,
		private readonly publish: (topic: string, data: string) => void,
	) {
		this.jobs = new LiveJobs(publish);
	}

	get busy(): boolean {
		return this.running !== null;
	}

	host(id: number): HostNetwork | null {
		return this.hosts.get(id) ?? null;
	}

	path(from: number, to: number): PathResult | null {
		return this.paths.get(pairKey(from, to)) ?? null;
	}

	private changed(): void {
		this.publish("network", JSON.stringify({ type: "changed", topic: "network" }));
	}

	/**
	 * Checks the hosts given, and the paths between each of them and every other host in `all`. With one host, that
	 * is the paths to and from it; with every host, the whole grid.
	 */
	start(chosen: NetworkHost[], all: NetworkHost[]): Promise<void> {
		if (this.running) throw new Error("Network checks are already running.");
		const ids = new Set(chosen.map((host) => host.id));
		const online = all.filter((host) => this.hub.isOnline(host.id));
		const pairs: [NetworkHost, NetworkHost][] = [];
		for (const to of online) for (const from of online) if (from.id !== to.id && (ids.has(from.id) || ids.has(to.id))) pairs.push([from, to]);
		const title = chosen.length === 1 ? `Network check of ${chosen[0]!.name}` : `Network checks on ${chosen.length} hosts`;
		// The steps name every host of the run, so only accounts that see all of them find it in the activity menu.
		const involved = [...new Set([...chosen, ...online].map((host) => host.id))];
		const job = this.jobs.begin(NETWORK_JOB, { title, href: "/network", hostIds: involved, everyHost: true });
		const total = chosen.length + pairs.length;
		let done = 0;
		const step = (label: string) => job.progress({ done: ++done, total, unit: "items", label });
		this.running = (async () => {
			try {
				await Promise.all(
					chosen.map(async (host) => {
						const result = await this.checkHost(host.id);
						this.hosts.set(host.id, result);
						job.append(
							result.error
								? `${host.name}: ${result.error}\n`
								: `${host.name}: link ${roundTrip(result.link)}, controller ${result.controller?.ok ? "reached" : "not reached"}, ${result.internet.filter((check) => check.ok).length} of ${result.internet.length} internet checks passed\n`,
						);
						step(`Checked ${host.name}`);
						this.changed();
					}),
				);
				// One receiver at a time, and one sender at a time, so speed samples do not share the line.
				for (const to of online) {
					const senders = pairs.filter(([, target]) => target.id === to.id).map(([from]) => from);
					if (senders.length === 0) continue;
					const id = randomToken(12);
					const token = randomToken(32);
					let urls: string[] = [];
					let opened: string | null = null;
					try {
						const listen = await this.hub.request(to.id, "net.listen", { id, token }, 15_000);
						urls = listen.addresses.map((address) => `http://${address}:${listen.port}`);
					} catch (err) {
						opened = explain(err);
					}
					for (const from of senders) {
						const result = opened ? this.failed(opened) : await this.checkPath(from.id, id, token, urls);
						this.paths.set(pairKey(from.id, to.id), result);
						job.append(
							result.ok
								? `${from.name} to ${to.name}: ${result.address}, ${roundTrip(result.ms)}${result.mbps !== null ? `, ${result.mbps} Mbit/s` : ""}\n`
								: `${from.name} to ${to.name}: ${result.error}\n`,
						);
						step(`${from.name} to ${to.name}`);
						this.changed();
					}
					if (!opened) await this.hub.request(to.id, "net.unlisten", { id }, 15_000).catch(() => {});
				}
				job.finish(true);
			} catch (err) {
				job.append(`${explain(err)}\n`);
				job.finish(false);
			} finally {
				this.running = null;
				this.changed();
			}
		})();
		this.changed();
		return this.running;
	}

	private failed(error: string): PathResult {
		return { checkedAt: Date.now(), ok: false, address: null, ms: null, mbps: null, error };
	}

	private async checkHost(hostId: number): Promise<HostNetwork> {
		const base = { checkedAt: Date.now(), link: null, controller: null, internet: [] };
		if (!this.hub.isOnline(hostId)) return { ...base, error: "The agent is offline." };
		try {
			const trips: number[] = [];
			for (let i = 0; i < 3; i++) {
				const start = performance.now();
				await this.hub.request(hostId, "net.ping", {}, 10_000);
				trips.push(Math.round((performance.now() - start) * 10) / 10);
			}
			const [controller, internet] = await Promise.all([
				this.hub.request(hostId, "net.controller", {}, 20_000),
				this.hub.request(hostId, "net.internet", {}, 30_000),
			]);
			return { checkedAt: Date.now(), link: Math.min(...trips), controller: controller.check, internet: internet.checks, error: null };
		} catch (err) {
			return { ...base, checkedAt: Date.now(), error: explain(err) };
		}
	}

	private async checkPath(from: number, id: string, token: string, urls: string[]): Promise<PathResult> {
		try {
			const result = await this.hub.request(from, "net.probe", { id, token, urls }, 45_000);
			return {
				checkedAt: Date.now(),
				ok: result.ok,
				address: result.url ? new URL(result.url).host : null,
				ms: result.ms,
				mbps: result.mbps,
				error: result.error,
			};
		} catch (err) {
			return this.failed(explain(err));
		}
	}
}
