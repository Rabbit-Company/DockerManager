import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node, type Pair, type YAMLMap } from "yaml";
import { below, resolvePath } from "./paths.ts";

export interface Issue {
	severity: "error" | "warning";
	message: string;
	line: number;
	/** Character offsets in the source, for the editor's underline. */
	from: number;
	to: number;
}

const TOP_LEVEL = new Set(["version", "name", "services", "networks", "volumes", "configs", "secrets", "include", "models"]);
const SERVICE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const MAX_LENGTH = 256 * 1024;

export const COMPOSE_TEMPLATE = `services:
  app:
    image: nginx:1.27
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
`;

export function checkStackName(value: string): { ok: true; value: string } | { ok: false; error: string } {
	const name = value.trim().toLowerCase();
	if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(name))
		return { ok: false, error: "Use 1 to 63 lowercase letters, digits, dashes or underscores, starting with a letter or digit." };
	return { ok: true, value: name };
}

function keyOf(pair: Pair): string | null {
	return isScalar(pair.key) ? String(pair.key.value) : null;
}

function mapKeys(node: unknown): Set<string> {
	const out = new Set<string>();
	if (isMap(node))
		for (const pair of node.items) {
			const key = keyOf(pair);
			if (key !== null) out.add(key);
		}
	return out;
}

/** A volume source that is a name rather than a path, so it must be declared under volumes. */
function namedVolume(source: string): boolean {
	return source.length > 0 && !/^[./~$]/.test(source) && !source.includes("/") && !/^[A-Za-z]:\\/.test(source);
}

/**
 * Fast checks for the editor and for saving: valid YAML, a services map, and
 * references that point to something. The host runs `compose config` before
 * every deploy, which is the full check.
 */
export function checkCompose(source: string): Issue[] {
	const issues: Issue[] = [];
	const lines = new LineCounter();
	if (source.length > MAX_LENGTH) return [{ severity: "error", message: "The file is larger than 256 KB.", line: 1, from: 0, to: 0 }];
	const doc: Document = parseDocument(source, { lineCounter: lines, prettyErrors: false, uniqueKeys: true });
	const at = (node: Node | null | undefined, severity: Issue["severity"], message: string) => {
		const range = node?.range ?? [0, 0];
		issues.push({ severity, message, line: lines.linePos(range[0]).line, from: range[0], to: Math.max(range[0], range[1]) });
	};
	for (const e of doc.errors)
		issues.push({ severity: "error", message: e.message.split("\n")[0]!, line: lines.linePos(e.pos[0]).line, from: e.pos[0], to: e.pos[1] });
	for (const w of doc.warnings)
		issues.push({ severity: "warning", message: w.message.split("\n")[0]!, line: lines.linePos(w.pos[0]).line, from: w.pos[0], to: w.pos[1] });
	if (issues.some((i) => i.severity === "error")) return issues;

	const root = doc.contents;
	if (!isMap(root)) {
		at(root as Node, "error", "A compose file is a map with a services key at the top.");
		return issues;
	}
	for (const pair of root.items) {
		const key = keyOf(pair);
		if (key !== null && !TOP_LEVEL.has(key) && !key.startsWith("x-"))
			at(pair.key as Node, "warning", `Unknown top level key "${key}". Compose ignores it or refuses the file.`);
		if (key === "version") at(pair.key as Node, "warning", "The version key is obsolete and can be removed.");
	}
	const services = root.get("services", true) as Node | undefined;
	if (!isMap(services) || services.items.length === 0) {
		at(services ?? (root as Node), "error", "Add at least one service under services.");
		return issues;
	}
	const declaredVolumes = mapKeys(root.get("volumes", true));
	const declaredNetworks = mapKeys(root.get("networks", true));
	const serviceNames = mapKeys(services);

	for (const pair of (services as YAMLMap).items) {
		const name = keyOf(pair);
		if (name === null) continue;
		if (!SERVICE_NAME.test(name)) at(pair.key as Node, "error", `"${name}" is not a valid service name.`);
		const service = pair.value as Node;
		if (!isMap(service)) {
			at(service ?? (pair.key as Node), "error", `Service "${name}" must be a map.`);
			continue;
		}
		const keys = mapKeys(service);
		if (!keys.has("image") && !keys.has("build") && !keys.has("extends")) at(pair.key as Node, "error", `Service "${name}" needs an image or a build section.`);

		const volumes = service.get("volumes", true);
		if (isSeq(volumes)) {
			for (const item of volumes.items) {
				let source: string | null = null;
				if (isScalar(item) && typeof item.value === "string") source = item.value.split(":")[0] ?? null;
				else if (isMap(item) && item.get("type") === "volume" && typeof item.get("source") === "string") source = item.get("source") as string;
				if (source !== null && namedVolume(source) && !declaredVolumes.has(source)) {
					at(item as Node, "error", `Volume "${source}" is used here but not declared under the top level volumes key.`);
				}
			}
		}

		const networks = service.get("networks", true);
		const used = isSeq(networks) ? networks.items.map((n) => (isScalar(n) ? String(n.value) : "")) : [...mapKeys(networks)];
		for (const network of used) {
			if (network && network !== "default" && !declaredNetworks.has(network))
				at(networks as Node, "error", `Network "${network}" is used here but not declared under the top level networks key.`);
		}

		const depends = service.get("depends_on", true);
		const needs = isSeq(depends) ? depends.items.map((n) => (isScalar(n) ? String(n.value) : "")) : [...mapKeys(depends)];
		for (const other of needs) {
			if (other && !serviceNames.has(other)) at(depends as Node, "error", `Service "${name}" depends on "${other}", which does not exist.`);
		}

		const ports = service.get("ports", true);
		if (isSeq(ports)) {
			for (const item of ports.items) {
				if (
					isScalar(item) &&
					typeof item.value === "string" &&
					!/^(\[?[0-9a-fA-F.:]*\]?:)?(\d+(-\d+)?:)?\d+(-\d+)?(\/(tcp|udp|sctp))?$/.test(item.value) &&
					!item.value.includes("$")
				) {
					at(item as Node, "error", `"${item.value}" is not a port mapping. Use "8080:80", "127.0.0.1:8080:80" or "80".`);
				}
			}
		}
	}
	return issues.sort((a, b) => a.from - b.from);
}

