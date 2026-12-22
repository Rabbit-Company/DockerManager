import type { ImportedArray } from "../../shared/raid.ts";
import { sql, withWriteLock } from "./index.ts";

export interface KnownArray {
	uuid: string;
	name: string;
	level: string;
	filesystem: string;
	mountPoint: string;
}

export async function setDiskManagement(hostId: number, on: boolean): Promise<void> {
	await sql`UPDATE hosts SET disk_management = ${on ? 1 : 0} WHERE id = ${hostId}`;
}

/** Arrays RabbitHop created on a host, so they can be mounted at the same place again after the system is reinstalled. */
export async function knownArrays(hostId: number): Promise<KnownArray[]> {
	const rows = await sql`SELECT uuid, name, level, filesystem, mount_point FROM md_arrays WHERE host_id = ${hostId} ORDER BY name`;
	return rows.map((r: any) => ({ uuid: r.uuid, name: r.name, level: r.level, filesystem: r.filesystem, mountPoint: r.mount_point }));
}

export async function rememberArray(hostId: number, array: Omit<ImportedArray, "device">): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`DELETE FROM md_arrays WHERE host_id = ${hostId} AND uuid = ${array.uuid}`;
			await tx`INSERT INTO md_arrays (host_id, uuid, name, level, filesystem, mount_point)
				VALUES (${hostId}, ${array.uuid}, ${array.name}, ${array.level}, ${array.filesystem}, ${array.mountPoint})`;
		}),
	);
}

export async function forgetArray(hostId: number, uuid: string): Promise<void> {
	await sql`DELETE FROM md_arrays WHERE host_id = ${hostId} AND uuid = ${uuid}`;
}

/** Where an array was last mounted, on any host, so a reinstalled server gets the same places back. */
export async function knownArrayByUuid(uuid: string): Promise<KnownArray | null> {
	const [r] = await sql`SELECT uuid, name, level, filesystem, mount_point FROM md_arrays WHERE uuid = ${uuid} ORDER BY created_at DESC LIMIT 1`;
	return r ? { uuid: r.uuid, name: r.name, level: r.level, filesystem: r.filesystem, mountPoint: r.mount_point } : null;
}
