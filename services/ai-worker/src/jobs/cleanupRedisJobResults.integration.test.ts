/**
 * Integration test: quiet-instance Redis job-result cleanup over REAL Redis.
 *
 * Proves against live BullMQ 6 + Redis 7:
 *  (a) Exact `MINID =` trimming removes a 25h-old entry from a quiet 2-entry
 *      stream (where approximate `~` would keep it) while preserving a 1h-old entry.
 *  (b) `queue.clean` with the 24h defaults removes only 25h-old completed and
 *      failed BullMQ jobs while keeping fresh completed and failed jobs readable.
 *
 * Requires: `podman start tzurot-redis` (REDIS_URL resolved per lane by
 * `vitest.integration.config.ts`). Run via `pnpm test:integration`.
 */

import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
} from '@tzurot/common-types/constants/queue';
import {
  createBullMQRedisConfig,
  parseRedisUrl,
  type BullMQRedisConfig,
} from '@tzurot/common-types/utils/redis';
import { cleanupRedisJobResults } from './cleanupRedisJobResults.js';

const HOUR_MS = 60 * 60 * 1000;
const POLL_OPTS = { timeout: 5_000, interval: 25 } as const;

describe('cleanupRedisJobResults (real Redis)', () => {
  let connection: BullMQRedisConfig | undefined;
  let rawRedis: IORedis | undefined;
  let queue: Queue | undefined;
  let streamName: string | undefined;

  function getConnection(): BullMQRedisConfig {
    if (connection === undefined) {
      throw new Error('Redis connection config was not initialized in beforeAll');
    }
    return connection;
  }

  function getRawRedis(): IORedis {
    if (rawRedis === undefined) {
      throw new Error('Raw Redis client was not initialized in beforeAll');
    }
    return rawRedis;
  }

  function getQueue(): Queue {
    if (queue === undefined) {
      throw new Error('Queue was not initialized in beforeEach');
    }
    return queue;
  }

  beforeAll(() => {
    const redisUrl = process.env.REDIS_URL ?? '';
    if (redisUrl.length === 0) {
      throw new Error('REDIS_URL is unset — vitest.integration.config.ts must resolve it.');
    }
    connection = createBullMQRedisConfig(parseRedisUrl(redisUrl));
    rawRedis = new IORedis({ ...connection, maxRetriesPerRequest: 3 });
  });

  beforeEach(() => {
    const suffix = randomUUID();
    queue = new Queue(`test-redis-job-cleanup-${suffix}`, { connection: getConnection() });
    streamName = `test-job-results-${suffix}`;
  });

  afterEach(async () => {
    if (streamName !== undefined) {
      await getRawRedis().del(streamName);
      streamName = undefined;
    }
    if (queue !== undefined) {
      try {
        await queue.obliterate({ force: true });
      } finally {
        await queue.close();
        queue = undefined;
      }
    }
  });

  afterAll(async () => {
    if (rawRedis !== undefined) {
      await rawRedis.quit();
      rawRedis = undefined;
    }
  });

  it('trims expired entries from a quiet stream and cleans expired completed and failed jobs', async () => {
    const activeQueue = getQueue();
    const redis = getRawRedis();
    const activeStream = streamName!;
    const nowMs = Date.now();
    const expiredMs = nowMs - 25 * HOUR_MS;
    const freshMs = nowMs - HOUR_MS;

    const expiredStreamId = `${expiredMs}-0`;
    const freshStreamId = `${freshMs}-0`;
    await redis.xadd(activeStream, expiredStreamId, 'jobId', 'old-job');
    await redis.xadd(activeStream, freshStreamId, 'jobId', 'fresh-job');

    const worker = new Worker(
      activeQueue.name,
      job => {
        if (job.name === 'fail') {
          return Promise.reject(new Error('intentional failure'));
        }
        return Promise.resolve({ ok: true });
      },
      { connection: getConnection() }
    );

    try {
      await worker.waitUntilReady();

      const oldCompleted = await activeQueue.add(
        'ok',
        {},
        {
          jobId: 'old-completed',
          attempts: 1,
          removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
          removeOnFail: AI_REPLY_FAILED_RETENTION,
        }
      );
      const freshCompleted = await activeQueue.add(
        'ok',
        {},
        {
          jobId: 'fresh-completed',
          attempts: 1,
          removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
          removeOnFail: AI_REPLY_FAILED_RETENTION,
        }
      );
      const oldFailed = await activeQueue.add(
        'fail',
        {},
        {
          jobId: 'old-failed',
          attempts: 1,
          removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
          removeOnFail: AI_REPLY_FAILED_RETENTION,
        }
      );
      const freshFailed = await activeQueue.add(
        'fail',
        {},
        {
          jobId: 'fresh-failed',
          attempts: 1,
          removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
          removeOnFail: AI_REPLY_FAILED_RETENTION,
        }
      );

      await expect
        .poll(async () => (await activeQueue.getJob(oldCompleted.id!))?.getState(), POLL_OPTS)
        .toBe('completed');
      await expect
        .poll(async () => (await activeQueue.getJob(freshCompleted.id!))?.getState(), POLL_OPTS)
        .toBe('completed');
      await expect
        .poll(async () => (await activeQueue.getJob(oldFailed.id!))?.getState(), POLL_OPTS)
        .toBe('failed');
      await expect
        .poll(async () => (await activeQueue.getJob(freshFailed.id!))?.getState(), POLL_OPTS)
        .toBe('failed');

      await redis.zadd(`bull:${activeQueue.name}:completed`, String(expiredMs), oldCompleted.id!);
      await redis.zadd(`bull:${activeQueue.name}:failed`, String(expiredMs), oldFailed.id!);

      const result = await cleanupRedisJobResults(activeQueue, redis, {
        nowMs,
        streamName: activeStream,
      });

      expect(result).toEqual({
        streamTrimmed: 1,
        completedCleaned: 1,
        failedCleaned: 1,
        completedHitPassCap: false,
        failedHitPassCap: false,
      });

      const remainingEntries = await redis.xrange(activeStream, '-', '+');
      expect(remainingEntries.map(([id]) => id)).toEqual([freshStreamId]);

      expect(await activeQueue.getJob(oldCompleted.id!)).toBeUndefined();
      expect(await activeQueue.getJob(oldFailed.id!)).toBeUndefined();
      expect(await activeQueue.getJob(freshCompleted.id!)).toBeDefined();
      expect(await activeQueue.getJob(freshFailed.id!)).toBeDefined();
    } finally {
      await worker.close();
    }
  });
});