export function hasErrors(issues: Issue[]): boolean {
	return issues.some((i) => i.severity === "error");
}

export interface EnvLine {
	key: string;
	value: string;
}

/** Reads a .env file as compose does: KEY=value lines, comments and blank lines skipped. */
export function parseEnv(source: string): { entries: EnvLine[]; errors: { line: number; message: string }[] } {
	const entries: EnvLine[] = [];
	const errors: { line: number; message: string }[] = [];
	source.split("\n").forEach((raw, i) => {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) return;
		const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/.exec(line);
		if (!match) {
			errors.push({ line: i + 1, message: `Line ${i + 1} is not KEY=value.` });
			return;
		}
		entries.push({ key: match[1]!, value: match[2]!.trim() });
	});
	return { entries, errors };
}

/** Which keys a change of the .env file added, removed or changed. Values stay out of it. */
export function envChanges(before: string, after: string): { added: string[]; removed: string[]; changed: string[] } {
	const a = new Map(parseEnv(before).entries.map((e) => [e.key, e.value]));
	const b = new Map(parseEnv(after).entries.map((e) => [e.key, e.value]));
	return {
		added: [...b.keys()].filter((k) => !a.has(k)),
		removed: [...a.keys()].filter((k) => !b.has(k)),
		changed: [...b.keys()].filter((k) => a.has(k) && a.get(k) !== b.get(k)),
	};
}

/**
 * Other compose files this one pulls in through include or extends. Their own paths are not rewritten when a stack
 * moves to another host, so a transfer refuses them. Returns one reason per file, or an empty list.
 */
export function otherComposeFiles(source: string): string[] {
	const doc = parseDocument(source, { prettyErrors: false });
	const root = doc.contents;
	if (doc.errors.length > 0 || !isMap(root)) return ["The compose file could not be read."];
	const found: string[] = [];
	if (root.has("include")) found.push("It includes other compose files.");
	const services = root.get("services", true);
	if (isMap(services))
		for (const pair of services.items) {
			const extend = isMap(pair.value) ? pair.value.get("extends", true) : null;
			if (isMap(extend) && extend.has("file")) found.push(`Service "${keyOf(pair)}" extends a service from another file.`);
		}
	return found;
}

