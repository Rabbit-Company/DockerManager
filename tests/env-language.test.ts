import { expect, test } from "bun:test";
import { parseEnv } from "../src/shared/compose.ts";
import { envLineTokens } from "../src/web/env-language.ts";

/** The tokens of a line as [text, type] pairs, easier to read than offsets. */
const read = (line: string) => envLineTokens(line).map((t) => [line.slice(t.from, t.to), t.type]);

test("keys, values and comments of .env lines", () => {
	expect(read("DB_HOST=postgres")).toEqual([
		["DB_HOST", "key"],
		["=", "punct"],
		["postgres", "string"],
	]);
	expect(read("  # the database")).toEqual([["# the database", "comment"]]);
	expect(read("export TZ = Europe/Ljubljana")).toEqual([
		["export", "keyword"],
		["TZ", "key"],
		["=", "punct"],
		["Europe/Ljubljana", "string"],
	]);
	expect(read("EMPTY=")).toEqual([
		["EMPTY", "key"],
		["=", "punct"],
	]);
});

test("numbers and switches stand out, but only as the whole value", () => {
	expect(read("PORT=8080")[2]).toEqual(["8080", "number"]);
	expect(read("RATIO=-0.5")[2]).toEqual(["-0.5", "number"]);
	expect(read("DEBUG=true")[2]).toEqual(["true", "bool"]);
	expect(read("MODE=Off")[2]).toEqual(["Off", "bool"]);
	expect(read("VERSION=8080a")[2]).toEqual(["8080a", "string"]);
});

test("variables inside unquoted and double quoted values, not single quoted", () => {
	expect(read("URL=postgres://${DB_USER}:$DB_PASS@db/app")).toEqual([
		["URL", "key"],
		["=", "punct"],
		["postgres://", "string"],
		["${DB_USER}", "variable"],
		[":", "string"],
		["$DB_PASS", "variable"],
		["@db/app", "string"],
	]);
	expect(read('GREETING="hi ${NAME:-there}"')).toEqual([
		["GREETING", "key"],
		["=", "punct"],
		['"hi ', "string"],
		["${NAME:-there}", "variable"],
		['"', "string"],
	]);
	expect(read("RAW='$NOT_A_VARIABLE'")).toEqual([
		["RAW", "key"],
		["=", "punct"],
		["'$NOT_A_VARIABLE'", "string"],
	]);
});

test("inline comments need a space before #, and quotes protect a #", () => {
	expect(read("COLOR=red # the theme")).toEqual([
		["COLOR", "key"],
		["=", "punct"],
		["red", "string"],
		["# the theme", "comment"],
	]);
	expect(read("PASSWORD=abc#123")[2]).toEqual(["abc#123", "string"]);
	expect(read('TITLE="Room #4" # note')).toEqual([
		["TITLE", "key"],
		["=", "punct"],
		['"Room #4"', "string"],
		["# note", "comment"],
	]);
	expect(read('QUOTE="say \\"hi\\"" # x').slice(2)).toEqual([
		['"say \\"hi\\""', "string"],
		["# x", "comment"],
	]);
	// An unclosed quote colours the rest of the line as the value.
	expect(read('BROKEN="no end # here').slice(2)).toEqual([['"no end # here', "string"]]);
});

test("lines that are not KEY=value get no colour, as the checker marks them", () => {
	for (const line of ["just words", "=value", "9KEY=x", "KEY value", "export", "KEY : value"]) {
		expect(envLineTokens(line)).toEqual([]);
		expect(parseEnv(line).errors).toHaveLength(1);
	}
	// And every line the checker takes gets a key.
	for (const line of ["A=1", "export B=2", "  C.d-e = x", "F="]) {
		expect(parseEnv(line).errors).toHaveLength(0);
		expect(envLineTokens(line).some((t) => t.type === "key")).toBe(true);
	}
});

test("tokens never overlap and stay inside the line", () => {
	for (const line of ['A="x" # y', "export K=${V}$W # c", "B='q' z", "C=  spaced  ", '  D="${unclosed', "E=$"]) {
		let at = 0;
		for (const t of envLineTokens(line)) {
			expect(t.from).toBeGreaterThanOrEqual(at);
			expect(t.to).toBeGreaterThan(t.from);
			expect(t.to).toBeLessThanOrEqual(line.length);
			at = t.to;
		}
	}
});

test("CodeMirror gives every kind of token its own highlight", async () => {
	const { EditorState } = await import("@codemirror/state");
	const { ensureSyntaxTree } = await import("@codemirror/language");
	const { highlightTree, tagHighlighter, tags } = await import("@lezer/highlight");
	const { envLanguage } = await import("../src/web/env-language.ts");
	const doc = "# c\nexport URL=http://${HOST}:$PORT # note\nN=5\nB=true\nS='x'\n";
	const state = EditorState.create({ doc, extensions: [envLanguage] });
	const tree = ensureSyntaxTree(state, doc.length, 5000)!;
	const highlighter = tagHighlighter([
		{ tag: tags.lineComment, class: "comment" },
		{ tag: tags.keyword, class: "keyword" },
		{ tag: tags.propertyName, class: "key" },
		{ tag: tags.separator, class: "punct" },
		{ tag: tags.special(tags.variableName), class: "variable" },
		{ tag: tags.string, class: "string" },
		{ tag: tags.number, class: "number" },
		{ tag: tags.bool, class: "bool" },
	]);
	const seen: [string, string][] = [];
	highlightTree(tree, highlighter, (from, to, cls) => seen.push([doc.slice(from, to), cls]));
	expect(seen).toEqual([
		["# c", "comment"],
		["export", "keyword"],
		["URL", "key"],
		["=", "punct"],
		["http://", "string"],
		["${HOST}", "variable"],
		[":", "string"],
		["$PORT", "variable"],
		["# note", "comment"],
		["N", "key"],
		["=", "punct"],
		["5", "number"],
		["B", "key"],
		["=", "punct"],
		["true", "bool"],
		["S", "key"],
		["=", "punct"],
		["'x'", "string"],
	]);
});
