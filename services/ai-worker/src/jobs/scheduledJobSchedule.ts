/**
 * Repeatable-job registration for ai-worker's scheduled worker.
 *
 * The job names and cron rows live in common-types
 * (`constants/scheduledJobs.ts`); registration prunes any repeat entry that has
 * no matching row there.
 */

import type { Queue } from 'bullmq';
import { REPEATABLE_JOB_SCHEDULE } from '@tzurot/common-types/constants/scheduledJobs';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('scheduledJobSchedule');

export async function registerRepeatableJobs(scheduledQueue: Queue): Promise<void> {
  for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
    await scheduledQueue.add(name, {}, { repeat: { pattern }, jobId: name });
  }
  await pruneStaleRepeatableJobs(scheduledQueue);
}

/**
 * Remove repeat entries that no schedule row matches by BOTH name and pattern.
 * `add` only ever creates or overwrites entries, so a job dropped from the
 * schedule (or one whose cron changed) would otherwise keep firing from Redis
 * with no handler. `removeRepeatableByKey` also drops the entry's queued run.
 */
async function pruneStaleRepeatableJobs(scheduledQueue: Queue): Promise<void> {
  const scheduled = new Set(REPEATABLE_JOB_SCHEDULE.map(row => repeatKey(row)));
  const existing = await scheduledQueue.getRepeatableJobs();
  for (const entry of existing) {
    if (scheduled.has(repeatKey(entry))) {
      continue;
    }
    await scheduledQueue.removeRepeatableByKey(entry.key);
    logger.info({ name: entry.name, pattern: entry.pattern }, 'Removed stale repeatable job');
  }
}

function repeatKey(row: { name: string; pattern: string | null | undefined }): string {
  return JSON.stringify([row.name, row.pattern ?? null]);
}
