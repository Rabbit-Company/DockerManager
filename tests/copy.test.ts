import { describe, expect, test } from "bun:test";
import { copyText } from "../src/web/copy.ts";

/** Just enough of a document for the fallback: a textarea, a body and execCommand. */
function fakeDocument(execResult: boolean | "throw") {
	const log: string[] = [];
	const area = {
		value: "",
		style: {} as Record<string, string>,
		setAttribute: () => {},
		focus: () => log.push("focus"),
		select: () => log.push("select"),
		remove: () => log.push("remove"),
	};
	const doc = {
		activeElement: { focus: () => log.push("refocus") },
		body: { append: () => log.push("append") },
		createElement: () => area,
		execCommand: (command: string) => {
			log.push(`exec ${command} ${area.value}`);
			if (execResult === "throw") throw new Error("not allowed");
			return execResult;
		},
	};
	return { doc: doc as unknown as Document, log };
}

describe("copy buttons", () => {
	test("use the Clipboard API on HTTPS", async () => {
		const written: string[] = [];
		const { doc, log } = fakeDocument(true);
		expect(await copyText("mount -a", { secure: true, clipboard: { writeText: async (t) => void written.push(t) }, document: doc })).toBe(true);
		expect(written).toEqual(["mount -a"]);
		expect(log).toEqual([]);
	});

	test("fall back to a hidden text field on plain HTTP", async () => {
		const { doc, log } = fakeDocument(true);
		expect(await copyText("mount -a", { secure: false, clipboard: undefined, document: doc })).toBe(true);
		expect(log).toEqual(["append", "focus", "select", "exec copy mount -a", "remove", "refocus"]);
	});

	test("fall back when the Clipboard API refuses, and report when nothing works", async () => {
		const refusing = { writeText: async () => Promise.reject(new Error("denied")) };
		expect(await copyText("x", { secure: true, clipboard: refusing, document: fakeDocument(true).doc })).toBe(true);
		expect(await copyText("x", { secure: false, clipboard: undefined, document: fakeDocument(false).doc })).toBe(false);
		const throwing = fakeDocument("throw");
		expect(await copyText("x", { secure: false, clipboard: undefined, document: throwing.doc })).toBe(false);
		expect(throwing.log).toContain("remove");
	});
});
