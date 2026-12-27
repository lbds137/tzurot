/**
 * Tests for ResultsListener
 *
 * Tests the critical JobResult construction logic from Redis Stream messages,
 * startup consumer identity, PEL recovery, poison-entry handling, and single-
 * active-consumer lease coordination.
 *
 * Uses ioredis (unified Redis client for all services - BullMQ requires it anyway)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Redis } from 'ioredis';
import { JobStatus } from '@tzurot/common-types/constants/queue';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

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
      disconnect: vi.fn(),
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
      xgroup: vi.fn().mockResolvedValue(undefined),
      xautoclaim: vi.fn().mockResolvedValue(['0-0', [], []]),
      xreadgroup: vi.fn().mockResolvedValue(null),
      xack: vi.fn().mockResolvedValue(1),
      xpending: vi.fn().mockResolvedValue([]),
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

import { ResultsListener } from './ResultsListener.js';

/**
 * Local interface for documenting the expected JobResult structure
 * as constructed by ResultsListener
 */
interface JobResultForTest {
  jobId: string;
  status: JobStatus;
  result?: LLMGenerationResult;
}

interface MockRedisInstance {
  on: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  eval: ReturnType<typeof vi.fn>;
  xgroup: ReturnType<typeof vi.fn>;
  xautoclaim: ReturnType<typeof vi.fn>;
  xreadgroup: ReturnType<typeof vi.fn>;
  xack: ReturnType<typeof vi.fn>;
  xpending: ReturnType<typeof vi.fn>;
}

function getLastMockRedisClients(): {
  streamRedis: MockRedisInstance;
  leaseRedis: MockRedisInstance;
} {
  const results = vi.mocked(Redis).mock.results;
  const streamResult = results.at(-2);
  const leaseResult = results.at(-1);
  if (
    streamResult === undefined ||
    streamResult.type !== 'return' ||
    leaseResult === undefined ||
    leaseResult.type !== 'return'
  ) {
    throw new Error('Expected mocked Redis constructor to have returned stream and lease clients');
  }
  return {
    streamRedis: streamResult.value as unknown as MockRedisInstance,
    leaseRedis: leaseResult.value as unknown as MockRedisInstance,
  };
}

function getLastStreamRedis(): MockRedisInstance {
  return getLastMockRedisClients().streamRedis;
}

function createDeferred<T = unknown>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStreamEntry(
  messageId: string,
  jobId: string,
  content: string
): [string, [string, string[]][]] {
  return [
    'job-results',
    [
      [
        messageId,
        [
          'jobId',
          jobId,
          'requestId',
          `req-${jobId}`,
          'result',
          JSON.stringify({ content, success: true }),
          'completedAt',
          '2025-11-15T08:00:00.000Z',
        ],
      ],
    ],
  ];
}

