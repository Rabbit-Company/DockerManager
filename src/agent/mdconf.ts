import { existsSync } from "node:fs";
import { join } from "node:path";

/** The comment RabbitHop writes above each line it adds to fstab and mdadm.conf. */
export const MARKER = "# RabbitHop array";

/** Drops lines that match, with the RabbitHop comment right above each. */
export function removeLines(text: string, match: (line: string) => boolean): string {
	const lines = text.split("\n");
	const out: string[] = [];
	for (const line of lines) {
		if (line.trim() !== "" && !line.trimStart().startsWith("#") && match(line)) {
			if (out.length > 0 && out[out.length - 1]!.startsWith(MARKER)) out.pop();
			continue;
		}
		out.push(line);
	}
	return out.join("\n");
}

/** The first field of each fstab line that is not a comment. */
export function fstabMounts(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"))
		.map((line) => line.split(/\s+/)[1] ?? "");
}

/** `mdadm --detail --export` as key and value pairs. */
export function parseExport(output: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of output.split("\n")) {
		const m = /^(MD_[A-Z_]+)=(.*)$/.exec(line.trim());
		if (m) out[m[1]!] = m[2]!;
	}
	return out;
}

export function normalizeUuid(uuid: string): string {
	return uuid.toLowerCase().replace(/[^0-9a-f]/g, "");
}

/** Debian and Ubuntu keep it in /etc/mdadm, Fedora, RHEL and Arch in /etc. */
export function mdadmConfPath(etc: string): string {
	return existsSync(join(etc, "mdadm")) ? join(etc, "mdadm", "mdadm.conf") : join(etc, "mdadm.conf");
}

/** Whether mdadm.conf names the array with this UUID. */
export function inMdadmConf(text: string, uuid: string): boolean {
	const want = normalizeUuid(uuid);
	return text.split("\n").some((line) => line.trim().startsWith("ARRAY") && [...line.matchAll(/UUID=(\S+)/g)].some((m) => normalizeUuid(m[1]!) === want));
}

/** Whether fstab mounts one of these sources, such as UUID=... or /dev/md127. */
export function inFstab(text: string, sources: Set<string>): boolean {
	return text
		.split("\n")
		.map((line) => line.trim())
		.some((line) => line !== "" && !line.startsWith("#") && sources.has(line.split(/\s+/)[0] ?? ""));
}

/** `blkid -o export`: TYPE, UUID and LABEL of a device. */
export function parseBlkid(output: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of output.split("\n")) {
		const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
		if (m) out[m[1]!] = m[2]!;
	}
	return out;
}

export interface ExaminedArray {
	uuid: string;
	/** The name after the host part, such as tank for nas:tank. */
	name: string | null;
	level: string | null;
	devices: string[];
}

/** `mdadm --examine --scan --verbose`: arrays whose members are on the disks, running or not. */
export function parseExamine(output: string): ExaminedArray[] {
	const out: ExaminedArray[] = [];
	for (const line of output.split("\n")) {
		const text = line.trim();
		if (text.startsWith("ARRAY")) {
			const fields = Object.fromEntries([...text.matchAll(/(\S+?)=(\S+)/g)].map((m) => [m[1]!, m[2]!]));
			if (!fields.UUID) continue;
			out.push({ uuid: fields.UUID, name: fields.name ? fields.name.split(":").pop()! : null, level: fields.level ?? null, devices: [] });
		} else if (text.startsWith("devices=") && out.length > 0) {
			out[out.length - 1]!.devices = text
				.slice("devices=".length)
				.split(",")
				.map((d) => d.replace(/^\/dev\//, ""))
				.filter(Boolean);
		}
	}
	return out;
}
