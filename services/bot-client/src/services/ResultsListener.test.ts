/**
 * Tests for ResultsListener
 *
 * Tests the critical JobResult construction logic from Redis Stream messages.
 * Focus: Ensuring the bug where `result` field was missing is prevented.
 *
 * Uses ioredis (unified Redis client for all services - BullMQ requires it anyway)
 */

import { describe, it, expect, vi } from 'vitest';
import { Redis } from 'ioredis';
import { ResultsListener } from './ResultsListener.js';
import { JobStatus } from '@tzurot/common-types/constants/queue';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';

/**
 * Local interface for documenting the expected JobResult structure
 * as constructed by ResultsListener
 */
interface JobResultForTest {
  jobId: string;
  status: JobStatus;
  result?: LLMGenerationResult;
}

// Mock ioredis to prevent actual connections during tests. The factory must
// stay CONSTRUCTIBLE (a `function`, not an arrow): ResultsListener's
// constructor does `new IORedis(...)`, and an arrow impl has no [[Construct]]
// slot, so `new (vi.fn(arrow))()` throws "is not a constructor".
vi.mock('ioredis', () => ({
  Redis: vi.fn(function mockRedisCtor() {
    return {
      on: vi.fn(),
      connect: vi.fn().mockResolvedValue(undefined),
      quit: vi.fn().mockResolvedValue(undefined),
      xgroup: vi.fn().mockResolvedValue(undefined),
      xautoclaim: vi.fn().mockResolvedValue(['0-0', [], []]),
      xreadgroup: vi.fn().mockResolvedValue(null),
      xack: vi.fn().mockResolvedValue(1),
    };
  }),
}));

// Mock getConfig so the constructor finds a valid REDIS_URL (carrying a /1 db
// suffix) without environment setup. Same pattern as JobFailureListener.test.ts.
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      REDIS_URL: 'redis://localhost:6379/1',
    }),
  };
});

