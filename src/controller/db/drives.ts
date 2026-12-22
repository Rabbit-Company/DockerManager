import { sql, withWriteLock } from "./index.ts";

export async function setSmartTests(hostId: number, on: boolean): Promise<void> {
	await sql`UPDATE hosts SET smart_tests = ${on ? 1 : 0} WHERE id = ${hostId}`;
}

export async function setSpindown(hostId: number, minutes: number): Promise<void> {
	await sql`UPDATE hosts SET spindown_minutes = ${minutes} WHERE id = ${hostId}`;
}

/** When each drive's last short and long test was started, keyed "drive:kind". */
export async function testRuns(hostId: number): Promise<Map<string, number>> {
	const rows = await sql`SELECT drive, kind, started_ms FROM smart_test_runs WHERE host_id = ${hostId}`;
	return new Map(rows.map((r: any) => [`${r.drive}:${r.kind}`, Number(r.started_ms)]));
}

export async function recordTestRun(hostId: number, drive: string, kind: "short" | "long", startedMs: number): Promise<void> {
	await withWriteLock(() =>
		sql.begin(async (tx) => {
			await tx`DELETE FROM smart_test_runs WHERE host_id = ${hostId} AND drive = ${drive} AND kind = ${kind}`;
			await tx`INSERT INTO smart_test_runs (host_id, drive, kind, started_ms) VALUES (${hostId}, ${drive}, ${kind}, ${startedMs})`;
		}),
	);
}