describe('ResultsListener - JobResult Construction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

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

    it('passes protocol 2 (RESP2) to both constructed ioredis clients', () => {
      vi.mocked(Redis).mockClear();

      new ResultsListener();

      const calls = vi.mocked(Redis).mock.calls;
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        const opts = (call as unknown as [Record<string, unknown>])[0];
        expect(opts.protocol).toBe(2);
      }
    });
  });

  describe('startup consumer identity and boot-time PEL claim', () => {
    it('uses fixed consumer name bot-client-primary in xautoclaim and xreadgroup', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));
        // Yield so consumeLoop advances from pending ('0') read to new ('>') read
        await Promise.resolve();

        expect(redis.xautoclaim).toHaveBeenCalled();
        const autoclaimConsumer = redis.xautoclaim.mock.calls[0]?.[2];
        expect(autoclaimConsumer).toBe('bot-client-primary');

        expect(redis.xreadgroup.mock.calls.length).toBeGreaterThanOrEqual(2);
        const pendingReadCall = redis.xreadgroup.mock.calls.find(call => call.at(-1) === '0');
        const newReadCall = redis.xreadgroup.mock.calls.find(call => call.at(-1) === '>');
        expect(pendingReadCall?.[2]).toBe('bot-client-primary');
        expect(newReadCall?.[2]).toBe('bot-client-primary');
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('calls xautoclaim on startup before xreadgroup with expected arguments', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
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

    it('follows multi-batch xautoclaim pagination until cursor returns 0-0 and logs claimedCount', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();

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
        expect(mockLogger.info).toHaveBeenCalledWith(
          {
            consumer: 'bot-client-primary',
            group: 'bot-client-results',
            claimedCount: 3,
          },
          'Claimed idle pending job results on startup'
        );
        expect(mockLogger.warn).not.toHaveBeenCalled();
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('stops cleanly at MAX_AUTOCLAIM_BATCHES (100) and logs truncation warning', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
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
        expect(mockLogger.warn).toHaveBeenCalledWith(
          {
            consumer: 'bot-client-primary',
            group: 'bot-client-results',
            batches: 100,
            claimedCount: 100,
          },
          'Reached max XAUTOCLAIM batch limit on startup; remaining idle entries left unclaimed'
        );
        expect(mockLogger.info).toHaveBeenCalledWith(
          {
            consumer: 'bot-client-primary',
            group: 'bot-client-results',
            claimedCount: 100,
          },
          'Claimed idle pending job results on startup'
        );
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('treats boot-time xautoclaim error as best-effort and still starts consumeLoop', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const claimError = new Error('ERR xautoclaim failed');
      redis.xautoclaim.mockRejectedValueOnce(claimError);

      try {
        await expect(listener.start(vi.fn().mockResolvedValue(undefined))).resolves.toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledWith(
          {
            err: claimError,
            consumer: 'bot-client-primary',
            group: 'bot-client-results',
          },
          'XAUTOCLAIM failed; continuing with consume loop'
        );
        expect(redis.xreadgroup).toHaveBeenCalled();
      } finally {
        await listener.stop();
        await Promise.resolve();
      }
    });

    it('suppresses xautoclaim error warning when listener has already stopped', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const claimStarted = createDeferred<void>();
      const claimDeferred = createDeferred<[string, string[], string[]]>();

      redis.xautoclaim.mockImplementationOnce(async () => {
        claimStarted.resolve(undefined);
        return claimDeferred.promise;
      });

      const startPromise = listener.start(vi.fn().mockResolvedValue(undefined));
      await claimStarted.promise;

      await listener.stop();
      claimDeferred.reject(new Error('Connection is closed'));
      await startPromise;

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });

  describe('pending poison-entry handling, retries, and pagination', () => {
    it('immediately ACKs trimmed (null fields), missing/blank jobId, missing-result, and unparseable JSON entries without invoking onResult', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const onResult = vi.fn().mockResolvedValue(undefined);
      const done = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      redis.xreadgroup
        .mockResolvedValueOnce([
          [
            'job-results',
            [
              ['1700000000001-0', null],
              ['1700000000002-0', ['jobId', 'job-bad-json', 'result', '{not-valid-json']],
              ['1700000000003-0', ['jobId', 'job-missing-result']],
              ['1700000000004-0', ['result', JSON.stringify({ content: 'no job id' })]],
              [
                '1700000000005-0',
                ['jobId', '   ', 'result', JSON.stringify({ content: 'blank job id' })],
              ],
            ],
          ],
        ])
        .mockImplementation(async () => {
          done.resolve(undefined);
          return holdBlock.promise;
        });

      try {
        await listener.start(onResult);
        await done.promise;

        expect(onResult).not.toHaveBeenCalled();
        expect(redis.xack).toHaveBeenCalledTimes(5);
        expect(redis.xack).toHaveBeenNthCalledWith(
          1,
          'job-results',
          'bot-client-results',
          '1700000000001-0'
        );
        expect(redis.xack).toHaveBeenNthCalledWith(
          2,
          'job-results',
          'bot-client-results',
          '1700000000002-0'
        );
        expect(redis.xack).toHaveBeenNthCalledWith(
          3,
          'job-results',
          'bot-client-results',
          '1700000000003-0'
        );
        expect(redis.xack).toHaveBeenNthCalledWith(
          4,
          'job-results',
          'bot-client-results',
          '1700000000004-0'
        );
        expect(redis.xack).toHaveBeenNthCalledWith(
          5,
          'job-results',
          'bot-client-results',
          '1700000000005-0'
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
          { messageId: '1700000000001-0' },
          'Acknowledging trimmed/null Redis Stream entry'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { err: expect.any(Error), messageId: '1700000000002-0', jobId: 'job-bad-json' },
          'Acknowledging unparseable job result entry'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { err: expect.any(Error), messageId: '1700000000003-0', jobId: 'job-missing-result' },
          'Acknowledging unparseable job result entry'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { messageId: '1700000000004-0', jobId: undefined },
          'Acknowledging job result entry with missing jobId'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { messageId: '1700000000005-0', jobId: '   ' },
          'Acknowledging job result entry with missing jobId'
        );
      } finally {
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('retries failing onResult while deliveryCount < 5 and dead-letters/ACKs once deliveryCount >= 5', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const deliveryError = new Error('Discord delivery error');
      const onResult = vi.fn().mockRejectedValue(deliveryError);
      const done = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      // Pass 1 pending: id-retry with XPENDING deliveryCount = 4 -> should NOT ACK
      // Pass 1 new ('>'): null
      // Pass 2 pending (cursor id-retry): empty -> resets cursor to '0'
      // Pass 2 new ('>' BLOCK): null
      // Pass 3 pending (cursor '0'): id-retry with XPENDING deliveryCount = 5 -> dead-letter & ACK
      redis.xpending
        .mockResolvedValueOnce([['1700000000010-0', 'bot-client-primary', 1000, 4]])
        .mockResolvedValueOnce([['1700000000010-0', 'bot-client-primary', 2000, 5]]);

      redis.xreadgroup
        .mockResolvedValueOnce([makeStreamEntry('1700000000010-0', 'job-retry', 'hello')])
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce([['job-results', []]])
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce([makeStreamEntry('1700000000010-0', 'job-retry', 'hello')])
        .mockImplementation(async () => {
          done.resolve(undefined);
          return holdBlock.promise;
        });

      try {
        await listener.start(onResult);
        await done.promise;

        expect(onResult).toHaveBeenCalledTimes(2);
        expect(redis.xpending).toHaveBeenCalledTimes(2);
        expect(redis.xpending).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000010-0',
          '1700000000010-0',
          1
        );
        // Only ACKed on the 5th attempt, not the 4th
        expect(redis.xack).toHaveBeenCalledTimes(1);
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000010-0'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          { err: deliveryError, messageId: '1700000000010-0', attempts: 4 },
          'Error processing message - will retry'
        );
        expect(mockLogger.error).toHaveBeenCalledWith(
          {
            err: deliveryError,
            messageId: '1700000000010-0',
            jobId: 'job-retry',
            attempts: 5,
          },
          'Dropping job result after max delivery attempts'
        );
      } finally {
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('falls back to in-memory attempt counter when XPENDING fails or returns empty', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const onResult = vi.fn().mockRejectedValue(new Error('Persistent failure'));
      const done = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      redis.xpending.mockRejectedValueOnce(new Error('XPENDING error')).mockResolvedValue([]);

      let pendingReads = 0;
      redis.xreadgroup.mockImplementation(async (...args: unknown[]) => {
        const cursor = args.at(-1);
        if (cursor === '>') {
          if (pendingReads >= 5) {
            done.resolve(undefined);
            return holdBlock.promise;
          }
          return null;
        }
        if (cursor === '0') {
          pendingReads += 1;
          return [makeStreamEntry('1700000000020-0', 'job-fallback', 'retry me')];
        }
        // Cursor > '0' returns empty so next pass resets to '0'
        return [['job-results', []]];
      });

      try {
        await listener.start(onResult);
        await done.promise;

        expect(onResult).toHaveBeenCalledTimes(5);
        expect(redis.xack).toHaveBeenCalledTimes(1);
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000020-0'
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
          { err: expect.any(Error), messageId: '1700000000020-0' },
          'Failed to query XPENDING delivery count; falling back to in-memory counter'
        );
      } finally {
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('advances pendingCursor past an un-ACKed failing entry and skips BLOCK while draining pending backlog', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const onResult = vi.fn(async (jobId: string) => {
        if (jobId === 'job-failing') {
          throw new Error('Transient handler error');
        }
      });
      const done = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      redis.xpending.mockResolvedValue([['1700000000100-0', 'bot-client-primary', 500, 1]]);

      redis.xreadgroup
        // Pass 1 pending ('0'): returns failing entry id-100
        .mockResolvedValueOnce([makeStreamEntry('1700000000100-0', 'job-failing', 'fail')])
        // Pass 1 new ('>' without BLOCK): null
        .mockResolvedValueOnce(null)
        // Pass 2 pending ('1700000000100-0'): returns later healthy entry id-200
        .mockResolvedValueOnce([makeStreamEntry('1700000000200-0', 'job-healthy', 'ok')])
        // Pass 2 new ('>' without BLOCK): null
        .mockResolvedValueOnce(null)
        // Pass 3 pending ('1700000000200-0'): empty -> resets cursor to '0'
        .mockResolvedValueOnce([['job-results', []]])
        // Pass 3 new ('>' WITH BLOCK 5000): stop here
        .mockImplementation(async () => {
          done.resolve(undefined);
          return holdBlock.promise;
        });

      try {
        await listener.start(onResult);
        await done.promise;

        // Pending reads used COUNT 100 and paged from '0' -> '1700000000100-0' -> '1700000000200-0'
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          1,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          100,
          'STREAMS',
          'job-results',
          '0'
        );
        // Pass 1 '>' skipped BLOCK while draining pending backlog
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          2,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          10,
          'STREAMS',
          'job-results',
          '>'
        );
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          3,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          100,
          'STREAMS',
          'job-results',
          '1700000000100-0'
        );
        // Pass 2 '>' skipped BLOCK
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          4,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          10,
          'STREAMS',
          'job-results',
          '>'
        );
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          5,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          100,
          'STREAMS',
          'job-results',
          '1700000000200-0'
        );
        // Pass 3 '>' restored BLOCK 5000 once pending cursor reset to '0'
        expect(redis.xreadgroup).toHaveBeenNthCalledWith(
          6,
          'GROUP',
          'bot-client-results',
          'bot-client-primary',
          'COUNT',
          10,
          'BLOCK',
          5000,
          'STREAMS',
          'job-results',
          '>'
        );

        // Failing entry stayed un-ACKed, while later pending entry was delivered and ACKed
        expect(onResult).toHaveBeenCalledWith('job-failing', { content: 'fail', success: true });
        expect(onResult).toHaveBeenCalledWith('job-healthy', { content: 'ok', success: true });
        expect(redis.xack).toHaveBeenCalledTimes(1);
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000200-0'
        );
      } finally {
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });
  });

  describe('overlapping consumer lease coordination', () => {
    it('resolves start() immediately when lease is held, consumes once acquired, and releases on stop()', async () => {
      vi.useFakeTimers();

      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const holdBlock = createDeferred<null>();

      // First two attempts see another instance holding the lease; third succeeds
      leaseRedis.set
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce('OK');

      streamRedis.xreadgroup.mockImplementation(async (...args: unknown[]) => {
        if (args.at(-1) === '>') {
          return holdBlock.promise;
        }
        return [['job-results', []]];
      });

      try {
        await expect(listener.start(vi.fn().mockResolvedValue(undefined))).resolves.toBeUndefined();

        expect(leaseRedis.set).toHaveBeenCalledTimes(1);
        expect(streamRedis.xautoclaim).not.toHaveBeenCalled();
        expect(streamRedis.xreadgroup).not.toHaveBeenCalled();
        expect(mockLogger.info).toHaveBeenCalledWith(
          { consumer: 'bot-client-primary' },
          'Consumer lease held by another instance; waiting before consuming'
        );

        // First retry still returns null -> still waiting
        await vi.advanceTimersByTimeAsync(1_000);
        expect(leaseRedis.set).toHaveBeenCalledTimes(2);
        expect(streamRedis.xautoclaim).not.toHaveBeenCalled();
        expect(streamRedis.xreadgroup).not.toHaveBeenCalled();

        // Second retry returns 'OK' -> claims idle entries and starts consuming
        await vi.advanceTimersByTimeAsync(1_000);
        expect(leaseRedis.set).toHaveBeenCalledTimes(3);
        expect(streamRedis.xautoclaim).toHaveBeenCalledTimes(1);
        expect(streamRedis.xreadgroup).toHaveBeenCalled();

        const leaseToken = leaseRedis.set.mock.calls[0]?.[1];
        expect(typeof leaseToken).toBe('string');

        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;

        expect(leaseRedis.eval).toHaveBeenCalledWith(
          expect.stringContaining('DEL'),
          1,
          'bot-client:results-listener:lease',
          leaseToken
        );
        expect(streamRedis.disconnect).toHaveBeenCalledTimes(1);
        expect(leaseRedis.quit).toHaveBeenCalledTimes(1);
      } finally {
        holdBlock.resolve(null);
      }
    });

    it('renews lease periodically and re-enters acquisition if renewal reports lost ownership', async () => {
      vi.useFakeTimers();

      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const firstBlock = createDeferred<null>();
      const secondBlock = createDeferred<null>();
      let blockCalls = 0;

      leaseRedis.set.mockResolvedValueOnce('OK').mockResolvedValueOnce('OK');
      // Renewal returns 0 (lost ownership), then shutdown release returns 1
      leaseRedis.eval.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

      streamRedis.xreadgroup.mockImplementation(async (...args: unknown[]) => {
        if (args.at(-1) === '>') {
          blockCalls += 1;
          return blockCalls === 1 ? firstBlock.promise : secondBlock.promise;
        }
        return [['job-results', []]];
      });

      try {
        await listener.start(vi.fn().mockResolvedValue(undefined));
        await Promise.resolve();

        expect(streamRedis.xautoclaim).toHaveBeenCalledTimes(1);
        const leaseToken = leaseRedis.set.mock.calls[0]?.[1];

        // Advance to renewal interval -> eval returns 0 -> lease dropped
        await vi.advanceTimersByTimeAsync(10_000);
        expect(leaseRedis.eval).toHaveBeenCalledWith(
          expect.stringContaining('PEXPIRE'),
          1,
          'bot-client:results-listener:lease',
          leaseToken,
          '30000'
        );
        expect(mockLogger.warn).toHaveBeenCalledWith(
          { consumer: 'bot-client-primary' },
          'Lost consumer lease during renewal; pausing consumption until re-acquired'
        );

        // Unblock the in-flight xreadgroup so consumeLoop notices !hasLease and re-acquires
        firstBlock.resolve(null);
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(1_000);

        expect(leaseRedis.set).toHaveBeenCalledTimes(2);
        expect(streamRedis.xautoclaim).toHaveBeenCalledTimes(2);
        expect(blockCalls).toBe(2);
      } finally {
        const stopPromise = listener.stop();
        firstBlock.resolve(null);
        secondBlock.resolve(null);
        await stopPromise;
      }
    });

    it('stops mid-batch on stop() and waits for in-flight onResult before releasing the lease', async () => {
      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const firstStarted = createDeferred<void>();
      const firstFinish = createDeferred<void>();
      const events: string[] = [];

      const onResult = vi.fn(async (jobId: string) => {
        events.push(`onResult:start:${jobId}`);
        if (jobId === 'job-1') {
          firstStarted.resolve(undefined);
          await firstFinish.promise;
        }
        events.push(`onResult:end:${jobId}`);
      });

      leaseRedis.eval.mockImplementation(async (...args: unknown[]) => {
        if (typeof args[0] === 'string' && args[0].includes('DEL')) {
          events.push('lease:release');
        }
        return 1;
      });

      streamRedis.xreadgroup.mockResolvedValueOnce([
        [
          'job-results',
          [
            [
              '1700000000301-0',
              [
                'jobId',
                'job-1',
                'requestId',
                'req-job-1',
                'result',
                JSON.stringify({ content: 'first', success: true }),
                'completedAt',
                '2025-11-15T08:00:00.000Z',
              ],
            ],
            [
              '1700000000302-0',
              [
                'jobId',
                'job-2',
                'requestId',
                'req-job-2',
                'result',
                JSON.stringify({ content: 'second', success: true }),
                'completedAt',
                '2025-11-15T08:00:00.000Z',
              ],
            ],
          ],
        ],
      ]);

      await listener.start(onResult);
      await firstStarted.promise;

      const stopPromise = listener.stop();
      // Yield microtasks so an unguarded immediate release would have fired already
      await Promise.resolve();
      await Promise.resolve();

      expect(leaseRedis.eval).not.toHaveBeenCalled();

      firstFinish.resolve(undefined);
      await stopPromise;

      expect(onResult).toHaveBeenCalledTimes(1);
      expect(onResult).toHaveBeenCalledWith('job-1', { content: 'first', success: true });
      expect(streamRedis.xack).toHaveBeenCalledTimes(1);
      expect(streamRedis.xack).toHaveBeenCalledWith(
        'job-results',
        'bot-client-results',
        '1700000000301-0'
      );
      expect(leaseRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('DEL'),
        1,
        'bot-client:results-listener:lease',
        expect.any(String)
      );
      expect(events).toEqual(['onResult:start:job-1', 'onResult:end:job-1', 'lease:release']);
    });

    it('treats boot-time lease tryAcquire error as best-effort and later acquires and consumes', async () => {
      vi.useFakeTimers();

      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const leaseError = new Error('ERR Redis unavailable');
      const onResult = vi.fn().mockResolvedValue(undefined);
      const holdBlock = createDeferred<null>();

      leaseRedis.set.mockRejectedValueOnce(leaseError).mockResolvedValueOnce('OK');
      streamRedis.xreadgroup
        .mockResolvedValueOnce([makeStreamEntry('1700000000401-0', 'job-after-retry', 'hello')])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await expect(listener.start(onResult)).resolves.toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledWith(
          { err: leaseError, consumer: 'bot-client-primary' },
          'Boot-time consumer lease acquisition failed; waiting before consuming'
        );
        expect(streamRedis.xautoclaim).not.toHaveBeenCalled();
        expect(streamRedis.xreadgroup).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);

        expect(leaseRedis.set).toHaveBeenCalledTimes(2);
        expect(streamRedis.xautoclaim).toHaveBeenCalledTimes(1);
        expect(onResult).toHaveBeenCalledTimes(1);
        expect(onResult).toHaveBeenCalledWith('job-after-retry', {
          content: 'hello',
          success: true,
        });
      } finally {
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('resolves stop() immediately while idle on XREADGROUP BLOCK 5000 without waiting for xreadgroup', async () => {
      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const blockEntered = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      streamRedis.xreadgroup.mockImplementation(async (...args: unknown[]) => {
        if (args.at(-1) === '>') {
          blockEntered.resolve(undefined);
          return holdBlock.promise;
        }
        return [['job-results', []]];
      });

      await listener.start(vi.fn().mockResolvedValue(undefined));
      await blockEntered.promise;

      const leaseToken = leaseRedis.set.mock.calls[0]?.[1];
      expect(typeof leaseToken).toBe('string');

      // stop() must resolve while holdBlock.promise is still pending
      await expect(listener.stop()).resolves.toBeUndefined();

      expect(leaseRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('DEL'),
        1,
        'bot-client:results-listener:lease',
        leaseToken
      );
      expect(streamRedis.disconnect).toHaveBeenCalledTimes(1);
      expect(streamRedis.quit).not.toHaveBeenCalled();
      expect(leaseRedis.quit).toHaveBeenCalledTimes(1);

      // Disconnecting streamRedis can reject the aborted XREADGROUP; consumeLoop exits silently
      holdBlock.reject(new Error('Connection is closed'));
      await Promise.resolve();
      await Promise.resolve();
      expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('logs a warning and releases the lease when stop() drain times out after 6s', async () => {
      vi.useFakeTimers();

      const listener = new ResultsListener();
      const { streamRedis, leaseRedis } = getLastMockRedisClients();
      const onResultStarted = createDeferred<void>();
      const neverFinishingResult = createDeferred<void>();

      const onResult = vi.fn(async () => {
        onResultStarted.resolve(undefined);
        await neverFinishingResult.promise;
      });

      streamRedis.xreadgroup
        .mockResolvedValueOnce([makeStreamEntry('1700000000501-0', 'job-hung', 'slow')])
        .mockResolvedValue(null);

      await listener.start(onResult);
      await onResultStarted.promise;

      let stopped = false;
      const stopPromise = listener.stop().then(() => {
        stopped = true;
      });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(stopped).toBe(false);
      expect(leaseRedis.eval).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await stopPromise;

      expect(stopped).toBe(true);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { timeoutMs: 6_000 },
        'Timed out waiting for in-flight result delivery during shutdown; releasing lease'
      );
      expect(leaseRedis.eval).toHaveBeenCalledWith(
        expect.stringContaining('DEL'),
        1,
        'bot-client:results-listener:lease',
        expect.any(String)
      );
      expect(streamRedis.disconnect).toHaveBeenCalledTimes(1);
      expect(leaseRedis.quit).toHaveBeenCalledTimes(1);
    });
  });

  describe('cross-channel concurrent delivery', () => {
    function makeRawEntry(messageId: string, jobId: string, content: string): [string, string[]] {
      return [
        messageId,
        [
          'jobId',
          jobId,
          'requestId',
          `req-${jobId}`,
          'result',
          JSON.stringify({ content, success: true }),
          'completedAt',
          '2025-11-15T08:00:00.000Z',
        ],
      ];
    }

    it('delivers and ACKs channel B while slow channel A is blocked in the same batch', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const aStarted = createDeferred<void>();
      const finishA = createDeferred<void>();
      const bAcked = createDeferred<void>();
      const aAcked = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      const channelByJob: Record<string, string> = {
        'job-a': 'channel-a',
        'job-b': 'channel-b',
      };

      const onResult = vi.fn(async (jobId: string) => {
        if (jobId === 'job-a') {
          expect(listener.hasInFlightJob('job-a')).toBe(true);
          aStarted.resolve(undefined);
          await finishA.promise;
        }
      });

      redis.xack.mockImplementation(async (_stream: string, _group: string, messageId: string) => {
        if (messageId === '1700000000602-0') {
          bAcked.resolve(undefined);
        }
        if (messageId === '1700000000601-0') {
          aAcked.resolve(undefined);
        }
        return 1;
      });

      redis.xreadgroup
        .mockResolvedValueOnce([
          [
            'job-results',
            [
              makeRawEntry('1700000000601-0', 'job-a', 'slow'),
              makeRawEntry('1700000000602-0', 'job-b', 'fast'),
            ],
          ],
        ])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await listener.start(onResult, {
          resolveChannelKey: jobId => channelByJob[jobId],
        });

        await aStarted.promise;
        await bAcked.promise;

        // Channel B completed and ACKed while channel A is still blocked
        expect(onResult).toHaveBeenCalledWith('job-b', { content: 'fast', success: true });
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000602-0'
        );
        expect(redis.xack).not.toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000601-0'
        );

        finishA.resolve(undefined);
        await aAcked.promise;
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000601-0'
        );
      } finally {
        finishA.resolve(undefined);
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('delivers and ACKs channel B from a subsequent batch while channel A from batch 1 is still blocked', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const aStarted = createDeferred<void>();
      const finishA = createDeferred<void>();
      const bAcked = createDeferred<void>();
      const aAcked = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      const channelByJob: Record<string, string> = {
        'job-a': 'channel-a',
        'job-b': 'channel-b',
      };

      const onResult = vi.fn(async (jobId: string) => {
        if (jobId === 'job-a') {
          expect(listener.hasInFlightJob('job-a')).toBe(true);
          aStarted.resolve(undefined);
          await finishA.promise;
        }
      });

      redis.xack.mockImplementation(async (_stream: string, _group: string, messageId: string) => {
        if (messageId === '1700000000612-0') {
          bAcked.resolve(undefined);
        }
        if (messageId === '1700000000611-0') {
          aAcked.resolve(undefined);
        }
        return 1;
      });

      redis.xreadgroup
        // Pass 1 pending: empty
        .mockResolvedValueOnce([['job-results', []]])
        // Pass 1 new ('>'): slow channel A
        .mockResolvedValueOnce([makeStreamEntry('1700000000611-0', 'job-a', 'slow')])
        // Pass 2 pending: empty
        .mockResolvedValueOnce([['job-results', []]])
        // Pass 2 new ('>'): fast channel B
        .mockResolvedValueOnce([makeStreamEntry('1700000000612-0', 'job-b', 'fast')])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await listener.start(onResult, {
          resolveChannelKey: jobId => channelByJob[jobId],
        });

        await aStarted.promise;
        await bAcked.promise;

        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000612-0'
        );
        expect(redis.xack).not.toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000611-0'
        );

        finishA.resolve(undefined);
        await aAcked.promise;
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000611-0'
        );
      } finally {
        finishA.resolve(undefined);
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('serializes two deliveries in the same channel in order until the first completes and ACKs', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const a1Started = createDeferred<void>();
      const finishA1 = createDeferred<void>();
      const a2Acked = createDeferred<void>();
      const holdBlock = createDeferred<null>();
      const events: string[] = [];

      const onResult = vi.fn(async (jobId: string) => {
        events.push(`start:${jobId}`);
        if (jobId === 'job-a1') {
          a1Started.resolve(undefined);
          await finishA1.promise;
        }
        events.push(`end:${jobId}`);
      });

      redis.xack.mockImplementation(async (_stream: string, _group: string, messageId: string) => {
        events.push(`xack:${messageId}`);
        if (messageId === '1700000000622-0') {
          a2Acked.resolve(undefined);
        }
        return 1;
      });

      redis.xreadgroup
        .mockResolvedValueOnce([
          [
            'job-results',
            [
              makeRawEntry('1700000000621-0', 'job-a1', 'first'),
              makeRawEntry('1700000000622-0', 'job-a2', 'second'),
            ],
          ],
        ])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await listener.start(onResult, {
          resolveChannelKey: () => 'channel-a',
        });

        await a1Started.promise;
        await Promise.resolve();
        await Promise.resolve();

        expect(events).toEqual(['start:job-a1']);

        finishA1.resolve(undefined);
        await a2Acked.promise;

        expect(events).toEqual([
          'start:job-a1',
          'end:job-a1',
          'xack:1700000000621-0',
          'start:job-a2',
          'end:job-a2',
          'xack:1700000000622-0',
        ]);
      } finally {
        finishA1.resolve(undefined);
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('caps concurrent deliveries across distinct channels at maxConcurrency', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const finishA = createDeferred<void>();
      const finishB = createDeferred<void>();
      const finishC = createDeferred<void>();
      const twoStarted = createDeferred<void>();
      const cStarted = createDeferred<void>();
      const allAcked = createDeferred<void>();
      const holdBlock = createDeferred<null>();
      const started: string[] = [];
      let ackCount = 0;

      const channelByJob: Record<string, string> = {
        'job-a': 'channel-a',
        'job-b': 'channel-b',
        'job-c': 'channel-c',
      };

      const onResult = vi.fn(async (jobId: string) => {
        started.push(jobId);
        if (started.length === 2) {
          twoStarted.resolve(undefined);
        }
        if (jobId === 'job-c') {
          cStarted.resolve(undefined);
          await finishC.promise;
          return;
        }
        if (jobId === 'job-a') {
          await finishA.promise;
          return;
        }
        await finishB.promise;
      });

      redis.xack.mockImplementation(async () => {
        ackCount += 1;
        if (ackCount === 3) {
          allAcked.resolve(undefined);
        }
        return 1;
      });

      redis.xreadgroup
        .mockResolvedValueOnce([
          [
            'job-results',
            [
              makeRawEntry('1700000000631-0', 'job-a', 'a'),
              makeRawEntry('1700000000632-0', 'job-b', 'b'),
              makeRawEntry('1700000000633-0', 'job-c', 'c'),
            ],
          ],
        ])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await listener.start(onResult, {
          resolveChannelKey: jobId => channelByJob[jobId],
          maxConcurrency: 2,
        });

        await twoStarted.promise;
        await Promise.resolve();
        await Promise.resolve();

        expect(started).toEqual(['job-a', 'job-b']);

        finishA.resolve(undefined);
        await cStarted.promise;
        expect(started).toEqual(['job-a', 'job-b', 'job-c']);

        finishB.resolve(undefined);
        finishC.resolve(undefined);
        await allAcked.promise;
        expect(redis.xack).toHaveBeenCalledTimes(3);
      } finally {
        finishA.resolve(undefined);
        finishB.resolve(undefined);
        finishC.resolve(undefined);
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });

    it('skips re-dispatching an in-flight messageId on subsequent pending XREADGROUP 0 re-reads while delivering channel B', async () => {
      const listener = new ResultsListener();
      const redis = getLastStreamRedis();
      const aStarted = createDeferred<void>();
      const finishA = createDeferred<void>();
      const bAcked = createDeferred<void>();
      const aAcked = createDeferred<void>();
      const holdBlock = createDeferred<null>();

      const channelByJob: Record<string, string> = {
        'job-a': 'channel-a',
        'job-b': 'channel-b',
      };

      const onResult = vi.fn(async (jobId: string) => {
        if (jobId === 'job-a') {
          expect(listener.hasInFlightJob('job-a')).toBe(true);
          aStarted.resolve(undefined);
          await finishA.promise;
        }
      });

      redis.xack.mockImplementation(async (_stream: string, _group: string, messageId: string) => {
        if (messageId === '1700000000642-0') {
          bAcked.resolve(undefined);
        }
        if (messageId === '1700000000641-0') {
          aAcked.resolve(undefined);
        }
        return 1;
      });

      redis.xreadgroup
        // Pass 1 pending ('0'): slow channel A enters in-flight
        .mockResolvedValueOnce([makeStreamEntry('1700000000641-0', 'job-a', 'slow')])
        // Pass 1 new ('>'): null
        .mockResolvedValueOnce(null)
        // Pass 2 pending ('1700000000641-0'): empty -> resets cursor to '0'
        .mockResolvedValueOnce([['job-results', []]])
        // Pass 2 new ('>'): null
        .mockResolvedValueOnce(null)
        // Pass 3 pending ('0'): returns same in-flight entry A alongside channel B
        .mockResolvedValueOnce([
          [
            'job-results',
            [
              makeRawEntry('1700000000641-0', 'job-a', 'slow'),
              makeRawEntry('1700000000642-0', 'job-b', 'fast'),
            ],
          ],
        ])
        .mockImplementation(async () => holdBlock.promise);

      try {
        await listener.start(onResult, {
          resolveChannelKey: jobId => channelByJob[jobId],
        });

        await aStarted.promise;
        await bAcked.promise;

        const jobACalls = onResult.mock.calls.filter(call => call[0] === 'job-a');
        const jobBCalls = onResult.mock.calls.filter(call => call[0] === 'job-b');
        expect(jobACalls).toHaveLength(1);
        expect(jobBCalls).toHaveLength(1);

        finishA.resolve(undefined);
        await aAcked.promise;
        // Drain pending microtasks so any un-deduplicated queued duplicate for
        // channel A would be pumped and delivered once the first delivery finishes.
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(onResult.mock.calls.filter(call => call[0] === 'job-a')).toHaveLength(1);
        expect(redis.xack).toHaveBeenCalledTimes(2);
        expect(redis.xack).toHaveBeenCalledWith(
          'job-results',
          'bot-client-results',
          '1700000000641-0'
        );
      } finally {
        finishA.resolve(undefined);
        const stopPromise = listener.stop();
        holdBlock.resolve(null);
        await stopPromise;
      }
    });
  });
});
