/**
 * Voice Cleanup Enqueue
 *
 * Enqueues one voice-cleanup job for the slugs whose stored voice copies must
 * be deleted (a replaced or removed sample, a changed slug, a deleted character,
 * an erased account). Called after the DB write commits; it never throws, so a
 * queue outage cannot fail the request that changed the character.
 */

import { randomUUID } from 'crypto';
import type { Queue } from 'bullmq';
import { JOB_PREFIXES, JobType } from '@tzurot/common-types/constants/queue';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { addValidatedJob } from './validatedQueue.js';

const logger = createLogger('voiceCleanupQueue');

/** Attempts for one cleanup job; BullMQ re-runs the whole job on a transient failure. */
const VOICE_CLEANUP_ATTEMPTS = 5;
/** Base delay of the exponential retry backoff. */
const VOICE_CLEANUP_BACKOFF_MS = 30_000;
/**
 * Delay before the first run. A reply already using the old version gets this
 * long to finish before its stored copy is deleted.
 */
const VOICE_CLEANUP_DELAY_MS = 60_000;

/** Extra tries after a failed add, each after the wait given here (1 s, then 3 s apart). */
const VOICE_CLEANUP_RETRY_WAITS_MS = [1_000, 3_000];

/** Options for {@link enqueueVoiceCleanup}. */
export interface VoiceCleanupEnqueueOptions {
  /**
   * Two more add tries, 1 s then 3 s after a failed add, with the SAME jobId
   * and payload, so an add that timed out after landing is deduped, not doubled.
   * Only the self-serve erase passes this: it has no audit row, so a failed
   * enqueue is never replayed. The default stays one try: a Redis command
   * times out after 30 s, and the other callers await this before their cache
   * invalidation. The retention purge has its own replay.
   */
  retry?: boolean;
}

/**
 * Enqueue a voice cleanup for the given slugs.
 *
 * @returns true when the job was added (or there was nothing to clean); false
 *   when the queue is unavailable or every add try failed. Never throws.
 */
export async function enqueueVoiceCleanup(
  queue: Queue | undefined,
  slugs: string[],
  options: VoiceCleanupEnqueueOptions = {}
): Promise<boolean> {
  if (slugs.length === 0) {
    return true;
  }
  if (queue === undefined) {
    logger.warn({ slugCount: slugs.length }, 'Voice cleanup not enqueued: no AI queue');
    return false;
  }

  // One requestId and one jobId for every try, so a retried add carries the same job.
  const requestId = randomUUID();
  // Never derived from the slugs: a second event for the same slug must not dedupe.
  const jobId = `${JOB_PREFIXES.VOICE_CLEANUP}${randomUUID()}`;
  const retryWaits = options.retry === true ? VOICE_CLEANUP_RETRY_WAITS_MS : [];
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
        JobType.VoiceCleanup,
        {
          requestId,
          jobType: JobType.VoiceCleanup,
          responseDestination: { type: 'api' },
          slugs,
        },
        {
          jobId,
          attempts: VOICE_CLEANUP_ATTEMPTS,
          backoff: { type: 'exponential', delay: VOICE_CLEANUP_BACKOFF_MS },
          delay: VOICE_CLEANUP_DELAY_MS,
        }
      );
      return true;
    } catch (error) {
      lastError = error;
    }
  }
  logger.warn(
    {
      slugCount: slugs.length,
      tries: tryWaits.length,
      errorName: lastError instanceof Error ? lastError.name : 'unknown',
    },
    'Voice cleanup enqueue failed'
  );
  return false;
}
