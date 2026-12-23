/**
 * Alerts the owner when a watched job has gone too long without a success.
 *
 * It runs here rather than in ai-worker so that a stopped ai-worker, or a
 * schedule that no longer fires, is still noticed. It runs in every
 * environment; with no FEEDBACK_CHANNEL_ID the post is a no-op.
 */

import type { Client } from 'discord.js';
import type { Redis } from 'ioredis';
import { WATCHED_JOBS } from '@tzurot/common-types/constants/scheduledJobs';
import { createIntervalScheduler } from '@tzurot/common-types/utils/intervalScheduler';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  buildJobOverdueAlert,
  isJobOverdue,
  readJobHealth,
} from '@tzurot/common-types/utils/scheduledJobHealth';
import { postJobAlert } from './postJobAlert.js';

const logger = createLogger('job-overdue');

const TICK_INTERVAL_MS = 15 * 60 * 1000;
const STARTUP_DELAY_MS = 60_000;

const scheduler = createIntervalScheduler<[Client, Redis]>({
  intervalMs: TICK_INTERVAL_MS,
  startupDelayMs: STARTUP_DELAY_MS,
  logger,
  run: (client, redis) => runJobOverdueTick(client, redis),
});

/** Start the overdue-job check (call once from the composition root). */
export function startJobOverdueScheduler(client: Client, redis: Redis): void {
  scheduler.start(client, redis);
}

/** Stop the scheduler (graceful shutdown). */
export function stopJobOverdueScheduler(): void {
  scheduler.stop();
}

/** One pass over every watched job. One job's error does not stop the others. */
export async function runJobOverdueTick(client: Client, redis: Redis): Promise<void> {
  for (const { name, intervalMs } of WATCHED_JOBS) {
    try {
      const now = new Date();
      const health = await readJobHealth(redis, name, now);
      if (isJobOverdue(health, intervalMs, now)) {
        await postJobAlert(client, redis, buildJobOverdueAlert(name, health, now));
      }
    } catch (error) {
      logger.warn({ err: error, jobName: name }, 'Job overdue check failed');
    }
  }
}
