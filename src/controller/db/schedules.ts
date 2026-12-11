import { iso, sql, timestamp } from "./index.ts";

/** A service of a stack that runs on a schedule, like a backup job a host's cron would otherwise start. */
export interface RunSchedule {
	stackId: number;
	service: string;
	schedule: string;
	/** Minutes a run may take before it is stopped. */
	timeoutMinutes: number;
	/** Leaves the service out of deploys and updates, so it only starts on its schedule or by hand. */
	skipOnDeploy: boolean;
	enabled: boolean;
	nextRunAt: string | null;
}

export const MAX_TIMEOUT_MINUTES = 24 * 60;

function toSchedule(r: any): RunSchedule {
	return {
		stackId: Number(r.stack_id),
		service: r.service,
		schedule: r.schedule,
		timeoutMinutes: Number(r.timeout_minutes),
		skipOnDeploy: Number(r.skip_on_deploy) === 1,
		enabled: Number(r.enabled) === 1,
		nextRunAt: r.next_run_at ? iso(r.next_run_at) : null,
	};
}

const columns = () => sql`stack_id, service, schedule, timeout_minutes, skip_on_deploy, enabled, next_run_at`;

export async function getSchedule(stackId: number): Promise<RunSchedule | null> {
	const [r] = await sql`SELECT ${columns()} FROM stack_schedules WHERE stack_id = ${stackId}`;
	return r ? toSchedule(r) : null;
}

export async function listSchedules(): Promise<RunSchedule[]> {
	const rows = await sql`SELECT ${columns()} FROM stack_schedules ORDER BY stack_id`;
	return rows.map(toSchedule);
}

export async function dueSchedules(now: Date): Promise<RunSchedule[]> {
	const rows = await sql`SELECT ${columns()} FROM stack_schedules WHERE enabled = 1 AND next_run_at <= ${timestamp(now)} ORDER BY next_run_at`;
	return rows.map(toSchedule);
}

export async function saveSchedule(s: RunSchedule): Promise<void> {
	const next = s.nextRunAt ? timestamp(new Date(s.nextRunAt)) : null;
	await sql`
		INSERT INTO stack_schedules (stack_id, service, schedule, timeout_minutes, skip_on_deploy, enabled, next_run_at)
		VALUES (${s.stackId}, ${s.service}, ${s.schedule}, ${s.timeoutMinutes}, ${s.skipOnDeploy ? 1 : 0}, ${s.enabled ? 1 : 0}, ${next})
		ON CONFLICT (stack_id) DO UPDATE SET service = excluded.service, schedule = excluded.schedule, timeout_minutes = excluded.timeout_minutes,
			skip_on_deploy = excluded.skip_on_deploy, enabled = excluded.enabled, next_run_at = excluded.next_run_at`;
}

export async function setScheduleNextRun(stackId: number, at: Date | null): Promise<void> {
	await sql`UPDATE stack_schedules SET next_run_at = ${at ? timestamp(at) : null} WHERE stack_id = ${stackId}`;
}

export async function deleteSchedule(stackId: number): Promise<void> {
	await sql`DELETE FROM stack_schedules WHERE stack_id = ${stackId}`;
}

/** Services a deploy of this stack leaves out, because they only run on their schedule. */
export async function skippedServices(stackId: number): Promise<string[]> {
	const s = await getSchedule(stackId);
	return s && s.skipOnDeploy ? [s.service] : [];
}

/** Gives a transferred stack's schedule to its new copy. */
export async function handOverSchedule(fromStackId: number, toStackId: number): Promise<boolean> {
	const moved = await sql`UPDATE stack_schedules SET stack_id = ${toStackId} WHERE stack_id = ${fromStackId} RETURNING stack_id`;
	return moved.length > 0;
}
