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

/**
 * Enqueue a voice cleanup for the given slugs.
 *
 * @returns true when the job was added (or there was nothing to clean); false
 *   when the queue is unavailable or the add failed. Never throws.
 */
export async function enqueueVoiceCleanup(
  queue: Queue | undefined,
  slugs: string[]
): Promise<boolean> {
  if (slugs.length === 0) {
    return true;
  }
  if (queue === undefined) {
    logger.warn({ slugCount: slugs.length }, 'Voice cleanup not enqueued: no AI queue');
    return false;
  }

  try {
    await addValidatedJob(
      queue,
      JobType.VoiceCleanup,
      {
        requestId: randomUUID(),
        jobType: JobType.VoiceCleanup,
        responseDestination: { type: 'api' },
        slugs,
      },
      {
        // Never derived from the slugs: a second event for the same slug must not dedupe.
        jobId: `${JOB_PREFIXES.VOICE_CLEANUP}${randomUUID()}`,
        attempts: VOICE_CLEANUP_ATTEMPTS,
        backoff: { type: 'exponential', delay: VOICE_CLEANUP_BACKOFF_MS },
        delay: VOICE_CLEANUP_DELAY_MS,
      }
    );
    return true;
  } catch (error) {
    logger.warn(
      { slugCount: slugs.length, errorName: error instanceof Error ? error.name : 'unknown' },
      'Voice cleanup enqueue failed'
    );
    return false;
  }
}
