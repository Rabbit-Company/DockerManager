import { readNut, type NutSource } from "../shared/nut.ts";
import { upsReading, type UpsReading } from "../shared/ups.ts";
import { listHosts } from "./db/hosts.ts";
import { addShutdown, endOutage, openOutage, recordUpsSample, rollupUpsSamples, startOutage, updateOutage, type UpsOutage } from "./db/ups-history.ts";
import { listHostPower, listUpsDevices, powerConfigFor, type UpsDevice } from "./db/ups.ts";
import type { Hub } from "./hub.ts";
import { logger } from "./lib/logger.ts";

const POLL_MS = 10_000;

export interface UpsStatus {
	id: number;
	name: string;
	reading: UpsReading | null;
	error: string | null;
	takenAt: number;
	onBatterySince: number | null;
}

/**
 * Reads every UPS for the pages and alerts, and gives each agent the UPS that powers its host. The agents read the UPS
 * themselves and shut down on their own, so a host is safe while the controller is down.
 */
export class UpsWatcher {
	private readonly status = new Map<number, UpsStatus>();
	/** Readings of the current minute per UPS, averaged into one history sample when the minute ends. */
	private readonly minute = new Map<number, { ts: number; charge: number[]; runtime: number[]; load: number[]; onBattery: boolean }>();
	/** The open outage of each UPS, once looked up. */
	private readonly outages = new Map<number, UpsOutage | null>();
	private timer: ReturnType<typeof setInterval> | null = null;
	private rollupTimer: ReturnType<typeof setInterval> | null = null;
	private stopHello: (() => void) | null = null;
	private busy = false;

	constructor(
		private readonly hub: Hub,
		/** Reads a UPS. Public so the pages check a new UPS the same way. */
		readonly read: (source: NutSource) => Promise<Map<string, string>> = (source) => readNut(source),
		private readonly now: () => number = Date.now,
	) {}

	start(): void {
		this.timer ??= setInterval(() => void this.poll(), POLL_MS);
		this.stopHello ??= this.hub.onHello((hostId) => void this.pushHost(hostId).catch(() => {}));
		const rollup = () => void rollupUpsSamples().catch((err: Error) => logger.warn(`UPS history cleanup failed: ${err.message}`));
		this.rollupTimer ??= setInterval(rollup, 3_600_000);
		rollup();
		void this.poll();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.rollupTimer) clearInterval(this.rollupTimer);
		this.timer = null;
		this.rollupTimer = null;
		this.stopHello?.();
		this.stopHello = null;
	}

	get(id: number): UpsStatus | null {
		return this.status.get(id) ?? null;
	}

	list(): UpsStatus[] {
		return [...this.status.values()];
	}

	async poll(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			const devices = await listUpsDevices();
			const ids = new Set(devices.map((d) => d.id));
			for (const map of [this.status, this.minute, this.outages]) for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
			await Promise.all(
				devices.map(async (d) => {
					const before = this.status.get(d.id);
					const now = this.now();
					let reading: UpsReading;
					try {
						reading = upsReading(await this.read(d.source));
						const since = reading.onBattery ? (before?.onBatterySince ?? now) : null;
						this.status.set(d.id, { id: d.id, name: d.name, reading, error: null, takenAt: now, onBatterySince: since });
					} catch (err) {
						this.status.set(d.id, {
							id: d.id,
							name: d.name,
							reading: before?.reading ?? null,
							error: (err as Error).message,
							takenAt: before?.takenAt ?? now,
							onBatterySince: before?.onBatterySince ?? null,
						});
						return;
					}
					await this.record(d, reading, now).catch((err: Error) => logger.warn(`UPS history of ${d.name}: ${err.message}`));
				}),
			);
		} catch (err) {
			logger.warn(`UPS check failed: ${(err as Error).message}`);
		} finally {
			this.busy = false;
		}
	}

	/** Adds a reading to the minute's sample and to the outage log. */
	private async record(d: UpsDevice, r: UpsReading, now: number): Promise<void> {
		const ts = Math.floor(now / 60_000) * 60;
		const current = this.minute.get(d.id);
		if (current && current.ts !== ts) await this.flush(d.id);
		const bucket = this.minute.get(d.id) ?? { ts, charge: [], runtime: [], load: [], onBattery: false };
		if (r.charge !== null) bucket.charge.push(r.charge);
		if (r.runtimeSeconds !== null) bucket.runtime.push(r.runtimeSeconds);
		if (r.load !== null) bucket.load.push(r.load);
		bucket.onBattery ||= r.onBattery;
		this.minute.set(d.id, bucket);

		if (!this.outages.has(d.id)) {
			// An outage left open by a controller that went down with the power ends at its last reading.
			const left = await openOutage(d.id);
			if (left && !r.onBattery) await endOutage(left.id, left.lastMs);
			this.outages.set(d.id, left && r.onBattery ? left : null);
		}
		let open = this.outages.get(d.id) ?? null;
		if (r.onBattery) {
			if (!open) {
				await startOutage(d.id, now, r.charge, r.runtimeSeconds);
				open = await openOutage(d.id);
			} else open = await updateOutage(open, now, r.charge, r.runtimeSeconds);
			if (open) {
				const names = new Map((await listHosts()).map((h) => [h.id, h.name]));
				for (const p of await listHostPower()) {
					if (p.deviceId !== d.id || !this.hub.ups(p.hostId)?.shutdownAt) continue;
					open = await addShutdown(open, names.get(p.hostId) ?? `host ${p.hostId}`);
				}
			}
			this.outages.set(d.id, open);
		} else if (open) {
			await endOutage(open.id, now);
			this.outages.set(d.id, null);
		}
	}

	/** Writes the finished minute of a UPS. */
	async flush(deviceId: number): Promise<void> {
		const b = this.minute.get(deviceId);
		if (!b) return;
		this.minute.delete(deviceId);
		const avg = (v: number[]) => (v.length === 0 ? null : v.reduce((a, x) => a + x, 0) / v.length);
		await recordUpsSample(deviceId, { ts: b.ts, charge: avg(b.charge), runtime: avg(b.runtime), load: avg(b.load), onBattery: b.onBattery });
	}

	/** Sends a host's agent the UPS that powers it, or that none does. */
	async pushHost(hostId: number): Promise<void> {
		if (!this.hub.isOnline(hostId)) return;
		const config = await powerConfigFor(hostId);
		try {
			await this.hub.request(hostId, "ups.configure", { config }, 30_000);
		} catch (err) {
			// Agents from before UPS support do not know the method, which only matters when a UPS was picked.
			if (config) throw err;
		}
	}

	/** Sends the new address or credentials to every host the UPS powers. Returns the hosts that did not take it. */
	async pushDevice(deviceId: number): Promise<number[]> {
		const hosts = (await listHostPower()).filter((p) => p.deviceId === deviceId).map((p) => p.hostId);
		const failed: number[] = [];
		await Promise.all(hosts.map((id) => this.pushHost(id).catch(() => failed.push(id))));
		return failed;
	}
}
