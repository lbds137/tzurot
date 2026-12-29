/**
 * Quiet-instance hourly Redis sweep for finished AI reply data.
 *
 * BullMQ evaluates `removeOnComplete.age` / `removeOnFail.age` lazily when
 * another job completes or fails, and `RedisService.publishJobResult` trims
 * the `job-results` stream on publish. On a quiet instance with no new traffic,
 * neither runs — so this sweep enforces the 24-hour ceiling from the hourly
 * `cleanup-job-results` scheduled job.
 */

import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
} from '@tzurot/common-types/constants/queue';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { trimJobResultsStreamByAge } from '../services/RedisService.js';

const logger = createLogger('cleanup-redis-job-results');

export const REDIS_JOB_CLEAN_BATCH_LIMIT = 1_000;
export const REDIS_JOB_CLEAN_MAX_PASSES = 10;

export interface RedisJobResultsCleanupResult {
  streamTrimmed: number;
  completedCleaned: number;
  failedCleaned: number;
  completedHitPassCap: boolean;
  failedHitPassCap: boolean;
}

async function cleanExpiredQueueJobs(
  queue: Pick<Queue, 'clean'>,
  type: 'completed' | 'failed',
  maxAgeSeconds: number
): Promise<{ cleaned: number; hitPassCap: boolean }> {
  const graceMs = maxAgeSeconds * 1000;
  let cleaned = 0;
  for (let pass = 0; pass < REDIS_JOB_CLEAN_MAX_PASSES; pass += 1) {
    const batch = await queue.clean(graceMs, REDIS_JOB_CLEAN_BATCH_LIMIT, type);
    cleaned += batch.length;
    if (batch.length < REDIS_JOB_CLEAN_BATCH_LIMIT) {
      return { cleaned, hitPassCap: false };
    }
  }
  return { cleaned, hitPassCap: true };
}

/**
 * Trim expired entries from the `job-results` Redis Stream and clean expired
 * completed/failed jobs from the main AI queue.
 */
export async function cleanupRedisJobResults(
  aiQueue: Pick<Queue, 'clean'>,
  redis: Pick<Redis, 'xtrim'>,
  options?: { nowMs?: number; streamName?: string }
): Promise<RedisJobResultsCleanupResult> {
  const streamTrimmed = await trimJobResultsStreamByAge(redis, options);
  const completed = await cleanExpiredQueueJobs(
    aiQueue,
    'completed',
    AI_REPLY_COMPLETED_RETENTION.age
  );
  const failed = await cleanExpiredQueueJobs(aiQueue, 'failed', AI_REPLY_FAILED_RETENTION.age);

  const result: RedisJobResultsCleanupResult = {
    streamTrimmed,
    completedCleaned: completed.cleaned,
    failedCleaned: failed.cleaned,
    completedHitPassCap: completed.hitPassCap,
    failedHitPassCap: failed.hitPassCap,
  };

  if (result.completedHitPassCap || result.failedHitPassCap) {
    logger.warn(result, 'Redis job-result cleanup reached pass cap; expired items may remain');
  } else if (result.streamTrimmed > 0 || result.completedCleaned > 0 || result.failedCleaned > 0) {
    logger.info(result, 'Redis job-result cleanup completed');
  } else {
    logger.debug(result, 'No expired Redis job results to clean up');
  }

  return result;
}
