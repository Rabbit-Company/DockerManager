import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chown, lstat, mkdir, open, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileNameProblem, MAX_CHUNK_BYTES, splitPath, type FileEntry, type FileList } from "../shared/files.ts";

/** Where a share's files are, as the share manager knows them. */
export type ShareLookup = (sharePath: string) => Promise<{ path: string; recycleDays: number | null } | null>;

/** Entries a listing shows at most, so a folder with a million files does not stall the page. */
const MAX_ENTRIES = 5000;
/** Uploads not finished after this long are left behind; their temporary files are removed on the next upload there. */
const UPLOAD_PREFIX = ".dm-upload-";

/**
 * Lists, reads and changes files inside the folders this host shares, for the controller's file browser. Every path is
 * checked twice: by name, and by resolving symbolic links, so it cannot reach outside the share. New files get the
 * owner of the share's folder, as if a share user had made them.
 */
export class FileBrowser {
	private readonly uploads = new Map<string, { file: string; final: string; size: number }>();

	constructor(private readonly lookup: ShareLookup) {}

	private async share(sharePath: string): Promise<{ root: string; real: string; recycleDays: number | null }> {
		const share = await this.lookup(sharePath);
		if (!share) throw new Error("This folder is not shared here, or its filesystem is not mounted.");
		return { root: share.path, real: await realpath(share.path), recycleDays: share.recycleDays };
	}

	/** The real path of a folder inside the share, which must exist. */
	private async folder(real: string, root: string, parts: string[]): Promise<string> {
		const resolved = await realpath(join(root, ...parts)).catch(() => {
			throw new Error("That folder does not exist.");
		});
		if (resolved !== real && !resolved.startsWith(`${real}/`)) throw new Error("That folder leads outside the share.");
		if (!(await stat(resolved)).isDirectory()) throw new Error("That is not a folder.");
		return resolved;
	}

	/** A file or folder in the share: its real parent and its own name, which is not followed if it is a link. */
	private async entry(
		sharePath: string,
		path: string,
	): Promise<{ parent: string; name: string; full: string; share: Awaited<ReturnType<FileBrowser["share"]>> }> {
		const parts = splitPath(path);
		const name = parts.pop();
		if (name === undefined) throw new Error("Pick a file or folder inside the share.");
		const share = await this.share(sharePath);
		const parent = await this.folder(share.real, share.root, parts);
		return { parent, name, full: join(parent, name), share };
	}

	private async ownerOf(real: string): Promise<{ uid: number; gid: number }> {
		const s = await stat(real);
		return { uid: s.uid, gid: s.gid };
	}

	async list(sharePath: string, path: string): Promise<FileList> {
		const share = await this.share(sharePath);
		const dir = await this.folder(share.real, share.root, splitPath(path));
		const names = (await readdir(dir)).filter((n) => !n.startsWith(UPLOAD_PREFIX));
		const entries: FileEntry[] = [];
		for (const name of names.slice(0, MAX_ENTRIES)) {
			const s = await lstat(join(dir, name)).catch(() => null);
			if (!s) continue;
			const kind = s.isDirectory() ? "dir" : s.isFile() ? "file" : s.isSymbolicLink() ? "link" : "other";
			entries.push({ name, kind, size: s.isFile() ? s.size : null, modifiedMs: Math.round(s.mtimeMs) });
		}
		entries.sort((a, b) => ((a.kind === "dir") !== (b.kind === "dir") ? (a.kind === "dir" ? -1 : 1) : a.name.localeCompare(b.name)));
		return { entries, truncated: names.length > MAX_ENTRIES, recycle: share.recycleDays !== null };
	}

