import { createHash } from "node:crypto";
import { DEFAULT_NFS_VERSIONS, isNfsVersion, type NfsVersion, type SharesConfig, type SmbAccess } from "../../shared/shares.ts";
import { decrypt, encrypt } from "../lib/secrets.ts";
import { iso, sql, withWriteLock } from "./index.ts";

export interface ShareUser {
	id: number;
	name: string;
	createdAt: string;
}

export interface Share {
	id: number;
	name: string;
	path: string;
	/** The filesystem the folder must be on. */
	mount: string;
	owner: string;
	smb: SmbAccess[] | null;
	nfs: { clients: string[]; readOnly: boolean; insecure: boolean } | null;
	timeMachine: { maxSizeGb: number | null } | null;
	recycle: { days: number } | null;
	createdAt: string;
}

export type ShareInput = Omit<Share, "id" | "createdAt">;

export async function setNfsVersions(hostId: number, versions: NfsVersion[]): Promise<void> {
	await sql`UPDATE hosts SET nfs_versions = ${versions.join(",")} WHERE id = ${hostId}`;
}

export async function setFileSharing(hostId: number, on: boolean): Promise<void> {
	await sql`UPDATE hosts SET file_sharing = ${on ? 1 : 0} WHERE id = ${hostId}`;
}

const list = <T>(value: unknown): T[] | null => {
	if (typeof value !== "string") return null;
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? (parsed as T[]) : null;
	} catch {
		return null;
	}
};

function toShare(r: any): Share {
	const smb = list<SmbAccess>(r.smb_users);
	const clients = list<string>(r.nfs_clients);
	return {
		id: Number(r.id),
		name: r.name,
		path: r.path,
		mount: r.mount,
		owner: r.owner,
		smb,
		nfs: clients ? { clients, readOnly: Number(r.nfs_read_only) === 1, insecure: Number(r.nfs_insecure ?? 0) === 1 } : null,
		timeMachine:
			Number(r.time_machine ?? 0) === 1
				? { maxSizeGb: r.time_machine_max_gb === null || r.time_machine_max_gb === undefined ? null : Number(r.time_machine_max_gb) }
				: null,
		recycle: r.recycle_days === null || r.recycle_days === undefined ? null : { days: Number(r.recycle_days) },
		createdAt: iso(r.created_at),
	};
}

export async function listShares(hostId: number): Promise<Share[]> {
	const rows = await sql`SELECT * FROM shares WHERE host_id = ${hostId} ORDER BY name`;
	return rows.map(toShare);
}

/** A share and the host it is on, for jobs that start from a share alone, such as scheduled backups. */
export async function findShare(id: number): Promise<{ hostId: number; share: Share } | null> {
	const [r] = await sql`SELECT * FROM shares WHERE id = ${id}`;
	return r ? { hostId: Number(r.host_id), share: toShare(r) } : null;
}

export async function getShare(hostId: number, id: number): Promise<Share | null> {
	const [r] = await sql`SELECT * FROM shares WHERE host_id = ${hostId} AND id = ${id}`;
	return r ? toShare(r) : null;
}

const columns = (s: ShareInput) => ({
	smb: s.smb ? JSON.stringify(s.smb) : null,
	nfs: s.nfs ? JSON.stringify(s.nfs.clients) : null,
	readOnly: s.nfs?.readOnly ? 1 : 0,
	insecure: s.nfs?.insecure ? 1 : 0,
	timeMachine: s.timeMachine ? 1 : 0,
	maxGb: s.timeMachine?.maxSizeGb ?? null,
	recycleDays: s.recycle?.days ?? null,
});

/** Null when the name is taken. */
export async function createShare(hostId: number, s: ShareInput): Promise<number | null> {
	const c = columns(s);
	return withWriteLock(async () => {
		const [taken] = await sql`SELECT id FROM shares WHERE host_id = ${hostId} AND name = ${s.name}`;
		if (taken) return null;
		const [r] = await sql`
			INSERT INTO shares (host_id, name, path, mount, owner, smb_users, nfs_clients, nfs_read_only, nfs_insecure, time_machine, time_machine_max_gb, recycle_days)
			VALUES (${hostId}, ${s.name}, ${s.path}, ${s.mount}, ${s.owner}, ${c.smb}, ${c.nfs}, ${c.readOnly}, ${c.insecure}, ${c.timeMachine}, ${c.maxGb}, ${c.recycleDays})
			RETURNING id`;
		return Number(r.id);
	});
}

