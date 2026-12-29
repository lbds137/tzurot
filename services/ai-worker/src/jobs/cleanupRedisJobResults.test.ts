/**
 * Unit tests for `cleanupRedisJobResults`.
 * Real-Redis behavior (quiet 2-entry stream + BullMQ 6 `clean`) is pinned in
 * `cleanupRedisJobResults.integration.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
  JOB_RESULTS_STREAM,
} from '@tzurot/common-types/constants/queue';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

import {
  cleanupRedisJobResults,
  REDIS_JOB_CLEAN_BATCH_LIMIT,
  REDIS_JOB_CLEAN_MAX_PASSES,
} from './cleanupRedisJobResults.js';

describe('cleanupRedisJobResults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('trims stream with exact MINID = cutoff and cleans completed and failed jobs by 24h age', async () => {
    const nowMs = Date.UTC(2026, 11, 29, 12, 0, 0);
    const xtrim = vi.fn().mockResolvedValue(2);
    const clean = vi
      .fn()
      .mockResolvedValueOnce(['c-1'])
      .mockResolvedValueOnce(['f-1', 'f-2', 'f-3']);

    const result = await cleanupRedisJobResults(
      { clean } as unknown as Pick<Queue, 'clean'>,
      { xtrim } as unknown as Pick<Redis, 'xtrim'>,
      { nowMs }
    );

    expect(xtrim).toHaveBeenCalledWith(
      JOB_RESULTS_STREAM.NAME,
      'MINID',
      '=',
      `${nowMs - JOB_RESULTS_STREAM.MAX_AGE_MS}-0`
    );
    expect(clean).toHaveBeenNthCalledWith(
      1,
      AI_REPLY_COMPLETED_RETENTION.age * 1000,
      REDIS_JOB_CLEAN_BATCH_LIMIT,
      'completed'
    );
    expect(clean).toHaveBeenNthCalledWith(
      2,
      AI_REPLY_FAILED_RETENTION.age * 1000,
      REDIS_JOB_CLEAN_BATCH_LIMIT,
      'failed'
    );
    expect(result).toEqual({
      streamTrimmed: 2,
      completedCleaned: 1,
      failedCleaned: 3,
      completedHitPassCap: false,
      failedHitPassCap: false,
    });
    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('loops across full batches and warns when hitting REDIS_JOB_CLEAN_MAX_PASSES', async () => {
    const fullBatch = Array.from({ length: REDIS_JOB_CLEAN_BATCH_LIMIT }, (_, i) => `j-${i}`);
    const xtrim = vi.fn().mockResolvedValue(0);
    const clean = vi.fn().mockImplementation((_grace, _limit, type: string) => {
      if (type === 'completed') {
        return Promise.resolve(fullBatch);
      }
      return Promise.resolve([]);
    });

    const result = await cleanupRedisJobResults(
      { clean } as unknown as Pick<Queue, 'clean'>,
      { xtrim } as unknown as Pick<Redis, 'xtrim'>,
      { nowMs: Date.UTC(2026, 11, 29, 12, 0, 0) }
    );

    expect(result).toEqual({
      streamTrimmed: 0,
      completedCleaned: REDIS_JOB_CLEAN_BATCH_LIMIT * REDIS_JOB_CLEAN_MAX_PASSES,
      failedCleaned: 0,
      completedHitPassCap: true,
      failedHitPassCap: false,
    });
    expect(clean).toHaveBeenCalledTimes(REDIS_JOB_CLEAN_MAX_PASSES + 1);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });

  it('returns zeros and logs debug when nothing is expired', async () => {
    const xtrim = vi.fn().mockResolvedValue(0);
    const clean = vi.fn().mockResolvedValue([]);

    const result = await cleanupRedisJobResults(
      { clean } as unknown as Pick<Queue, 'clean'>,
      { xtrim } as unknown as Pick<Redis, 'xtrim'>,
      { nowMs: Date.UTC(2026, 11, 29, 12, 0, 0) }
    );

    expect(result).toEqual({
      streamTrimmed: 0,
      completedCleaned: 0,
      failedCleaned: 0,
      completedHitPassCap: false,
      failedHitPassCap: false,
    });
    expect(mockLogger.debug).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).not.toHaveBeenCalled();
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it('propagates xtrim and queue.clean rejections', async () => {
    const clean = vi.fn().mockResolvedValue([]);
    await expect(
      cleanupRedisJobResults(
        { clean } as unknown as Pick<Queue, 'clean'>,
        { xtrim: vi.fn().mockRejectedValue(new Error('xtrim boom')) } as unknown as Pick<
          Redis,
          'xtrim'
        >
      )
    ).rejects.toThrow('xtrim boom');

    await expect(
      cleanupRedisJobResults(
        { clean: vi.fn().mockRejectedValue(new Error('clean boom')) } as unknown as Pick<
          Queue,
          'clean'
        >,
        { xtrim: vi.fn().mockResolvedValue(0) } as unknown as Pick<Redis, 'xtrim'>
      )
    ).rejects.toThrow('clean boom');
  });
});
