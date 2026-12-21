import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bumpFiles, parseVersion, PLACES } from "../scripts/bump.ts";
import { VERSION } from "../src/shared/version.ts";

describe("version bump", () => {
	test("reads a version with or without a leading v", () => {
		expect(parseVersion("v0.9.0")).toBe("0.9.0");
		expect(parseVersion("1.2.3")).toBe("1.2.3");
		expect(parseVersion("v1.0.0-rc.1")).toBe("1.0.0-rc.1");
		expect(parseVersion("0.9")).toBeNull();
		expect(parseVersion("latest")).toBeNull();
		expect(parseVersion(undefined)).toBeNull();
	});

	test("finds the current version once in every file of the repository", () => {
		const texts = Object.fromEntries(PLACES.map((p) => [p.file, readFileSync(new URL(`../${p.file}`, import.meta.url), "utf8")]));
		const next = bumpFiles(texts, VERSION, "99.0.0");
		expect(JSON.parse(next["package.json"]!).version).toBe("99.0.0");
		expect(next["src/shared/version.ts"]).toContain('export const VERSION = "99.0.0";');
		expect(next["README.md"]).toContain("Add `VERSION=v99.0.0` to pick a release");
		expect(next["README.md"]).toContain("Install a given release with `VERSION=v0.1.0`.");
	});

	test("changes nothing when a file no longer holds the version where expected", () => {
		const texts = { "package.json": '"version": "0.8.0"', "src/shared/version.ts": 'export const VERSION = "0.8.0";', "README.md": "no example here" };
		expect(() => bumpFiles(texts, "0.8.0", "0.9.0")).toThrow("README.md");
	});
});
