/** POSIX path helpers without node:path, so the browser bundle can use them too. */

/** Joins and cleans a path like path.posix.resolve: `.` and `..` resolved, repeated and trailing slashes dropped. */
export function resolvePath(base: string, path: string): string {
	const parts: string[] = [];
	for (const part of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/** The part of `path` below `dir`: "" for the folder itself, null when it is outside. Both must be absolute and clean. */
export function below(dir: string, path: string): string | null {
	if (path === dir) return "";
	const prefix = dir === "/" ? "/" : `${dir}/`;
	return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** An absolute, clean path other than / itself, which is safe to restore to. */
export function safeAbsolute(path: string): boolean {
	return path.startsWith("/") && path !== "/" && !path.includes("\0") && resolvePath("/", path) === path && path.length <= 4096;
}

/** Paths every host provides on its own, such as /dev, /proc or the Docker socket. A backup lists them instead of copying them. */
export function hostProvidedPath(value: string): boolean {
	const path = value.startsWith("/") ? resolvePath("/", value) : value;
	return (
		/^\/(proc|sys|dev|run|var\/run|boot|usr|bin|sbin|lib|lib64)(\/|$)|^\/(tmp)?$|^\/tmp\/\.X11-unix|^\/var\/lib\/(docker|containers)(\/|$)|^\/etc\/(localtime|timezone|hosts|hostname|resolv\.conf)$|^\/etc$/.test(
			path,
		) || value.endsWith(".sock")
	);
}
