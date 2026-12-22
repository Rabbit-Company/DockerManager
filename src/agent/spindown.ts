import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { SPINDOWN_MINUTES, type AtaDrive } from "../shared/protocol.ts";
import { execCommand, type SystemExec } from "./system.ts";

/**
 * The `hdparm -S` value for an idle time. 1 to 240 count 5 seconds each, 241 to 251 count half hours. 0 turns the
 * timer off, which is how a drive comes out of the factory.
 */
export function hdparmValue(minutes: number): number {
	if (minutes <= 0) return 0;
	if (minutes <= 20) return minutes * 12;
	return 240 + Math.min(11, Math.round(minutes / 30));
}

/** Hard drives the agent can set: spinning, on SATA or SAS, read fine. USB bridges often drop the command. */
export function spinningDrives(drives: AtaDrive[]): string[] {
	return drives.filter((d) => d.kind === "hdd" && d.smart === "ok" && /^\/dev\/sd[a-z]+$/.test(d.device)).map((d) => d.device);
}

/**
 * Sets the idle spin-down timer of the host's hard drives. The drive forgets it when it loses power, so the agent sets
 * it again after a start and on each drive it has not set yet, such as one just plugged in.
 */
export class Spindown {
	/** Null until read. `reset` is true once RabbitHop set a timer, so turning it off later clears it. */
	private saved: { minutes: number; reset: boolean } | null = null;
	private readonly done = new Set<string>();
	private busy: Promise<void> = Promise.resolve();

	constructor(
		private readonly file: string,
		private readonly exec: SystemExec = execCommand,
	) {}

	async load(): Promise<{ minutes: number; reset: boolean }> {
		if (this.saved) return this.saved;
		try {
			const raw = JSON.parse(await readFile(this.file, "utf8")) as { minutes?: unknown; reset?: unknown };
			const minutes = SPINDOWN_MINUTES.includes(raw.minutes as never) ? (raw.minutes as number) : 0;
			this.saved = { minutes, reset: raw.reset === true || minutes > 0 };
		} catch {
			this.saved = { minutes: 0, reset: false };
		}
		return this.saved;
	}

	/** Saves a new idle time. The next storage report sets it on every drive. */
	async set(minutes: number): Promise<void> {
		if (!SPINDOWN_MINUTES.includes(minutes as never)) throw new Error("That spin-down time is not one this agent knows.");
		const was = await this.load();
		if (was.minutes === minutes) return;
		const next = { minutes, reset: was.reset || minutes > 0 };
		await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
		await writeFile(this.file, `${JSON.stringify(next)}\n`, { mode: 0o600 });
		this.saved = next;
		this.done.clear();
	}

	/** Sets the timer on drives not yet set. Off with nothing set before leaves the drives alone. */
	apply(drives: AtaDrive[], warn: (message: string) => void): Promise<void> {
		this.busy = this.busy
			.then(async () => {
				const { minutes, reset } = await this.load();
				if (minutes === 0 && !reset) return;
				const value = String(hdparmValue(minutes));
				for (const device of spinningDrives(drives)) {
					if (this.done.has(device)) continue;
					this.done.add(device);
					const result = await this.exec(["hdparm", "-S", value, device], { timeoutMs: 30_000 });
					if (result.code === 127) {
						this.done.clear();
						warn("Spin-down needs hdparm. Install it on this host.");
						return;
					}
					if (result.code !== 0) warn(`hdparm could not set ${device}: ${result.output.split("\n").at(-1)}`);
				}
			})
			.catch((err: Error) => warn(`Spin-down failed: ${err.message}`));
		return this.busy;
	}
}
