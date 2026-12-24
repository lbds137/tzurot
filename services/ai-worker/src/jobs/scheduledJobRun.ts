/**
 * Runs one scheduled job and records how it went.
 *
 * The recorded health is what turns a job that keeps failing into an owner
 * alert here, and a job that stops succeeding into one from bot-client.
 * Recording and alerting are fail-open: neither changes the job's outcome
 * (pinned by `scheduledJobRun.test.ts`).
 */

import type { Redis } from 'ioredis';
import type { ScheduledJobName } from '@tzurot/common-types/constants/scheduledJobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  FAILURE_STREAK_ALERT_THRESHOLD,
  buildJobFailingAlert,
  recordJobFailure,
  recordJobSuccess,
} from '@tzurot/common-types/utils/scheduledJobHealth';
import {
  dispatchScheduledJob,
  isScheduledJobName,
  type ScheduledJobHandler,
} from './scheduledJobDispatch.js';
import type { OwnerAlertPublisher } from './ownerAlertPublisher.js';

const logger = createLogger('scheduledJobRun');

export interface ScheduledJobRunDeps {
  handlers: Record<ScheduledJobName, ScheduledJobHandler>;
  redis: Pick<Redis, 'hset' | 'hincrby'>;
  ownerAlerts: OwnerAlertPublisher;
  /** Clock for the success stamp; defaults to the wall clock */
  now?: () => Date;
}

export async function runScheduledJob(
  deps: ScheduledJobRunDeps,
  jobName: string
): Promise<unknown> {
  if (!isScheduledJobName(jobName)) {
    return dispatchScheduledJob(deps.handlers, jobName);
  }

  let result: unknown;
  try {
    result = await dispatchScheduledJob(deps.handlers, jobName);
  } catch (error) {
    await noteFailure(deps, jobName, error);
    throw error;
  }
  await noteSuccess(deps, jobName);
  return result;
}

async function noteSuccess(deps: ScheduledJobRunDeps, jobName: string): Promise<void> {
  try {
    const now = deps.now ?? (() => new Date());
    await recordJobSuccess(deps.redis, jobName, now());
  } catch (error) {
    logger.warn({ err: error, jobName }, 'Could not record scheduled job success');
  }
}

/**
 * The class name the failing alert shows. A generic `Error` that wraps a
 * specific cause (the sweep's aggregate error) reports the cause's class, one
 * level deep. Only a class name is returned, never a message, since messages
 * can carry row text.
 */
function failureClassName(failure: unknown): string {
  if (!(failure instanceof Error)) {
    return typeof failure;
  }
  if (failure.name === 'Error' && failure.cause instanceof Error) {
    return failure.cause.name;
  }
  return failure.name;
}

async function noteFailure(
  deps: ScheduledJobRunDeps,
  jobName: string,
  failure: unknown
): Promise<void> {
  try {
    const streak = await recordJobFailure(deps.redis, jobName);
    if (streak >= FAILURE_STREAK_ALERT_THRESHOLD) {
      const errorName = failureClassName(failure);
      await deps.ownerAlerts.publish(buildJobFailingAlert(jobName, streak, errorName));
    }
  } catch (error) {
    logger.warn({ err: error, jobName }, 'Could not record scheduled job failure');
  }
}
