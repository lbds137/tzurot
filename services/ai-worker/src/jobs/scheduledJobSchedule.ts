/**
 * Job-scheduler registration for ai-worker's scheduled worker.
 *
 * The job names and cron rows live in common-types
 * (`constants/scheduledJobs.ts`); registration upserts every row as a BullMQ
 * job scheduler, then prunes any scheduler whose key is not a schedule name.
 */

import type { Queue } from 'bullmq';
import { REPEATABLE_JOB_SCHEDULE } from '@tzurot/common-types/constants/scheduledJobs';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('scheduledJobSchedule');

/**
 * Register every row of `REPEATABLE_JOB_SCHEDULE` as a BullMQ job scheduler,
 * then prune stale schedulers.
 *
 * Order matters: upserting every row before pruning means a crash between the
 * two steps leaves a job that runs twice, not one that never runs. A changed
 * cron pattern needs no separate removal, since `upsertJobScheduler` replaces
 * the row in place under its scheduler id. A run already due but not started
 * when this is called is skipped, not run late (probed on 6.9.2), so every row
 * must be a sweep whose next run catches up.
 */
export async function registerRepeatableJobs(scheduledQueue: Queue): Promise<void> {
  for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
    await scheduledQueue.upsertJobScheduler(name, { pattern, tz: 'UTC' }, { name, data: {} });
  }
  await pruneStaleJobSchedulers(scheduledQueue);
}

/**
 * Remove job schedulers whose `key` is not a schedule name.
 *
 * Entries BullMQ 5 wrote carry 32-character hash keys rather than the job
 * name, so keying off `entry.key` (not `entry.name`) removes both dropped jobs
 * and legacy v5 repeat entries along with their queued delayed runs.
 */
async function pruneStaleJobSchedulers(scheduledQueue: Queue): Promise<void> {
  const scheduledKeys = new Set<string>(REPEATABLE_JOB_SCHEDULE.map(row => row.name));
  const existing = await scheduledQueue.getJobSchedulers();
  for (const entry of existing) {
    if (scheduledKeys.has(entry.key)) {
      continue;
    }
    await scheduledQueue.removeJobScheduler(entry.key);
    logger.info(
      { key: entry.key, name: entry.name, pattern: entry.pattern },
      'Removed stale job scheduler'
    );
  }
}
