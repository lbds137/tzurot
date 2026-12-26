/**
 * Integration test: BullMQ 6 job-scheduler registration over REAL Redis.
 *
 * Proves against live BullMQ 6 + Redis:
 *  (a) An empty queue gets exactly one job scheduler per REPEATABLE_JOB_SCHEDULE
 *      row, keyed by name, with each `next` equal to the next UTC tick of its
 *      cron pattern.
 *  (b) A seeded BullMQ 5 repeat entry (32-hex hash key in `bull:<q>:repeat` and
 *      metadata hash `bull:<q>:repeat:<hash>`) for a current row is removed,
 *      leaving one scheduler per row.
 *  (c) Running registration twice is idempotent and leaves one scheduler per row.
 *  (d) A scheduler with an unknown name is removed along with its delayed job.
 *  (e) Promoting one row's delayed job with a real Worker running delivers that
 *      job `name` to the Worker, and the scheduler retains a later `next`.
 *
 * Requires: `podman start tzurot-redis` (REDIS_URL resolved per lane by
 * `vitest.integration.config.ts`). Run via `pnpm test:integration`.
 */

import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { Redis as IORedis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  REPEATABLE_JOB_SCHEDULE,
  SCHEDULED_JOBS,
} from '@tzurot/common-types/constants/scheduledJobs';
import {
  createBullMQRedisConfig,
  parseRedisUrl,
  type BullMQRedisConfig,
} from '@tzurot/common-types/utils/redis';
import { registerRepeatableJobs } from './scheduledJobSchedule.js';

const POLL_OPTS = { timeout: 5_000, interval: 25 } as const;
const MINUTE_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;

/**
 * Expand a cron minute or hour field (`*`, `N`, `a,b,c`, or `*\/step`) into its
 * set of integer values in `[0, max)`.
 */
function expandCronField(field: string, max: number): Set<number> {
  if (field === '*') {
    return new Set(Array.from({ length: max }, (_, i) => i));
  }
  if (field.startsWith('*/')) {
    const step = Number.parseInt(field.slice(2), 10);
    const values = new Set<number>();
    for (let v = 0; v < max; v += step) {
      values.add(v);
    }
    return values;
  }
  return new Set(field.split(',').map(part => Number.parseInt(part, 10)));
}

/**
 * Compute the next UTC execution timestamp (ms since epoch) strictly after
 * `fromMs` for a 5-field `min hour * * *` cron pattern.
 */