describe('ResultsListener - JobResult Construction', () => {
  /**
   * This test documents the CRITICAL BUG that was fixed:
   * ResultsListener was parsing the Redis Stream's `result` field
   * (which is just the inner result object) and treating it as a complete JobResult.
   *
   * This caused MessageHandler to error with "Job result missing result data".
   */
  describe('JobResult construction from Redis Stream data', () => {
    it('should construct JobResult with nested result object', () => {
      // This is what comes from Redis Stream
      const redisMessage = {
        jobId: 'job-123',
        requestId: 'req-123',
        result: JSON.stringify({
          // ← This is a JSON string!
          content: 'AI response text',
          success: true,
          metadata: {
            modelUsed: 'anthropic/claude-sonnet-4.5',
            tokensIn: 800,
            tokensOut: 200,
          },
        }),
        completedAt: '2025-11-15T08:00:00.000Z',
      };

      // Parse inner result (what was in the bug: we stopped here and called this JobResult)
      const parsedResult = JSON.parse(redisMessage.result);

      // ❌ WRONG (the bug we fixed):
      // const jobResult: JobResultForTest = parsedResult;
      // This gives: { content: "...", success: true, metadata: {...} }
      // Missing: jobId, status, and result is not nested!

      // ✅ CORRECT (what we fixed it to):
      const jobResult: JobResultForTest = {
        jobId: redisMessage.jobId,
        status: JobStatus.Completed,
        result: parsedResult, // ← Now properly nested!
      };

      // Verify structure matches TypeScript interface
      expect(jobResult).toEqual({
        jobId: 'job-123',
        status: JobStatus.Completed,
        result: {
          content: 'AI response text',
          success: true,
          metadata: {
            modelUsed: 'anthropic/claude-sonnet-4.5',
            tokensIn: 800,
            tokensOut: 200,
          },
        },
      });

      // Verify the bug is fixed: result field exists and is nested
      expect(jobResult.result).toBeDefined();
      expect(jobResult.result?.content).toBe('AI response text');
    });

    it('should handle minimal result data', () => {
      const redisMessage = {
        jobId: 'job-456',
        requestId: 'req-456',
        result: JSON.stringify({
          content: 'Minimal response',
        }),
        completedAt: '2025-11-15T08:01:00.000Z',
      };

      const parsedResult = JSON.parse(redisMessage.result);
      const jobResult: JobResultForTest = {
        jobId: redisMessage.jobId,
        status: JobStatus.Completed,
        result: parsedResult,
      };

      expect(jobResult.result?.content).toBe('Minimal response');
    });

    it('should handle full result data with all optional fields', () => {
      const redisMessage = {
        jobId: 'job-789',
        requestId: 'req-789',
        result: JSON.stringify({
          content: 'Full response',
          attachmentDescriptions: '[Image: cat.jpg]\nA cute cat',
          referencedMessagesDescriptions: '[Previous message]',
          metadata: {
            modelUsed: 'anthropic/claude-sonnet-4.5',
            tokensIn: 1500,
            tokensOut: 500,
            processingTimeMs: 5000,
            retrievedMemories: 10,
          },
        }),
        completedAt: '2025-11-15T08:02:00.000Z',
      };

      const parsedResult = JSON.parse(redisMessage.result);
      const jobResult: JobResultForTest = {
        jobId: redisMessage.jobId,
        status: JobStatus.Completed,
        result: parsedResult,
      };

      expect(jobResult.result).toEqual({
        content: 'Full response',
        attachmentDescriptions: '[Image: cat.jpg]\nA cute cat',
        referencedMessagesDescriptions: '[Previous message]',
        metadata: {
          modelUsed: 'anthropic/claude-sonnet-4.5',
          tokensIn: 1500,
          tokensOut: 500,
          processingTimeMs: 5000,
          retrievedMemories: 10,
        },
      });
    });

    it('should demonstrate the bug that MessageHandler was catching', () => {
      // Simulate what the bug was doing
      const redisMessage = {
        jobId: 'job-bug',
        requestId: 'req-bug',
        result: JSON.stringify({
          content: 'Response',
          success: true,
        }),
        completedAt: '2025-11-15T08:00:00.000Z',
      };

      // ❌ THE BUG: Treating parsed result as JobResultForTest
      const buggyJobResult = JSON.parse(redisMessage.result) as JobResultForTest;

      // This is what MessageHandler was checking:
      const result = buggyJobResult.result;

      // This would be undefined! (the bug)
      expect(result).toBeUndefined();

      // ✅ THE FIX: Proper construction
      const fixedJobResult: JobResultForTest = {
        jobId: redisMessage.jobId,
        status: JobStatus.Completed,
        result: JSON.parse(redisMessage.result),
      };

      // Now result exists!
      expect(fixedJobResult.result).toBeDefined();
      expect(fixedJobResult.result?.content).toBe('Response');
    });
  });

  describe('Redis Stream message structure', () => {
    it('should match expected Redis xadd format', () => {
      // This is what ai-worker publishes (ioredis varargs format):
      // await redis.xadd('job-results', '*',
      //   'jobId', jobId,
      //   'requestId', requestId,
      //   'result', JSON.stringify(result),
      //   'completedAt', new Date().toISOString()
      // );

      const expectedStructure = {
        jobId: expect.any(String),
        requestId: expect.any(String),
        result: expect.any(String), // ← Must be JSON string!
        completedAt: expect.any(String),
      };

      const actualMessage = {
        jobId: 'job-123',
        requestId: 'req-123',
        result: JSON.stringify({ content: 'test' }),
        completedAt: '2025-11-15T08:00:00.000Z',
      };

      expect(actualMessage).toMatchObject(expectedStructure);
      expect(typeof actualMessage.result).toBe('string');
    });
  });

  describe('Redis connection construction', () => {
    it('passes db 1 from the REDIS_URL pathname to the ioredis constructor', () => {
      vi.mocked(Redis).mockClear();

      new ResultsListener();

      // The mock factory is `Redis: vi.fn(() => ({...}))`, so the constructor
      // options bag is the first entry of the recorded call args.
      const lastCall = vi.mocked(Redis).mock.calls.at(-1);
      expect(lastCall).toBeDefined();
      const opts = (lastCall as unknown as [Record<string, unknown>])[0];
      expect(opts.db).toBe(1);
    });
  });

  describe('startup consumer identity and boot-time PEL claim', () => {
    interface MockRedisInstance {
      on: ReturnType<typeof vi.fn>;
      connect: ReturnType<typeof vi.fn>;
      quit: ReturnType<typeof vi.fn>;
      xgroup: ReturnType<typeof vi.fn>;
      xautoclaim: ReturnType<typeof vi.fn>;
      xreadgroup: ReturnType<typeof vi.fn>;
      xack: ReturnType<typeof vi.fn>;
    }

    function getLastMockRedis(): MockRedisInstance {
      const result = vi.mocked(Redis).mock.results.at(-1);
      if (result === undefined || result.type !== 'return') {
        throw new Error('Expected mocked Redis constructor to have returned an instance');
      }
      return result.value as unknown as MockRedisInstance;
    }

    it('uses fixed consumer name bot-client-primary in xautoclaim and xreadgroup', async () => {
      const listener = new ResultsListener();
      const redis = getLastMockRedis();
      const pidConsumer = `bot-${process.pid}`;

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));
        // Yield so consumeLoop advances from pending ('0') read to new ('>') read
        await Promise.resolve();

        expect(redis.xautoclaim).toHaveBeenCalled();
        const autoclaimConsumer = redis.xautoclaim.mock.calls[0]?.[2];
        expect(autoclaimConsumer).toBe('bot-client-primary');
        expect(autoclaimConsumer).not.toBe(pidConsumer);

        expect(redis.xreadgroup.mock.calls.length).toBeGreaterThanOrEqual(2);
        const pendingReadCall = redis.xreadgroup.mock.calls.find(call => call.at(-1) === '0');
        const newReadCall = redis.xreadgroup.mock.calls.find(call => call.at(-1) === '>');
        expect(pendingReadCall?.[2]).toBe('bot-client-primary');
        expect(pendingReadCall?.[2]).not.toBe(pidConsumer);
        expect(newReadCall?.[2]).toBe('bot-client-primary');
        expect(newReadCall?.[2]).not.toBe(pidConsumer);
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('calls xautoclaim on startup before xreadgroup with expected arguments', async () => {
      const listener = new ResultsListener();
      const redis = getLastMockRedis();
      let xreadgroupCallsDuringAutoclaim = -1;

      redis.xautoclaim.mockImplementationOnce(async () => {
        xreadgroupCallsDuringAutoclaim = redis.xreadgroup.mock.calls.length;
        return ['0-0', [], []];
      });

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));

        expect(redis.xautoclaim).toHaveBeenCalledTimes(1);
        expect(redis.xautoclaim).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          'bot-client-primary',
          60_000,
          '0-0',
          'COUNT',
          100,
          'JUSTID'
        );
        expect(xreadgroupCallsDuringAutoclaim).toBe(0);
        expect(redis.xgroup.mock.invocationCallOrder[0]).toBeLessThan(
          redis.xautoclaim.mock.invocationCallOrder[0]
        );
        expect(redis.xautoclaim.mock.invocationCallOrder[0]).toBeLessThan(
          redis.xreadgroup.mock.invocationCallOrder[0]
        );
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('follows multi-batch xautoclaim pagination until cursor returns 0-0', async () => {
      const listener = new ResultsListener();
      const redis = getLastMockRedis();

      redis.xautoclaim
        .mockResolvedValueOnce(['1700000000001-0', ['1700000000000-0'], []])
        .mockResolvedValueOnce(['1700000000002-0', ['1700000000001-0'], []])
        .mockResolvedValueOnce(['0-0', ['1700000000002-0'], []]);

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));

        expect(redis.xautoclaim).toHaveBeenCalledTimes(3);
        expect(redis.xautoclaim).toHaveBeenNthCalledWith(
          1,
          'job-results',
          'bot-client-results',
          'bot-client-primary',
          60_000,
          '0-0',
          'COUNT',
          100,
          'JUSTID'
        );
        expect(redis.xautoclaim).toHaveBeenNthCalledWith(
          2,
          'job-results',
          'bot-client-results',
          'bot-client-primary',
          60_000,
          '1700000000001-0',
          'COUNT',
          100,
          'JUSTID'
        );
        expect(redis.xautoclaim).toHaveBeenNthCalledWith(
          3,
          'job-results',
          'bot-client-results',
          'bot-client-primary',
          60_000,
          '1700000000002-0',
          'COUNT',
          100,
          'JUSTID'
        );
        expect(redis.xautoclaim.mock.invocationCallOrder[2]).toBeLessThan(
          redis.xreadgroup.mock.invocationCallOrder[0]
        );
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('stops cleanly at MAX_AUTOCLAIM_BATCHES (100) when cursor never returns 0-0', async () => {
      const listener = new ResultsListener();
      const redis = getLastMockRedis();
      let batch = 0;

      redis.xautoclaim.mockImplementation(async () => {
        batch += 1;
        return [`1700000000000-${batch}`, [`1700000000000-${batch}`], []];
      });

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));

        expect(redis.xautoclaim).toHaveBeenCalledTimes(100);
        expect(redis.xautoclaim.mock.calls[0]?.[4]).toBe('0-0');
        expect(redis.xautoclaim.mock.calls[1]?.[4]).toBe('1700000000000-1');
        expect(redis.xautoclaim.mock.calls[99]?.[4]).toBe('1700000000000-99');
        expect(redis.xreadgroup).toHaveBeenCalled();
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });
  });
});
