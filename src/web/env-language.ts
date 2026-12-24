import { StreamLanguage } from "@codemirror/language";
import { tags } from "@lezer/highlight";

/**
 * Highlighting for .env files, read the way Docker Compose reads them: KEY=value lines, optionally after export,
 * # comments, quoted values, an inline comment after a space in an unquoted value, and ${VAR} or $VAR inside
 * unquoted and double quoted values. Lines that are not KEY=value get no colour; the linter marks them.
 */

export type EnvTokenType = "comment" | "keyword" | "key" | "punct" | "string" | "number" | "bool" | "variable";

export interface EnvToken {
	from: number;
	to: number;
	type: EnvTokenType;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*/;
const VARIABLE = /\$\{[^}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*/g;

/** Strings with the variables inside them picked out. */
function withVariables(line: string, from: number, to: number, out: EnvToken[]): void {
	let at = from;
	for (const m of line.slice(from, to).matchAll(VARIABLE)) {
		const start = from + m.index!;
		if (start > at) out.push({ from: at, to: start, type: "string" });
		out.push({ from: start, to: start + m[0].length, type: "variable" });
		at = start + m[0].length;
	}
	if (to > at) out.push({ from: at, to, type: "string" });
}

/** An inline comment: a # after a space, up to the end of the line. */
function trailingComment(line: string, from: number, out: EnvToken[]): void {
	const m = /\s#/.exec(line.slice(from));
	if (m) out.push({ from: from + m.index + 1, to: line.length, type: "comment" });
}

export function envLineTokens(line: string): EnvToken[] {
	const out: EnvToken[] = [];
	let i = line.length - line.trimStart().length;
	if (i === line.length) return out;
	if (line[i] === "#") return [{ from: i, to: line.length, type: "comment" }];
	const exported = /^export\s+/.exec(line.slice(i));
	if (exported) {
		out.push({ from: i, to: i + 6, type: "keyword" });
		i += exported[0].length;
	}
	const key = KEY.exec(line.slice(i));
	if (!key) return [];
	const keyEnd = i + key[0].length;
	const eq = keyEnd + (line.slice(keyEnd).length - line.slice(keyEnd).trimStart().length);
	if (line[eq] !== "=") return [];
	out.push({ from: i, to: keyEnd, type: "key" }, { from: eq, to: eq + 1, type: "punct" });

	let v = eq + 1;
	while (v < line.length && (line[v] === " " || line[v] === "\t")) v++;
	if (v >= line.length) return out;
	const quote = line[v];
	if (quote === '"' || quote === "'") {
		// The closing quote, skipping \" inside double quotes.
		let end = v + 1;
		while (end < line.length && line[end] !== quote) end += quote === '"' && line[end] === "\\" ? 2 : 1;
		const close = Math.min(end + 1, line.length);
		if (quote === '"') withVariables(line, v, close, out);
		else out.push({ from: v, to: close, type: "string" });
		trailingComment(line, close, out);
		return out;
	}
	const comment = /\s#/.exec(line.slice(v));
	const valueEnd = comment ? v + comment.index : line.length;
	const value = line.slice(v, valueEnd).trimEnd();
	const end = v + value.length;
	if (/^-?\d+(\.\d+)?$/.test(value)) out.push({ from: v, to: end, type: "number" });
	else if (/^(true|false|yes|no|on|off)$/i.test(value)) out.push({ from: v, to: end, type: "bool" });
	else withVariables(line, v, end, out);
	if (comment) out.push({ from: valueEnd + 1, to: line.length, type: "comment" });
	return out;
}

/** The tokens of the line in hand, given out one at a time as CodeMirror asks for them. */
export const envLanguage = StreamLanguage.define<{ tokens: EnvToken[] }>({
	name: "env",
	startState: () => ({ tokens: [] }),
	copyState: (state) => ({ tokens: state.tokens }),
	token(stream, state) {
		if (stream.sol()) state.tokens = envLineTokens(stream.string);
		const next = state.tokens.find((t) => t.to > stream.pos);
		if (!next) {
			stream.skipToEnd();
			return null;
		}
		if (next.from > stream.pos) {
			stream.pos = next.from;
			return null;
		}
		stream.pos = next.to;
		return `env_${next.type}`;
	},
	// Prefixed names: CodeMirror reads old names such as "variable" from its own table before this one.
	tokenTable: {
		env_comment: tags.lineComment,
		env_keyword: tags.keyword,
		env_key: tags.propertyName,
		env_punct: tags.separator,
		env_string: tags.string,
		env_number: tags.number,
		env_bool: tags.bool,
		env_variable: tags.special(tags.variableName),
	},
	languageData: { commentTokens: { line: "#" } },
});