/**
 * Rewrites the local paths a compose file reads for another host: bind mounts, env and label files, build contexts,
 * config and secret files, included and extended files. A path inside the stack folder becomes relative, so it follows
 * the stack to its new folder. A path outside it becomes what `place` says, or stays where it is. Paths that hold a
 * variable or `~` are left as they are. Comments and layout are kept; the text comes back unchanged when nothing moved.
 */
export function relocateLocalPaths(source: string, directory: string, place: (path: string) => string | null): string {
	const doc = parseDocument(source, { prettyErrors: false });
	const root = doc.contents;
	if (doc.errors.length > 0 || !isMap(root)) return source;
	let changed = false;
	const move = (raw: string): string | null => {
		if (!raw.startsWith("/") && !raw.startsWith(".")) return null;
		const absolute = resolvePath(directory, raw);
		const inner = below(directory, absolute);
		if (inner !== null) return raw.startsWith("/") ? (inner === "" ? "." : `./${inner}`) : null;
		const target = place(absolute) ?? absolute;
		return raw.startsWith("/") && target === absolute ? null : target;
	};
	const edit = (node: unknown, change: (value: string) => string | null = move) => {
		if (!isScalar(node) || typeof node.value !== "string") return;
		const next = change(node.value);
		if (next !== null && next !== node.value) {
			node.value = next;
			changed = true;
		}
	};
	/** A path, a list of paths, or a list of maps with the path under `key`. */
	const paths = (node: unknown, key = "path") => {
		for (const item of isSeq(node) ? node.items : [node]) {
			if (isMap(item)) {
				const inner = item.get(key, true);
				if (isSeq(inner)) for (const each of inner.items) edit(each);
				else edit(inner);
			} else edit(item);
		}
	};
	paths(root.get("include", true));
	for (const section of ["configs", "secrets"]) {
		const entries = root.get(section, true);
		if (isMap(entries)) for (const pair of entries.items) if (isMap(pair.value)) edit(pair.value.get("file", true));
	}
	const services = root.get("services", true);
	if (isMap(services))
		for (const pair of services.items) {
			const service = pair.value;
			if (!isMap(service)) continue;
			const volumes = service.get("volumes", true);
			if (isSeq(volumes))
				for (const item of volumes.items) {
					if (isMap(item)) {
						if (item.get("type") === "bind") edit(item.get("source", true));
					} else
						edit(item, (value) => {
							const from = value.split(":")[0]!;
							const next = move(from);
							return next === null ? null : `${next}${value.slice(from.length)}`;
						});
				}
			paths(service.get("env_file", true));
			paths(service.get("label_file", true));
			const build = service.get("build", true);
			if (isMap(build)) edit(build.get("context", true));
			else edit(build);
			const extend = service.get("extends", true);
			if (isMap(extend)) edit(extend.get("file", true));
		}
	return changed ? doc.toString({ lineWidth: 0 }) : source;
}

/** Services whose restart policy is `always`. Docker starts those again after a reboot even when they were stopped. */
export function alwaysRestartServices(source: string): string[] {
	const root = parseDocument(source, { prettyErrors: false }).contents;
	const services = isMap(root) ? root.get("services", true) : null;
	if (!isMap(services)) return [];
	return services.items.flatMap((pair) => {
		const name = keyOf(pair);
		return name !== null && isMap(pair.value) && pair.value.get("restart") === "always" ? [name] : [];
	});
}

/** The names of the services in a compose file, in the order they appear. */
export function serviceNames(source: string): string[] {
	const root = parseDocument(source, { prettyErrors: false }).contents;
	const services = isMap(root) ? root.get("services", true) : null;
	if (!isMap(services)) return [];
	return services.items.flatMap((pair) => {
		const name = keyOf(pair);
		return name !== null ? [name] : [];
	});
}

/** The .env file with every value hidden and keys, comments and layout kept, for accounts that may only look. */
export function maskEnv(source: string): string {
	return source
		.split("\n")
		.map((line) => line.replace(/^(\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=)(.*\S.*)$/, (_all, key: string) => `${key}********`))
		.join("\n");
}