/** False when another share has the name. */
export async function updateShare(hostId: number, id: number, s: ShareInput): Promise<boolean> {
	const c = columns(s);
	return withWriteLock(async () => {
		const [taken] = await sql`SELECT id FROM shares WHERE host_id = ${hostId} AND name = ${s.name} AND id <> ${id}`;
		if (taken) return false;
		await sql`
			UPDATE shares SET name = ${s.name}, path = ${s.path}, mount = ${s.mount}, owner = ${s.owner},
				smb_users = ${c.smb}, nfs_clients = ${c.nfs}, nfs_read_only = ${c.readOnly}, nfs_insecure = ${c.insecure},
				time_machine = ${c.timeMachine}, time_machine_max_gb = ${c.maxGb}, recycle_days = ${c.recycleDays}
			WHERE host_id = ${hostId} AND id = ${id}`;
		return true;
	});
}

export async function deleteShare(hostId: number, id: number): Promise<void> {
	await sql`DELETE FROM shares WHERE host_id = ${hostId} AND id = ${id}`;
}

export async function listShareUsers(hostId: number): Promise<ShareUser[]> {
	const rows = await sql`SELECT id, name, created_at FROM share_users WHERE host_id = ${hostId} ORDER BY name`;
	return rows.map((r: any) => ({ id: Number(r.id), name: r.name, createdAt: iso(r.created_at) }));
}

export async function getShareUser(hostId: number, id: number): Promise<(ShareUser & { password: string }) | null> {
	const [r] = await sql`SELECT id, name, password_secret, created_at FROM share_users WHERE host_id = ${hostId} AND id = ${id}`;
	return r ? { id: Number(r.id), name: r.name, createdAt: iso(r.created_at), password: decrypt(r.password_secret) } : null;
}

/** Null when the name is taken. */
export async function createShareUser(hostId: number, name: string, password: string): Promise<number | null> {
	return withWriteLock(async () => {
		const [taken] = await sql`SELECT id FROM share_users WHERE host_id = ${hostId} AND name = ${name}`;
		if (taken) return null;
		const [r] = await sql`INSERT INTO share_users (host_id, name, password_secret) VALUES (${hostId}, ${name}, ${encrypt(password)}) RETURNING id`;
		return Number(r.id);
	});
}

export async function setShareUserPassword(hostId: number, id: number, password: string): Promise<void> {
	await sql`UPDATE share_users SET password_secret = ${encrypt(password)} WHERE host_id = ${hostId} AND id = ${id}`;
}

/** Removes the user and its access to every share. */
export async function deleteShareUser(hostId: number, id: number): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			const [user] = await tx`SELECT name FROM share_users WHERE host_id = ${hostId} AND id = ${id}`;
			if (!user) return;
			for (const r of await tx`SELECT id, smb_users FROM shares WHERE host_id = ${hostId} AND smb_users IS NOT NULL`) {
				const access = list<SmbAccess>(r.smb_users) ?? [];
				const kept = access.filter((a) => a.user !== user.name);
				if (kept.length !== access.length) await tx`UPDATE shares SET smb_users = ${JSON.stringify(kept)} WHERE id = ${r.id}`;
			}
			await tx`DELETE FROM share_users WHERE host_id = ${hostId} AND id = ${id}`;
		}),
	);
}

/** What the agent should set up, with a digest that changes whenever any of it does, passwords included. */
export async function sharesConfigFor(hostId: number): Promise<SharesConfig> {
	const shares = await listShares(hostId);
	const rows = await sql`SELECT name, password_secret FROM share_users WHERE host_id = ${hostId} ORDER BY name`;
	const users = rows.map((r: any) => ({ name: r.name as string, password: decrypt(r.password_secret) }));
	const [host] = await sql`SELECT nfs_versions FROM hosts WHERE id = ${hostId}`;
	const listed = typeof host?.nfs_versions === "string" ? host.nfs_versions.split(",").filter(isNfsVersion) : [];
	const body = {
		nfsVersions: listed.length > 0 ? listed : [...DEFAULT_NFS_VERSIONS],
		shares: shares.map((s) => ({
			name: s.name,
			path: s.path,
			mount: s.mount,
			owner: s.owner,
			smb: s.smb ? { users: s.smb } : null,
			nfs: s.nfs,
			timeMachine: s.timeMachine,
			recycle: s.recycle,
		})),
		users,
	};
	const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
	return { ...body, digest };
}
