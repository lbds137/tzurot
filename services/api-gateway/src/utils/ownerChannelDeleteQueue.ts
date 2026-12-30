/**
 * Owner Channel Delete Enqueue
 *
 * Enqueues owner-channel message deletion jobs for Discord feedback copies
 * whose backing `user_feedback` rows were deleted (account deletion or 90-day
 * handled-feedback retention sweep). Called after the DB delete commits; it
 * never throws, so a queue outage cannot fail account deletion or retention.
 */

import { randomUUID } from 'crypto';
import type { Queue } from 'bullmq';
import { JOB_PREFIXES, JobType } from '@tzurot/common-types/constants/queue';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { addValidatedJob } from './validatedQueue.js';

const logger = createLogger('ownerChannelDeleteQueue');

/** Maximum message IDs per job (matches ownerChannelDeleteJobDataSchema max). */
const OWNER_CHANNEL_DELETE_CHUNK_SIZE = 500;
/** Attempts for one delete job; BullMQ re-runs the job on a transient failure. */
const OWNER_CHANNEL_DELETE_ATTEMPTS = 5;
/** Base delay of the exponential retry backoff. */
const OWNER_CHANNEL_DELETE_BACKOFF_MS = 30_000;
/** Extra tries after a failed add, each after the wait given here (1 s, then 3 s apart). */
const OWNER_CHANNEL_DELETE_RETRY_WAITS_MS = [1_000, 3_000];

/** Options for {@link enqueueOwnerChannelDelete}. */
export interface OwnerChannelDeleteEnqueueOptions {
  /**
   * Two more add tries, 1 s then 3 s after a failed add, with the SAME jobId
   * and payload, so an add that timed out after landing is deduped, not doubled.
   */
  retry?: boolean;
}

async function enqueueChunk(queue: Queue, chunk: string[], retry: boolean): Promise<boolean> {
  const requestId = randomUUID();
  const jobId = `${JOB_PREFIXES.OWNER_CHANNEL_DELETE}${randomUUID()}`;
  const retryWaits = retry ? OWNER_CHANNEL_DELETE_RETRY_WAITS_MS : [];
  const tryWaits = [0, ...retryWaits];
  let lastError: unknown;

  for (const waitMs of tryWaits) {
    if (waitMs > 0) {
      await new Promise<void>(resolve => {
        setTimeout(resolve, waitMs);
      });
    }
    try {
      await addValidatedJob(
        queue,
        JobType.OwnerChannelDelete,
        {
          requestId,
          jobType: JobType.OwnerChannelDelete,
          responseDestination: { type: 'api' },
          messageIds: chunk,
        },
        {
          jobId,
          attempts: OWNER_CHANNEL_DELETE_ATTEMPTS,
          backoff: { type: 'exponential', delay: OWNER_CHANNEL_DELETE_BACKOFF_MS },
        }
      );
      return true;
    } catch (error) {
      lastError = error;
    }
  }

  logger.warn(
    {
      messageCount: chunk.length,
      tries: tryWaits.length,
      errorName: lastError instanceof Error ? lastError.name : 'unknown',
    },
    'Owner channel delete enqueue failed'
  );
  return false;
}

/**
 * Enqueue deletion of the given owner-channel message IDs (deduplicated and
 * chunked to at most 500 per job).
 *
 * @returns true when every chunk was added (or there was nothing to delete);
 *   false when the queue is unavailable or any chunk failed to enqueue. Never throws.
 */
export async function enqueueOwnerChannelDelete(
  queue: Queue | undefined,
  messageIds: string[],
  options: OwnerChannelDeleteEnqueueOptions = {}
): Promise<boolean> {
  const uniqueIds = [...new Set(messageIds)];
  if (uniqueIds.length === 0) {
    return true;
  }
  if (queue === undefined) {
    logger.warn({ messageCount: uniqueIds.length }, 'Owner channel delete not enqueued: no queue');
    return false;
  }

  const retry = options.retry === true;
  let allSucceeded = true;
  for (let i = 0; i < uniqueIds.length; i += OWNER_CHANNEL_DELETE_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + OWNER_CHANNEL_DELETE_CHUNK_SIZE);
    const ok = await enqueueChunk(queue, chunk, retry);
    if (!ok) {
      allSucceeded = false;
    }
  }
  return allSucceeded;
}
