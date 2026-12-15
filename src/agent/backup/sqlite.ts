import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

const HEADER = "SQLite format 3\0";

/** Inspect the file header instead of trusting an extension. Never follow links out of a mount. */
export async function sqliteFiles(root: string): Promise<string[]> {
	const found: string[] = [];
	const walk = async (directory: string): Promise<void> => {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) await walk(path);
			else if (entry.isFile() && (await isSqlite(path))) found.push(path);
		}
	};
	await walk(root);
	return found;
}

export async function isSqlite(path: string): Promise<boolean> {
	let file;
	try {
		file = await open(path, "r");
		const header = Buffer.alloc(16);
		const { bytesRead } = await file.read(header, 0, 16, 0);
		return bytesRead === 16 && header.toString("utf8") === HEADER;
	} catch {
		return false;
	} finally {
		await file?.close();
	}
}

/** Use a worker so a large snapshot does not block the agent's connection to the controller. */
export async function sqliteSnapshot(source: string, destination: string): Promise<void> {
	const url = URL.createObjectURL(
		new Blob(
			[
				`
		import { Database } from "bun:sqlite";
		onmessage = ({ data }) => {
			let db;
			try {
				db = new Database(data.source, { readonly: true });
				db.exec("PRAGMA busy_timeout=10000");
				db.query("VACUUM INTO ?").run(data.destination);
				postMessage({ ok: true });
			} catch (error) {
				postMessage({ ok: false, error: String(error) });
			} finally {
				db?.close();
			}
		};
	`,
			],
			{ type: "text/javascript" },
		),
	);
	const worker = new Worker(url);
	try {
		await new Promise<void>((resolve, reject) => {
			worker.onmessage = (event: MessageEvent<{ ok: boolean; error?: string }>) =>
				event.data.ok ? resolve() : reject(new Error(event.data.error ?? "SQLite snapshot failed."));
			worker.onerror = (event) => reject(new Error(event.message));
			worker.postMessage({ source, destination });
		});
	} finally {
		worker.terminate();
		URL.revokeObjectURL(url);
	}
}
