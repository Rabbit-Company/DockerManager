/** One entry of a folder in the file browser. */
export interface FileEntry {
	name: string;
	kind: "dir" | "file" | "link" | "other";
	/** Bytes, for files. */
	size: number | null;
	modifiedMs: number;
}

export interface FileList {
	entries: FileEntry[];
	/** The folder holds more entries than are shown. */
	truncated: boolean;
	/** Deleted files go to the share's recycle bin. */
	recycle: boolean;
}

/** Bytes per piece of a download or upload. Base64 makes them a third larger on the agent's connection. */
export const MAX_CHUNK_BYTES = 1024 * 1024;

/** Largest upload, in bytes. */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024 * 1024;

export function fileNameProblem(name: string): string | null {
	if (name === "" || name === "." || name === "..") return "Give it a name.";
	if (name.includes("/") || name.includes("\0")) return "A name cannot contain / .";
	if (Buffer.byteLength(name) > 255) return "That name is too long.";
	if (name.startsWith(".dm-upload-")) return "That name is reserved.";
	return null;
}

/** A path inside a share, as its parts. Throws on .. and the like, so it never leaves the share. */
export function splitPath(path: string): string[] {
	if (path.length > 4096 || path.includes("\0")) throw new Error("That path is not valid.");
	const parts = path.split("/").filter((p) => p !== "");
	if (parts.some((p) => p === "." || p === "..")) throw new Error("That path is not valid.");
	return parts;
}
