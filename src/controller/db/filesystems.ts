import { sql, withWriteLock } from "./index.ts";

/** Whether a host's filesystem keeps history and raises alerts. Both are on until someone turns them off. */
export interface FilesystemSetting {
	mount: string;
	history: boolean;
	alerts: boolean;
}

/**
 * Settings that differ from the default, by host and mount. Samples arrive many times a minute and are
 * stored without waiting on the database, so the switches are read from memory. The controller loads
 * them on start, and every save updates both.
 */
const cache = new Map<number, Map<string, FilesystemSetting>>();

export async function loadFilesystemSettings(): Promise<void> {
	const rows: { host_id: number | string; mount: string; history: number | string; alerts: number | string }[] =
		await sql`SELECT host_id, mount, history, alerts FROM host_filesystems`;
	cache.clear();
	for (const r of rows) remember(Number(r.host_id), { mount: r.mount, history: Number(r.history) === 1, alerts: Number(r.alerts) === 1 });
}

function remember(hostId: number, setting: FilesystemSetting): void {
	let host = cache.get(hostId);
	if (!host) cache.set(hostId, (host = new Map()));
	if (setting.history && setting.alerts) host.delete(setting.mount);
	else host.set(setting.mount, setting);
}

export function filesystemSetting(hostId: number, mount: string): FilesystemSetting {
	return cache.get(hostId)?.get(mount) ?? { mount, history: true, alerts: true };
}

/** Mounts with a setting that is not the default, including ones the host no longer reports. */
export function changedFilesystems(hostId: number): FilesystemSetting[] {
	return [...(cache.get(hostId)?.values() ?? [])].sort((a, b) => a.mount.localeCompare(b.mount));
}

export function keepsHistory(hostId: number, mount: string): boolean {
	return filesystemSetting(hostId, mount).history;
}

export function raisesAlerts(hostId: number, mount: string): boolean {
	return filesystemSetting(hostId, mount).alerts;
}

/** Saves the switches for these mounts. A mount back on both defaults is removed from the table. */
export async function saveFilesystemSettings(hostId: number, settings: FilesystemSetting[]): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			for (const s of settings) {
				if (s.history && s.alerts) await tx`DELETE FROM host_filesystems WHERE host_id = ${hostId} AND mount = ${s.mount}`;
				else
					await tx`
					INSERT INTO host_filesystems (host_id, mount, history, alerts) VALUES (${hostId}, ${s.mount}, ${s.history ? 1 : 0}, ${s.alerts ? 1 : 0})
					ON CONFLICT (host_id, mount) DO UPDATE SET history = excluded.history, alerts = excluded.alerts`;
			}
		}),
	);
	for (const s of settings) remember(hostId, s);
}

/** Forgets a removed host, whose rows the database already deleted with it. */
export function forgetHostFilesystems(hostId: number): void {
	cache.delete(hostId);
}