	/** A piece of a file, base64. Links are not followed, so a link to /etc/shadow reads nothing. */
	async read(sharePath: string, path: string, offset: number, length: number): Promise<{ data: string; size: number; eof: boolean }> {
		if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > MAX_CHUNK_BYTES) throw new Error("Bad range.");
		const { full } = await this.entry(sharePath, path);
		const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW).catch((err: NodeJS.ErrnoException) => {
			throw new Error(err.code === "ELOOP" ? "Links cannot be downloaded." : "That file does not exist.");
		});
		try {
			const s = await handle.stat();
			if (!s.isFile()) throw new Error("Only files can be downloaded.");
			const buffer = Buffer.alloc(Math.max(0, Math.min(length, s.size - offset)));
			const { bytesRead } = buffer.length === 0 ? { bytesRead: 0 } : await handle.read(buffer, 0, buffer.length, offset);
			return { data: buffer.subarray(0, bytesRead).toString("base64"), size: s.size, eof: offset + bytesRead >= s.size };
		} finally {
			await handle.close();
		}
	}

	/**
	 * Writes an upload piece by piece into a hidden file next to the target, and gives it its name when the last piece
	 * arrives. An existing file is never replaced.
	 */
	async write(sharePath: string, path: string, upload: string, offset: number, data: string, done: boolean): Promise<{ size: number }> {
		if (!/^[a-f0-9]{32}$/.test(upload)) throw new Error("Bad upload id.");
		const bytes = Buffer.from(data, "base64");
		if (bytes.length > MAX_CHUNK_BYTES) throw new Error("That piece is too large.");
		let current = this.uploads.get(upload);
		if (!current) {
			if (offset !== 0) throw new Error("This upload was lost. Start it again.");
			const { parent, name, full, share } = await this.entry(sharePath, path);
			const problem = fileNameProblem(name);
			if (problem) throw new Error(problem);
			if (await lstat(full).catch(() => null)) throw new Error(`${name} already exists here.`);
			current = { file: join(parent, `${UPLOAD_PREFIX}${upload}`), final: full, size: 0 };
			const handle = await open(current.file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o664);
			await handle.close();
			const owner = await this.ownerOf(share.real);
			await chown(current.file, owner.uid, owner.gid).catch(() => {});
			this.uploads.set(upload, current);
		}
		if (offset !== current.size) throw new Error("Pieces of the upload arrived out of order.");
		const handle = await open(current.file, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW);
		try {
			await handle.write(bytes);
		} finally {
			await handle.close();
		}
		current.size += bytes.length;
		if (done) {
			this.uploads.delete(upload);
			if (await lstat(current.final).catch(() => null)) {
				await rm(current.file, { force: true });
				throw new Error("A file of that name appeared meanwhile.");
			}
			await rename(current.file, current.final);
		}
		return { size: current.size };
	}

	/** Drops a failed upload's hidden file. */
	async abort(upload: string): Promise<void> {
		const current = this.uploads.get(upload);
		this.uploads.delete(upload);
		if (current) await rm(current.file, { force: true });
	}

	async mkdir(sharePath: string, path: string): Promise<void> {
		const { name, full, share } = await this.entry(sharePath, path);
		const problem = fileNameProblem(name);
		if (problem) throw new Error(problem);
		await mkdir(full, { mode: 0o775 }).catch((err: NodeJS.ErrnoException) => {
			throw new Error(err.code === "EEXIST" ? `${name} already exists.` : err.message);
		});
		const owner = await this.ownerOf(share.real);
		await chown(full, owner.uid, owner.gid).catch(() => {});
	}

	/** Renames within the same folder. */
	async rename(sharePath: string, path: string, newName: string): Promise<void> {
		const problem = fileNameProblem(newName);
		if (problem) throw new Error(problem);
		const { parent, name, full } = await this.entry(sharePath, path);
		if (!(await lstat(full).catch(() => null))) throw new Error(`${name} does not exist.`);
		const target = join(parent, newName);
		if (await lstat(target).catch(() => null)) throw new Error(`${newName} already exists.`);
		await rename(full, target);
	}

	/**
	 * Deletes a file or folder. With a recycle bin it moves there instead, under .recycle/rabbithop, keeping its
	 * folders, like a delete over SMB. Inside .recycle it is gone for good.
	 */
	async delete(sharePath: string, path: string): Promise<{ recycled: boolean }> {
		const { full, name, share } = await this.entry(sharePath, path);
		if (!(await lstat(full).catch(() => null))) throw new Error(`${name} does not exist.`);
		const relative = full.slice(share.real.length + 1);
		if (relative === ".recycle" || share.recycleDays === null || relative.startsWith(".recycle/")) {
			await rm(full, { recursive: true, force: true });
			return { recycled: false };
		}
		const bin = join(share.real, ".recycle");
		const binStat = await lstat(bin).catch(() => null);
		if (binStat && !binStat.isDirectory()) throw new Error(".recycle is not a folder, so nothing was deleted.");
		let target = join(bin, "rabbithop", relative);
		const made = await mkdir(dirname(target), { recursive: true, mode: 0o770 });
		if (made) {
			// Folders made here belong to the share's owner, so its users can restore from them.
			const owner = await this.ownerOf(share.real);
			for (let dir = dirname(target); dir.length >= made.length; dir = dirname(dir)) await chown(dir, owner.uid, owner.gid).catch(() => {});
		}
		if (await lstat(target).catch(() => null)) target = `${target}.${randomBytes(3).toString("hex")}`;
		await rename(full, target);
		return { recycled: true };
	}
}
