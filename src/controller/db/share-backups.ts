import type { ShareBackupResult } from "../../shared/protocol.ts";
import type { JobStatus } from "./backups.ts";
import { iso, sql, timestamp } from "./index.ts";

export interface SharePlan {
	shareId: number;
	destinationId: number;
	schedule: string;
	keepDaily: number;
	keepWeekly: number;
	keepMonthly: number;
	/** The share's .recycle folder is left out unless this is on. */
	includeRecycle: boolean;
	enabled: boolean;
	nextRunAt: string | null;
}

/** One run of a share backup. A successful one is a snapshot in the share's repository at its destination. */
export interface ShareBackup {
	id: number;
	shareId: number;
	destinationId: number;
	repo: string;
	snapshot: string | null;
	status: JobStatus;
	trigger: "schedule" | "manual";
	files: number;
	bytes: number;
	newBytes: number;
	stored: number;
	changed: number;
	output: string;
	username: string | null;
	startedAt: string;
	finishedAt: string | null;
	deletedAt: string | null;
}

export type ShareTaskKind = "restore" | "verify" | "prune";

export interface ShareBackupTask {
	id: number;
	backupId: number | null;
	shareId: number;
	kind: ShareTaskKind;
	status: JobStatus;
	/** What the task was about, such as the restored path and where it went. */
	detail: string;
	output: string;
	username: string | null;
	startedAt: string;
	finishedAt: string | null;
}

function toPlan(r: any): SharePlan {
	return {
		shareId: Number(r.share_id),
		destinationId: Number(r.destination_id),
		schedule: r.schedule,
		keepDaily: Number(r.keep_daily),
		keepWeekly: Number(r.keep_weekly),
		keepMonthly: Number(r.keep_monthly),
		includeRecycle: Number(r.include_recycle) === 1,
		enabled: Number(r.enabled) === 1,
		nextRunAt: r.next_run_at ? iso(r.next_run_at) : null,
	};
}

export async function getSharePlan(shareId: number): Promise<SharePlan | null> {
	const [r] = await sql`SELECT * FROM share_backup_plans WHERE share_id = ${shareId}`;
	return r ? toPlan(r) : null;
}

export async function listSharePlans(): Promise<SharePlan[]> {
	const rows = await sql`SELECT * FROM share_backup_plans ORDER BY share_id`;
	return rows.map(toPlan);
}

export async function dueSharePlans(now: Date): Promise<SharePlan[]> {
	const rows = await sql`SELECT * FROM share_backup_plans WHERE enabled = 1 AND next_run_at <= ${timestamp(now)} ORDER BY next_run_at`;
	return rows.map(toPlan);
}

export async function saveSharePlan(plan: SharePlan): Promise<void> {
	const next = plan.nextRunAt ? timestamp(new Date(plan.nextRunAt)) : null;
	await sql`
		INSERT INTO share_backup_plans (share_id, destination_id, schedule, keep_daily, keep_weekly, keep_monthly, include_recycle, enabled, next_run_at)
		VALUES (${plan.shareId}, ${plan.destinationId}, ${plan.schedule}, ${plan.keepDaily}, ${plan.keepWeekly}, ${plan.keepMonthly}, ${plan.includeRecycle ? 1 : 0}, ${plan.enabled ? 1 : 0}, ${next})
		ON CONFLICT (share_id) DO UPDATE SET destination_id = excluded.destination_id, schedule = excluded.schedule, keep_daily = excluded.keep_daily,
			keep_weekly = excluded.keep_weekly, keep_monthly = excluded.keep_monthly, include_recycle = excluded.include_recycle,
			enabled = excluded.enabled, next_run_at = excluded.next_run_at`;
}

export async function setShareNextRun(shareId: number, at: Date | null): Promise<void> {
	await sql`UPDATE share_backup_plans SET next_run_at = ${at ? timestamp(at) : null} WHERE share_id = ${shareId}`;
}

function toBackup(r: any): ShareBackup {
	return {
		id: Number(r.id),
		shareId: Number(r.share_id),
		destinationId: Number(r.destination_id),
		repo: r.repo,
		snapshot: r.snapshot ?? null,
		status: r.status,
		trigger: r.trigger,
		files: Number(r.files),
		bytes: Number(r.bytes),
		newBytes: Number(r.new_bytes),
		stored: Number(r.stored),
		changed: Number(r.changed),
		output: r.output ?? "",
		username: r.username ?? null,
		startedAt: iso(r.started_at),
		finishedAt: r.finished_at ? iso(r.finished_at) : null,
		deletedAt: r.deleted_at ? iso(r.deleted_at) : null,
	};
}

const backupColumns = () =>
	sql`b.id, b.share_id, b.destination_id, b.repo, b.snapshot, b.status, b.trigger, b.files, b.bytes, b.new_bytes, b.stored, b.changed, b.output,
		u.username, b.started_at, b.finished_at, b.deleted_at`;

export async function createShareBackup(input: {
	shareId: number;
	destinationId: number;
	repo: string;
	trigger: "schedule" | "manual";
	userId: number | null;
}): Promise<number> {
	const [r] = await sql`
		INSERT INTO share_backups (share_id, destination_id, repo, status, trigger, user_id)
		VALUES (${input.shareId}, ${input.destinationId}, ${input.repo}, 'running', ${input.trigger}, ${input.userId})
		RETURNING id`;
	return Number(r.id);
}

