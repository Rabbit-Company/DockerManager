import { lstat, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, normalize, resolve } from "node:path";
import { parseDocument } from "yaml";

export interface LocalReference {
	path: string;
	label: string;
	file: boolean;
}

export interface ComposeInventory {
	references: LocalReference[];
	requirements: string[];
}

const object = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const entries = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined ? [] : [value]);
const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const remote = (value: string): boolean => /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|docker-image:\/\/)/.test(value);
export const hostProvidedPath = (value: string): boolean =>
	/^\/(proc|sys|dev|run|var\/run|boot|usr|bin|sbin|lib|lib64)(\/|$)|^\/(tmp)?$|^\/tmp\/\.X11-unix|^\/var\/lib\/(docker|containers)(\/|$)|^\/etc\/(localtime|timezone|hosts|hostname|resolv\.conf)$|^\/etc$/.test(
		normalize(value),
	) || value.endsWith(".sock");

/** Local inputs read by Compose in addition to the mounted data reported by the runtime. */
export async function composeReferences(directory: string, file: string): Promise<ComposeInventory> {
	const found = new Map<string, LocalReference>();
	const visited = new Set<string>();
	const requirements = new Set<string>();
	const add = async (value: unknown, base: string, label: string): Promise<string> => {
		const raw = text(value);
		if (!raw) throw new Error(`${label} has no local path.`);
		if (remote(raw)) throw new Error(`${label} uses a remote source that cannot be included in this backup: ${raw}`);
		if (raw.includes("$") || raw.startsWith("~") || raw.includes("\0")) throw new Error(`${label} uses a path that cannot be resolved safely: ${raw}`);
		const path = isAbsolute(raw) ? resolve(raw) : resolve(base, raw);
		const info = await lstat(path).catch(() => null);
		if (!info || (!info.isFile() && !info.isDirectory())) throw new Error(`${label} is missing or is not a regular file or folder: ${path}`);
		found.set(path, { path, label, file: info.isFile() });
		return path;
	};
	const visit = async (path: string): Promise<void> => {
		if (visited.has(path)) return;
		visited.add(path);
		const source = await readFile(path, "utf8");
		const doc = parseDocument(source, { uniqueKeys: true });
		if (doc.errors.length > 0) throw new Error(`Cannot read Compose file ${path}: ${doc.errors[0]!.message}`);
		const root = object(doc.toJS());
		const base = dirname(path);
		for (const include of entries(root.include)) {
			const entry = object(include);
			const paths = typeof include === "string" ? [include] : entries(entry.path);
			if (entry.project_directory || entry.env_file) throw new Error(`Include in ${path} uses a separate project directory or env file.`);
			for (const name of paths) await visit(await add(name, base, `Included Compose file in ${path}`));
		}
		for (const section of ["configs", "secrets"] as const)
			for (const [name, value] of Object.entries(object(root[section]))) {
				const entry = object(value);
				if (entry.file !== undefined) await add(entry.file, base, `${section.slice(0, -1)} ${name}`);
				else if (entry.environment !== undefined || entry.external === true) requirements.add(`${section.slice(0, -1)} ${name} is provided outside the stack`);
			}
		for (const [name, value] of Object.entries(object(root.services))) {
			const service = object(value);
			for (const mount of entries(service.volumes)) {
				const long = object(mount);
				const raw = typeof mount === "string" ? mount.split(":")[0] : long.type === "bind" ? long.source : null;
				if (typeof raw !== "string" || !/^(\.|\/|~|\$)/.test(raw)) continue;
				if (hostProvidedPath(raw)) continue;
				await add(raw, base, `Bind mount of ${name}`);
			}
			for (const field of ["env_file", "label_file"] as const)
				for (const entry of entries(service[field])) {
					const path = typeof entry === "string" ? entry : object(entry).path;
					if (path !== undefined) {
						if (field === "env_file" && object(entry).required === false) {
							const raw = text(path);
							if (raw && !raw.includes("$") && !(await stat(resolve(base, raw)).catch(() => null))) continue;
						}
						await add(path, base, `${field} of ${name}`);
					}
				}
			const build = service.build;
			if (build !== undefined) {
				const settings = object(build);
				const context = typeof build === "string" ? build : (text(settings.context) ?? ".");
				if (!remote(context)) {
					const contextPath = await add(context, base, `Build context of ${name}`);
					if (!(await stat(contextPath)).isDirectory()) throw new Error(`Build context of ${name} is not a folder: ${contextPath}`);
					if (!settings.dockerfile_inline) {
						const dockerfile = text(settings.dockerfile) ?? "Dockerfile";
						if (!dockerfile) throw new Error(`Dockerfile of ${name} has no path.`);
						const dockerfilePath = resolve(contextPath, dockerfile);
						await stat(dockerfilePath).catch(() => {
							throw new Error(`Dockerfile of ${name} is missing: ${dockerfilePath}`);
						});
						if (!dockerfilePath.startsWith(`${contextPath}/`)) await add(dockerfilePath, base, `Dockerfile of ${name}`);
					}
				} else requirements.add(`Remote build context of ${name}: ${context}`);
				const contexts = settings.additional_contexts;
				const extras = Array.isArray(contexts)
					? contexts.map((entry) => (typeof entry === "string" ? entry.split("=").slice(1).join("=") : null))
					: Object.values(object(contexts));
				for (const extra of extras) {
					if (typeof extra !== "string" || !extra) throw new Error(`Additional build context of ${name} cannot be resolved.`);
					if (extra.startsWith("service:")) continue;
					if (!remote(extra)) await add(extra, base, `Additional build context of ${name}`);
					else requirements.add(`Remote additional build context of ${name}: ${extra}`);
				}
			}
			const extend = object(service.extends);
			if (extend.file !== undefined) await visit(await add(extend.file, base, `Extended Compose file of ${name}`));
		}
	};
	await visit(resolve(directory, file));
	return { references: [...found.values()], requirements: [...requirements] };
}
