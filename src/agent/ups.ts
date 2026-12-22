import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { readNut, type NutSource } from "../shared/nut.ts";
import { powerConfigOf, SHUTDOWN_GRACE_SECONDS, shutdownReason, upsReading, type PowerConfig, type PowerState } from "../shared/ups.ts";
import { execCommand, type SystemExec } from "./system.ts";

const POLL_MS = 5000;
/** A report goes out at least this often, and at once when the power state changes. */
const REPORT_MS = 60_000;

export interface UpsOptions {
	read?: (source: NutSource) => Promise<Map<string, string>>;
	now?: () => number;
	/** Turns the host off. */
	poweroff?: () => Promise<void>;
}

/** Turns the host off the way systemd does it, so services and containers stop cleanly. */
export async function poweroff(exec: SystemExec = execCommand): Promise<void> {
	const result = await exec(["systemctl", "poweroff"], { timeoutMs: 30_000 });
	if (result.code === 0) return;
	const fallback = await exec(["shutdown", "-h", "now"], { timeoutMs: 30_000 });
	if (fallback.code !== 0) throw new Error(`Could not shut down: ${result.output || fallback.output}`);
}

/**
 * Watches the UPS that powers this host, straight from its NUT server, so it works while the controller is down. At
 * the shutdown point, twice in a row, it waits half a minute for the power to come back, then turns the host off.
 */
export class UpsMonitor {
	last: PowerState | null = null;
	private config: PowerConfig | null | undefined;
	private strikes = 0;
	private onBatterySince: number | null = null;
	private shutdownAt: number | null = null;
	private poweringOff = false;
	private sentAt = 0;
	private sentKey = "";
	private timer: ReturnType<typeof setInterval> | null = null;
	private busy = false;
	private readonly read: (source: NutSource) => Promise<Map<string, string>>;
	private readonly now: () => number;
	private readonly off: () => Promise<void>;

	constructor(
		private readonly file: string,
		private readonly onReport: (state: PowerState | null) => void,
		private readonly warn: (message: string) => void,
		options: UpsOptions = {},
	) {
		this.read = options.read ?? ((source) => readNut(source));
		this.now = options.now ?? Date.now;
		this.off = options.poweroff ?? (() => poweroff());
	}

	start(): void {
		this.timer ??= setInterval(() => void this.poll(), POLL_MS);
		void this.poll();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	private async load(): Promise<PowerConfig | null> {
		if (this.config !== undefined) return this.config;
		try {
			this.config = powerConfigOf(JSON.parse(await readFile(this.file, "utf8")));
		} catch {
			this.config = null;
		}
		return this.config;
	}

	/** Saves which UPS powers this host and when to shut down. Null stops watching. */
	async configure(config: PowerConfig | null): Promise<void> {
		if (config === null) await rm(this.file, { force: true });
		else {
			await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
			// The NUT password is in here, so only root reads it.
			await writeFile(this.file, `${JSON.stringify(config)}\n`, { mode: 0o600 });
		}
		this.config = config;
		this.strikes = 0;
		this.shutdownAt = null;
		this.sentKey = "";
		await this.poll();
	}

	async poll(): Promise<PowerState | null> {
		if (this.busy || this.poweringOff) return this.last;
		this.busy = true;
		try {
			const config = await this.load();
			if (!config) {
				this.last = null;
				this.onBatterySince = null;
				this.send(null);
				return null;
			}
			let state: PowerState;
			try {
				const reading = upsReading(await this.read(config.source));
				const now = this.now();
				if (reading.onBattery || reading.forcedShutdown) this.onBatterySince ??= now;
				else this.onBatterySince = null;
				const reason = shutdownReason(reading, config.policy, this.onBatterySince, now);
				// Two readings in a row, so one odd value does not turn the host off. A forced shutdown counts at once.
				this.strikes = reason === null ? 0 : reading.forcedShutdown ? 2 : this.strikes + 1;
				if (this.strikes >= 2 && this.shutdownAt === null) {
					this.shutdownAt = now + SHUTDOWN_GRACE_SECONDS * 1000;
					this.warn(`UPS ${config.label}: ${reason}. This host turns off in ${SHUTDOWN_GRACE_SECONDS} s unless the power comes back.`);
				} else if (this.shutdownAt !== null && reason === null) {
					this.warn(`UPS ${config.label}: power is back, so this host stays on.`);
					this.shutdownAt = null;
				}
				state = { label: config.label, reading, error: null, takenAt: now, onBatterySince: this.onBatterySince, shutdownAt: this.shutdownAt };
			} catch (err) {
				// The countdown goes on without readings: the network may have gone down with the power.
				state = {
					label: config.label,
					reading: this.last?.reading ?? null,
					error: (err as Error).message,
					takenAt: this.now(),
					onBatterySince: this.onBatterySince,
					shutdownAt: this.shutdownAt,
				};
			}
			this.last = state;
			this.send(state);
			if (this.shutdownAt !== null && this.now() >= this.shutdownAt) {
				this.poweringOff = true;
				this.warn(`UPS ${config.label}: shutting down now.`);
				await this.off().catch((err: Error) => {
					this.poweringOff = false;
					this.warn(err.message);
				});
			}
			return state;
		} finally {
			this.busy = false;
		}
	}

	/** Reports when the power state changes, and once a minute besides. */
	private send(state: PowerState | null): void {
		const r = state?.reading;
		const key = state === null ? "none" : [r?.onBattery, r?.lowBattery, r?.forcedShutdown, state.shutdownAt, state.error].join("|");
		const now = this.now();
		if (key === this.sentKey && now - this.sentAt < REPORT_MS) return;
		this.sentKey = key;
		this.sentAt = now;
		this.onReport(state);
	}
}