export async function finishShareBackup(id: number, status: Exclude<JobStatus, "running">, output: string, result?: ShareBackupResult): Promise<void> {
	await sql`
		UPDATE share_backups SET status = ${status}, output = ${output}, snapshot = ${result?.snapshot ?? null}, files = ${result?.files ?? 0},
			bytes = ${result?.bytes ?? 0}, new_bytes = ${result?.newBytes ?? 0}, stored = ${result?.stored ?? 0}, changed = ${result?.changed ?? 0},
			finished_at = ${timestamp(new Date())}
		WHERE id = ${id}`;
}

export async function markShareBackupsDeleted(ids: number[]): Promise<void> {
	for (const id of ids) await sql`UPDATE share_backups SET deleted_at = ${timestamp(new Date())} WHERE id = ${id}`;
}

export async function getShareBackup(id: number): Promise<ShareBackup | null> {
	const [r] = await sql`SELECT ${backupColumns()} FROM share_backups b LEFT JOIN users u ON u.id = b.user_id WHERE b.id = ${id}`;
	return r ? toBackup(r) : null;
}

export async function listShareBackups(shareId: number, limit = 100): Promise<ShareBackup[]> {
	const rows = await sql`
		SELECT ${backupColumns()} FROM share_backups b LEFT JOIN users u ON u.id = b.user_id
		WHERE b.share_id = ${shareId} AND b.deleted_at IS NULL
		ORDER BY b.id DESC LIMIT ${limit}`;
	return rows.map(toBackup);
}

/** The newest backup of each share, for overviews. */
export async function lastShareBackups(): Promise<Map<number, ShareBackup>> {
	const rows = await sql`
		SELECT ${backupColumns()} FROM share_backups b LEFT JOIN users u ON u.id = b.user_id
		WHERE b.id IN (SELECT MAX(id) FROM share_backups WHERE deleted_at IS NULL GROUP BY share_id)`;
	return new Map(rows.map((r: any) => [Number(r.share_id), toBackup(r)]));
}

/** Snapshots of a share at one destination, newest first, for retention. */
export async function keptShareBackups(shareId: number, destinationId: number): Promise<ShareBackup[]> {
	const rows = await sql`
		SELECT ${backupColumns()} FROM share_backups b LEFT JOIN users u ON u.id = b.user_id
		WHERE b.share_id = ${shareId} AND b.destination_id = ${destinationId} AND b.status = 'ok' AND b.deleted_at IS NULL AND b.snapshot IS NOT NULL
		ORDER BY b.started_at DESC, b.id DESC`;
	return rows.map(toBackup);
}

/** The repository a share already uses at a destination, so a renamed share keeps adding to the same one. */
export async function shareRepo(shareId: number, destinationId: number): Promise<string | null> {
	const [r] = await sql`SELECT repo FROM share_backups WHERE share_id = ${shareId} AND destination_id = ${destinationId} ORDER BY id DESC LIMIT 1`;
	return r ? r.repo : null;
}

function toTask(r: any): ShareBackupTask {
	return {
		id: Number(r.id),
		backupId: r.backup_id === null || r.backup_id === undefined ? null : Number(r.backup_id),
		shareId: Number(r.share_id),
		kind: r.kind,
		status: r.status,
		detail: r.detail ?? "",
		output: r.output ?? "",
		username: r.username ?? null,
		startedAt: iso(r.started_at),
		finishedAt: r.finished_at ? iso(r.finished_at) : null,
	};
}

export async function createShareTask(input: {
	shareId: number;
	backupId: number | null;
	kind: ShareTaskKind;
	detail: string;
	userId: number | null;
}): Promise<number> {
	const [r] = await sql`
		INSERT INTO share_backup_tasks (share_id, backup_id, kind, status, detail, user_id)
		VALUES (${input.shareId}, ${input.backupId}, ${input.kind}, 'running', ${input.detail}, ${input.userId})
		RETURNING id`;
	return Number(r.id);
}

export async function finishShareTask(id: number, status: Exclude<JobStatus, "running">, output: string): Promise<void> {
	await sql`UPDATE share_backup_tasks SET status = ${status}, output = ${output}, finished_at = ${timestamp(new Date())} WHERE id = ${id}`;
}

export async function getShareTask(id: number): Promise<ShareBackupTask | null> {
	const [r] = await sql`
		SELECT t.id, t.backup_id, t.share_id, t.kind, t.status, t.detail, t.output, u.username, t.started_at, t.finished_at
		FROM share_backup_tasks t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ${id}`;
	return r ? toTask(r) : null;
}

export async function listShareTasks(shareId: number, limit = 20): Promise<ShareBackupTask[]> {
	const rows = await sql`
		SELECT t.id, t.backup_id, t.share_id, t.kind, t.status, t.detail, t.output, u.username, t.started_at, t.finished_at
		FROM share_backup_tasks t LEFT JOIN users u ON u.id = t.user_id WHERE t.share_id = ${shareId}
		ORDER BY t.id DESC LIMIT ${limit}`;
	return rows.map(toTask);
}

export async function interruptRunningShareBackups(): Promise<number> {
	const now = timestamp(new Date());
	const a = await sql`UPDATE share_backups SET status = 'interrupted', finished_at = ${now} WHERE status = 'running' RETURNING id`;
	const b = await sql`UPDATE share_backup_tasks SET status = 'interrupted', finished_at = ${now} WHERE status = 'running' RETURNING id`;
	return a.length + b.length;
}

export async function shareDestinationUse(destinationId: number): Promise<{ plans: number; backups: number }> {
	const [p] = await sql`SELECT COUNT(*) AS n FROM share_backup_plans WHERE destination_id = ${destinationId}`;
	const [b] = await sql`SELECT COUNT(*) AS n FROM share_backups WHERE destination_id = ${destinationId} AND deleted_at IS NULL AND status = 'ok'`;
	return { plans: Number(p.n), backups: Number(b.n) };
}
