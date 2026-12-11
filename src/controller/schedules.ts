import { dueSchedules, setScheduleNextRun, type RunSchedule } from "./db/schedules.ts";
import { getStack } from "./db/stacks.ts";
import type { Deployments } from "./deployments.ts";
import type { Hub } from "./hub.ts";
import { logger } from "./lib/logger.ts";
import { nextRun } from "./lib/schedule.ts";

/**
 * Starts services that run on a schedule, the way a host's cron would. Each run
 * is a deploy with the action `run`, so it has the same output page, history,
 * stack lock and failure alert as any other job of the stack.
 */
export class ScheduledRuns {
	private job: { stop(): unknown } | null = null;

	constructor(
		private readonly hub: Hub,
		private readonly deployments: Deployments,
	) {}

	/** Checks for due runs on every minute boundary. Bun's cron never starts a tick while the previous one is still going. */
	start(): void {
		this.job ??= Bun.cron("* * * * *", async () => {
			try {
				await this.tick();
			} catch (err) {
				logger.error(`Scheduled runs failed: ${(err as Error).message}`);
			}
		});
	}

	stop(): void {
		this.job?.stop();
		this.job = null;
	}

	/** Runs that are due. One whose host is offline or whose stack is busy stays due, so it starts on a later tick, once. */
	async tick(now = new Date()): Promise<number> {
		let started = 0;
		for (const schedule of await dueSchedules(now)) {
			const stack = await getStack(schedule.stackId);
			if (!stack || stack.movedTo !== null) continue;
			if (!this.hub.isOnline(stack.hostId) || this.deployments.busy(stack.id)) continue;
			await setScheduleNextRun(stack.id, nextRun(schedule.schedule, now));
			try {
				await this.run(stack, schedule, null);
				started++;
			} catch (err) {
				logger.warn(`Scheduled run of ${stack.name} did not start: ${(err as Error).message}`);
			}
		}
		return started;
	}

	/** Starts one run now, on its schedule or by hand. Returns the deploy id. */
	run(stack: NonNullable<Awaited<ReturnType<typeof getStack>>>, schedule: RunSchedule, user: { id: number; ip: string | null } | null): Promise<number> {
		return this.deployments.start(stack, "run", user ?? { id: null, ip: null }, { service: schedule.service, runTimeout: schedule.timeoutMinutes * 60 });
	}
}
