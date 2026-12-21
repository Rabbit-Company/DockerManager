/**
 * Sets the version for the next release: bun run bump v0.9.0
 *
 * Changes package.json, src/shared/version.ts and the release example in the README,
 * then says what to tag. It refuses the current version and older ones,
 * and changes nothing when one of the places it edits no longer looks as expected.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { isOlderVersion, VERSION } from "../src/shared/version.ts";

const VERSION_PATTERN = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

interface Place {
	file: string;
	/** Finds the current version in the file. Must match exactly once. */
	pattern: (current: string) => RegExp;
	replace: (next: string) => string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const PLACES: Place[] = [
	{ file: "package.json", pattern: (v) => new RegExp(`"version": "${escape(v)}"`, "g"), replace: (v) => `"version": "${v}"` },
	{
		file: "src/shared/version.ts",
		pattern: (v) => new RegExp(`export const VERSION = "${escape(v)}";`, "g"),
		replace: (v) => `export const VERSION = "${v}";`,
	},
	{
		file: "README.md",
		pattern: (v) => new RegExp(`Add \`VERSION=v${escape(v)}\` to pick a release`, "g"),
		replace: (v) => `Add \`VERSION=v${v}\` to pick a release`,
	},
];

/** The version without a leading v, or null when it is not x.y.z with an optional -suffix. */
export function parseVersion(input: string | undefined): string | null {
	return VERSION_PATTERN.exec(input?.trim() ?? "")?.[1] ?? null;
}

/** Returns the new text of every file, or throws without a partial result. */
export function bumpFiles(texts: Record<string, string>, current: string, next: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const place of PLACES) {
		const text = texts[place.file];
		if (text === undefined) throw new Error(`${place.file} is missing.`);
		const matches = text.match(place.pattern(current))?.length ?? 0;
		if (matches !== 1) throw new Error(`${place.file}: expected version ${current} once in its usual place, found it ${matches} times.`);
		out[place.file] = text.replace(place.pattern(current), place.replace(next));
	}
	return out;
}

if (import.meta.main) {
	const next = parseVersion(process.argv[2]);
	if (!next) {
		console.error("Usage: bun run bump v0.9.0");
		process.exit(1);
	}
	if (next === VERSION || isOlderVersion(next, VERSION)) {
		console.error(`Version ${next} is not newer than the current ${VERSION}.`);
		process.exit(1);
	}
	const root = new URL("../", import.meta.url);
	const texts = Object.fromEntries(PLACES.map((p) => [p.file, readFileSync(new URL(p.file, root), "utf8")]));
	let updated: Record<string, string>;
	try {
		updated = bumpFiles(texts, VERSION, next);
	} catch (err) {
		console.error(`Nothing changed. ${(err as Error).message}`);
		process.exit(1);
	}
	for (const [file, text] of Object.entries(updated)) writeFileSync(new URL(file, root), text);
	console.log(`Version ${VERSION} -> ${next}`);
	for (const file of Object.keys(updated)) console.log(`  updated ${file}`);
	console.log(`\nCommit, then publish a GitHub release with the tag v${next}.`);
}
