import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { MdArray } from "../shared/protocol.ts";

type Last = NonNullable<MdArray["lastCheck"]>;

/** Named arrays keep their name across reboots, unlike md127 numbers. */
function key(array: MdArray): string {
	return array.name ? `name:${array.name}` : `dev:${array.device}`;
}

/**
 * When each array last finished a check, and how many mismatches it found. A check
 * started here or by the distribution's monthly job counts the same: the agent sees
 * an array's sync action go from "check" to something else. Kept in a file, so it
 * survives restarts.
 */
export class CheckHistory {
	private entries = new Map<string, Last>();
	private loaded = false;

	constructor(
		private readonly file: string | null,
		private readonly now: () => number = Date.now,
	) {}

	private async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.file) return;
		try {
			const data = JSON.parse(await readFile(this.file, "utf8")) as Record<string, Last>;
			for (const [k, v] of Object.entries(data))
				if (typeof v?.at === "number") this.entries.set(k, { at: v.at, mismatches: typeof v.mismatches === "number" ? v.mismatches : null });
		} catch {}
	}

	private async save(): Promise<void> {
		if (!this.file) return;
		await mkdir(dirname(this.file), { recursive: true, mode: 0o700 }).catch(() => {});
		await writeFile(this.file, JSON.stringify(Object.fromEntries(this.entries)), { mode: 0o600 }).catch(() => {});
	}

	/** Notes checks that finished since the previous reading and adds the last check to each array. */
	async observe(before: MdArray[], now: MdArray[]): Promise<void> {
		await this.load();
		let changed = false;
		for (const array of now) {
			const was = before.find((a) => key(a) === key(array));
			if (was?.syncAction === "check" && array.syncAction !== "check") {
				this.entries.set(key(array), { at: this.now(), mismatches: array.mismatches ?? null });
				changed = true;
			}
			array.lastCheck = this.entries.get(key(array)) ?? null;
		}
		if (changed) await this.save();
	}
}