function nextUtcCronMillis(pattern: string, fromMs: number): number {
  const [minuteField, hourField, domField, monthField, dowField] = pattern.split(' ');
  if (domField !== '*' || monthField !== '*' || dowField !== '*') {
    throw new Error(`Unsupported non-wildcard date fields in pattern: ${pattern}`);
  }
  const minutes = expandCronField(minuteField, 60);
  const hours = expandCronField(hourField, 24);

  let candidate = Math.floor(fromMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  for (let i = 0; i <= MINUTES_PER_DAY; i++) {
    const date = new Date(candidate);
    if (hours.has(date.getUTCHours()) && minutes.has(date.getUTCMinutes())) {
      return candidate;
    }
    candidate += MINUTE_MS;
  }
  throw new Error(`No matching UTC tick within 24h for pattern: ${pattern}`);
}

describe('registerRepeatableJobs BullMQ 6 job schedulers (real Redis)', () => {
  let connection: BullMQRedisConfig | undefined;
  let rawRedis: IORedis | undefined;
  let queue: Queue | undefined;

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
    const queueName = `test-scheduled-jobs-${randomUUID()}`;
    queue = new Queue(queueName, { connection: getConnection() });
  });

  afterEach(async () => {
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

  it('(a) registers one scheduler per row on an empty queue, keyed by name, with next equal to the next UTC tick', async () => {
    const activeQueue = getQueue();
    const beforeMs = Date.now();
    await registerRepeatableJobs(activeQueue);
    const afterMs = Date.now();

    const schedulers = await activeQueue.getJobSchedulers();
    expect(schedulers).toHaveLength(REPEATABLE_JOB_SCHEDULE.length);

    const byKey = new Map(schedulers.map(s => [s.key, s]));
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      const scheduler = byKey.get(name);
      expect(scheduler, `missing scheduler for ${name}`).toBeDefined();
      expect(scheduler?.name).toBe(name);
      expect(scheduler?.pattern).toBe(pattern);
      expect(scheduler?.tz).toBe('UTC');

      // Allow the tick computed at beforeMs or afterMs in case the clock
      // crossed a minute boundary while the 13 upserts were in flight.
      const allowedNext = new Set([
        nextUtcCronMillis(pattern, beforeMs),
        nextUtcCronMillis(pattern, afterMs),
      ]);
      expect(allowedNext.has(scheduler?.next ?? -1), `unexpected UTC next for ${name}`).toBe(true);
    }
  });

  it('(b) removes a seeded BullMQ 5 hash-key repeat entry for a current row and leaves one scheduler per row', async () => {
    const activeQueue = getQueue();
    const redis = getRawRedis();
    const targetRow = REPEATABLE_JOB_SCHEDULE[0];
    const v5HashKey = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const repeatZsetKey = `bull:${activeQueue.name}:repeat`;
    const repeatMetaKey = `bull:${activeQueue.name}:repeat:${v5HashKey}`;

    await redis.zadd(repeatZsetKey, Date.now() + MINUTE_MS, v5HashKey);
    // The v5 script writes tz, endDate and every only when set; these rows set none.
    await redis.hset(repeatMetaKey, {
      name: targetRow.name,
      pattern: targetRow.pattern,
    });

    const before = await activeQueue.getJobSchedulers();
    expect(before.map(s => s.key)).toContain(v5HashKey);

    await registerRepeatableJobs(activeQueue);

    const after = await activeQueue.getJobSchedulers();
    expect(after).toHaveLength(REPEATABLE_JOB_SCHEDULE.length);
    expect(after.map(s => s.key).sort()).toEqual(REPEATABLE_JOB_SCHEDULE.map(r => r.name).sort());
    expect(after.find(s => s.key === v5HashKey)).toBeUndefined();
    expect(await redis.exists(repeatMetaKey)).toBe(0);
  });

  it('(c) is idempotent when run twice, leaving one scheduler per row', async () => {
    const activeQueue = getQueue();

    await registerRepeatableJobs(activeQueue);
    await registerRepeatableJobs(activeQueue);

    const schedulers = await activeQueue.getJobSchedulers();
    expect(schedulers).toHaveLength(REPEATABLE_JOB_SCHEDULE.length);
    expect(schedulers.map(s => s.key).sort()).toEqual(
      REPEATABLE_JOB_SCHEDULE.map(r => r.name).sort()
    );
  });

  it('(d) removes a scheduler with an unknown name along with its delayed job', async () => {
    const activeQueue = getQueue();
    const unknownName = 'stale-removed-scheduled-job';

    await activeQueue.upsertJobScheduler(
      unknownName,
      { pattern: '*/5 * * * *', tz: 'UTC' },
      { name: unknownName, data: {} }
    );

    const delayedBefore = await activeQueue.getDelayed();
    expect(delayedBefore.some(job => job.name === unknownName)).toBe(true);

    await registerRepeatableJobs(activeQueue);

    const schedulers = await activeQueue.getJobSchedulers();
    expect(schedulers).toHaveLength(REPEATABLE_JOB_SCHEDULE.length);
    expect(schedulers.find(s => s.key === unknownName)).toBeUndefined();

    const delayedAfter = await activeQueue.getDelayed();
    expect(delayedAfter.some(job => job.name === unknownName)).toBe(false);
  });

  it('(e) delivers a promoted delayed job to a real Worker and keeps a later next on the scheduler', async () => {
    const activeQueue = getQueue();
    const targetName = SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION;
    const receivedNames: string[] = [];

    await registerRepeatableJobs(activeQueue);

    const schedulerBefore = await activeQueue.getJobScheduler(targetName);
    expect(schedulerBefore).toBeDefined();
    const initialNext = schedulerBefore?.next;
    expect(typeof initialNext).toBe('number');

    const delayedJobs = await activeQueue.getDelayed();
    const targetJob = delayedJobs.find(job => job.name === targetName);
    expect(targetJob).toBeDefined();
    const targetJobId = targetJob?.id;
    expect(targetJobId).toBeDefined();

    const worker = new Worker(
      activeQueue.name,
      async job => {
        receivedNames.push(job.name);
        return Promise.resolve({ ok: true });
      },
      { connection: getConnection() }
    );

    try {
      await worker.waitUntilReady();
      await targetJob!.promote();

      await expect
        .poll(async () => (await activeQueue.getJob(targetJobId!))?.getState(), POLL_OPTS)
        .toBe('completed');

      expect(receivedNames).toContain(targetName);

      const schedulerAfter = await activeQueue.getJobScheduler(targetName);
      expect(schedulerAfter).toBeDefined();
      expect(schedulerAfter?.next).toBeGreaterThan(initialNext!);
    } finally {
      await worker.close();
    }
  });
});
