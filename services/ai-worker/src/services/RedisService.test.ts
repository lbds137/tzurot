/**
 * Tests for RedisService
 *
 * Tests Redis operations for job result publishing and caching:
 * - Stream publishing with xadd
 * - Job result storage with TTL
 * - Job result retrieval
 * - Error handling
 * - Graceful shutdown
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ModeStoreUnavailableError, RedisService } from './RedisService.js';
import type { Redis } from 'ioredis';
import { ApiErrorCategory, USER_ERROR_MESSAGES } from '@tzurot/common-types/constants/error';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

describe('RedisService', () => {
  let mockRedis: {
    xadd: ReturnType<typeof vi.fn>;
    xtrim: ReturnType<typeof vi.fn>;
    setex: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    getBuffer: ReturnType<typeof vi.fn>;
    del: ReturnType<typeof vi.fn>;
    quit: ReturnType<typeof vi.fn>;
  };

  let redisService: RedisService;

  beforeEach(() => {
    mockRedis = {
      xadd: vi.fn(),
      xtrim: vi.fn(),
      setex: vi.fn(),
      set: vi.fn(),
      get: vi.fn(),
      getBuffer: vi.fn(),
      del: vi.fn(),
      quit: vi.fn(),
    };

    redisService = new RedisService(mockRedis as unknown as Redis);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('publishJobResult', () => {
    it('should publish job result to Redis stream', async () => {
      mockRedis.xadd.mockResolvedValue('1234567890-0');
      mockRedis.xtrim.mockResolvedValue(0);

      const result = { success: true, data: 'test' };

      await redisService.publishJobResult('job-123', 'request-456', result);

      expect(mockRedis.xadd).toHaveBeenCalledWith(
        'job-results',
        '*',
        'jobId',
        'job-123',
        'requestId',
        'request-456',
        'result',
        JSON.stringify(result),
        'completedAt',
        expect.any(String)
      );
    });

    it('should trim stream after publishing', async () => {
      mockRedis.xadd.mockResolvedValue('1234567890-0');
      mockRedis.xtrim.mockResolvedValue(100);

      await redisService.publishJobResult('job-123', 'request-456', {});

      expect(mockRedis.xtrim).toHaveBeenCalledWith('job-results', 'MAXLEN', '~', 10000);
    });

    it('should throw error when xadd fails', async () => {
      const testError = new Error('Redis connection error');
      mockRedis.xadd.mockRejectedValue(testError);

      await expect(redisService.publishJobResult('job-123', 'request-456', {})).rejects.toThrow(
        'Redis connection error'
      );
    });

    it('should throw error when xtrim fails', async () => {
      mockRedis.xadd.mockResolvedValue('1234567890-0');
      mockRedis.xtrim.mockRejectedValue(new Error('Trim failed'));

      await expect(redisService.publishJobResult('job-123', 'request-456', {})).rejects.toThrow(
        'Trim failed'
      );
    });

    it('should handle complex result payloads', async () => {
      mockRedis.xadd.mockResolvedValue('1234567890-0');
      mockRedis.xtrim.mockResolvedValue(0);

      const complexResult = {
        response: 'Hello world',
        metadata: {
          tokens: 100,
          model: 'gpt-4',
          provider: 'openrouter',
          nested: { deep: true },
        },
        array: [1, 2, 3],
      };

      await redisService.publishJobResult('job-123', 'request-456', complexResult);

      expect(mockRedis.xadd).toHaveBeenCalledWith(
        'job-results',
        '*',
        'jobId',
        'job-123',
        'requestId',
        'request-456',
        'result',
        JSON.stringify(complexResult),
        'completedAt',
        expect.any(String)
      );
    });
  });

  describe('storeJobResult', () => {
    it('should store job result with 1 hour TTL', async () => {
      mockRedis.setex.mockResolvedValue('OK');

      const result = { success: true };

      await redisService.storeJobResult('job-123', result);

      expect(mockRedis.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.JOB_RESULT}job-123`,
        3600,
        JSON.stringify(result)
      );
    });

    it('should throw error when setex fails', async () => {
      mockRedis.setex.mockRejectedValue(new Error('Storage failed'));

      await expect(redisService.storeJobResult('job-123', {})).rejects.toThrow('Storage failed');
    });

    it('should handle null values', async () => {
      mockRedis.setex.mockResolvedValue('OK');

      await redisService.storeJobResult('job-123', null);

      expect(mockRedis.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.JOB_RESULT}job-123`,
        3600,
        'null'
      );
    });
  });

  describe('getJobResult', () => {
    it('should return parsed result when found', async () => {
      const storedResult = { success: true, data: 'test' };
      mockRedis.get.mockResolvedValue(JSON.stringify(storedResult));

      const result = await redisService.getJobResult<typeof storedResult>('job-123');

      expect(result).toEqual(storedResult);
      expect(mockRedis.get).toHaveBeenCalledWith(`${REDIS_KEY_PREFIXES.JOB_RESULT}job-123`);
    });

    it('should return null when key not found', async () => {
      mockRedis.get.mockResolvedValue(null);

      const result = await redisService.getJobResult('job-123');

      expect(result).toBeNull();
    });

    it('should return null when value is empty string', async () => {
      mockRedis.get.mockResolvedValue('');

      const result = await redisService.getJobResult('job-123');

      expect(result).toBeNull();
    });

    it('should return null on parse error', async () => {
      mockRedis.get.mockResolvedValue('invalid json {{{');

      const result = await redisService.getJobResult('job-123');

      expect(result).toBeNull();
    });

    it('should return null on Redis error', async () => {
      mockRedis.get.mockRejectedValue(new Error('Connection lost'));

      const result = await redisService.getJobResult('job-123');

      expect(result).toBeNull();
    });

    it('should handle complex typed results', async () => {
      interface CustomResult {
        status: 'success' | 'error';
        tokens: number;
        response: string;
      }

      const storedResult: CustomResult = {
        status: 'success',
        tokens: 150,
        response: 'Hello!',
      };

      mockRedis.get.mockResolvedValue(JSON.stringify(storedResult));

      const result = await redisService.getJobResult<CustomResult>('job-123');

      expect(result).toEqual(storedResult);
      expect(result?.status).toBe('success');
      expect(result?.tokens).toBe(150);
    });
  });

  describe('isIncognitoActive', () => {
    const validSession = JSON.stringify({
      userId: 'user-123',
      personalityId: 'personality-456',
      enabledAt: '2026-01-15T12:00:00.000Z',
      expiresAt: '2026-01-15T13:00:00.000Z',
      duration: '1h',
    });

    const validGlobalSession = JSON.stringify({
      userId: 'user-123',
      personalityId: 'all',
      enabledAt: '2026-01-15T12:00:00.000Z',
      expiresAt: null,
      duration: 'forever',
    });

    it('should return true when specific personality session exists', async () => {
      mockRedis.get.mockImplementation(async (key: string) => {
        if (key.endsWith(':personality-456')) return validSession;
        return null;
      });

      const result = await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(result).toBe(true);
    });

    it('should return true when global "all" session exists', async () => {
      mockRedis.get.mockImplementation(async (key: string) => {
        if (key.endsWith(':all')) return validGlobalSession;
        return null;
      });

      const result = await redisService.isIncognitoActive('user-123', 'any-personality');

      expect(result).toBe(true);
    });

    it('should return false when no sessions exist', async () => {
      mockRedis.get.mockResolvedValue(null);

      const result = await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(result).toBe(false);
    });

    it('should clean up invalid session data and return false', async () => {
      mockRedis.get.mockResolvedValue('invalid json');
      mockRedis.del.mockResolvedValue(1);

      const result = await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(result).toBe(false);
      expect(mockRedis.del).toHaveBeenCalled();
    });

    it('should clean up session with wrong schema and return false', async () => {
      mockRedis.get.mockResolvedValue(JSON.stringify({ foo: 'bar' }));
      mockRedis.del.mockResolvedValue(1);

      const result = await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(result).toBe(false);
      expect(mockRedis.del).toHaveBeenCalled();
    });

    it('should check both specific and global keys in parallel', async () => {
      mockRedis.get.mockResolvedValue(null);

      await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(mockRedis.get).toHaveBeenCalledTimes(2);
      expect(mockRedis.get).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.INCOGNITO}user-123:personality-456`
      );
      expect(mockRedis.get).toHaveBeenCalledWith(`${REDIS_KEY_PREFIXES.INCOGNITO}user-123:all`);
    });

    it('should retry once on transient Redis error and return the recovered mode state', async () => {
      mockRedis.get
        .mockRejectedValueOnce(new Error('Transient connection drop'))
        .mockRejectedValueOnce(new Error('Transient connection drop'))
        .mockResolvedValueOnce(validSession)
        .mockResolvedValueOnce(null);

      const result = await redisService.isIncognitoActive('user-123', 'personality-456');

      expect(result).toBe(true);
      expect(mockRedis.get).toHaveBeenCalledTimes(4);
    });

    it('should fail closed with ModeStoreUnavailableError after retry fails on incognito check', async () => {
      mockRedis.get.mockRejectedValue(new Error('Connection lost'));

      const err = await redisService
        .isIncognitoActive('user-123', 'personality-456')
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ModeStoreUnavailableError);
      const modeErr = err as ModeStoreUnavailableError;
      expect(modeErr.info.category).toBe(ApiErrorCategory.UNKNOWN);
      expect(modeErr.info.userMessage).toBe(USER_ERROR_MESSAGES[ApiErrorCategory.UNKNOWN]);
      expect(modeErr.info.shouldRetry).toBe(false);
    });

    it('should fail closed with ModeStoreUnavailableError after retry fails on fresh check', async () => {
      mockRedis.get.mockRejectedValue(new Error('Connection lost'));

      const err = await redisService
        .isFreshActive('user-123', 'personality-456')
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ModeStoreUnavailableError);
      const modeErr = err as ModeStoreUnavailableError;
      expect(modeErr.info.category).toBe(ApiErrorCategory.UNKNOWN);
      expect(modeErr.info.userMessage).toBe(USER_ERROR_MESSAGES[ApiErrorCategory.UNKNOWN]);
      expect(modeErr.info.shouldRetry).toBe(false);
    });
  });

  describe('markMessageProcessing', () => {
    it('should return true when (message, personality) is new (key was set)', async () => {
      mockRedis.set.mockResolvedValue('OK');

      const result = await redisService.markMessageProcessing(
        'discord-msg-123',
        'pers-uuid-A',
        'llm-job-1'
      );

      expect(result).toBe(true);
      expect(mockRedis.set).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}discord-msg-123:pers-uuid-A`,
        'llm-job-1',
        'EX',
        3600,
        'NX'
      );
    });

    it('should return false when a DIFFERENT job holds the lock (true duplicate)', async () => {
      // When key already exists, SET NX returns null
      mockRedis.set.mockResolvedValue(null);
      mockRedis.get.mockResolvedValue('llm-job-other');

      const result = await redisService.markMessageProcessing(
        'discord-msg-123',
        'pers-uuid-A',
        'llm-job-1'
      );

      expect(result).toBe(false);
      // Must NOT overwrite the other job's lock
      expect(mockRedis.set).toHaveBeenCalledTimes(1);
    });

    it('should re-acquire when the lock holds our OWN job ID (re-run after process death)', async () => {
      // A worker killed between acquire and release leaves the lock orphaned;
      // the stall-recovery re-run of the same job must proceed, not skip —
      // otherwise the reply is silently swallowed.
      mockRedis.set.mockResolvedValueOnce(null).mockResolvedValueOnce('OK');
      mockRedis.get.mockResolvedValue('llm-job-1');

      const result = await redisService.markMessageProcessing(
        'discord-msg-123',
        'pers-uuid-A',
        'llm-job-1'
      );

      expect(result).toBe(true);
      // TTL refreshed so the re-run gets a full window
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        2,
        `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}discord-msg-123:pers-uuid-A`,
        'llm-job-1',
        'EX',
        3600
      );
    });

    it('should allow same message with DIFFERENT personality (multi-tag fan-out)', async () => {
      // The composite key change exists exactly for this: N parallel jobs
      // for one message ID, each targeting a different personality, must
      // all acquire their own lock.
      mockRedis.set.mockResolvedValue('OK');

      const aRes = await redisService.markMessageProcessing('msg-1', 'pers-A', 'llm-job-a');
      const bRes = await redisService.markMessageProcessing('msg-1', 'pers-B', 'llm-job-b');

      expect(aRes).toBe(true);
      expect(bRes).toBe(true);
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        1,
        `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}msg-1:pers-A`,
        'llm-job-a',
        'EX',
        3600,
        'NX'
      );
      expect(mockRedis.set).toHaveBeenNthCalledWith(
        2,
        `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}msg-1:pers-B`,
        'llm-job-b',
        'EX',
        3600,
        'NX'
      );
    });

    it('should return true on Redis error (fail open)', async () => {
      mockRedis.set.mockRejectedValue(new Error('Connection lost'));

      const result = await redisService.markMessageProcessing(
        'discord-msg-123',
        'pers-uuid-A',
        'llm-job-1'
      );

      // Should not throw, should return true to allow processing
      expect(result).toBe(true);
    });

    it('should fail open when the ownership GET errors after a lost SET NX', async () => {
      mockRedis.set.mockResolvedValue(null);
      mockRedis.get.mockRejectedValue(new Error('Connection lost'));

      const result = await redisService.markMessageProcessing(
        'discord-msg-123',
        'pers-uuid-A',
        'llm-job-1'
      );

      expect(result).toBe(true);
    });

    it('should use 1 hour TTL for idempotency key', async () => {
      mockRedis.set.mockResolvedValue('OK');

      await redisService.markMessageProcessing('discord-msg-123', 'pers-uuid-A', 'llm-job-1');

      // Verify TTL is 3600 seconds (1 hour)
      expect(mockRedis.set).toHaveBeenCalledWith(
        expect.any(String),
        'llm-job-1',
        'EX',
        3600, // 1 hour TTL
        'NX'
      );
    });
  });

  describe('releaseMessageLock', () => {
    it('should delete the composite idempotency key', async () => {
      mockRedis.del.mockResolvedValue(1);

      await redisService.releaseMessageLock('discord-msg-123', 'pers-uuid-A');

      expect(mockRedis.del).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}discord-msg-123:pers-uuid-A`
      );
    });

    it('should not throw on Redis error', async () => {
      mockRedis.del.mockRejectedValue(new Error('Connection lost'));

      // Should not throw - just log the error
      await expect(
        redisService.releaseMessageLock('discord-msg-123', 'pers-uuid-A')
      ).resolves.toBeUndefined();
    });

    it('should handle non-existent key gracefully', async () => {
      // del returns 0 when key doesn't exist
      mockRedis.del.mockResolvedValue(0);

      await expect(
        redisService.releaseMessageLock('discord-msg-123', 'pers-uuid-A')
      ).resolves.toBeUndefined();
    });
  });

  describe('storeTTSAudio', () => {
    it('should store audio buffer with the multi-tag recovery TTL by default', async () => {
      mockRedis.setex.mockResolvedValue('OK');

      const audio = Buffer.from([0x52, 0x49, 0x46, 0x46]); // RIFF header start
      const key = await redisService.storeTTSAudio('job-123', audio);

      // Audio must outlive every deferred delivery path (ordered-delivery
      // hold, late-result recovery) — see the message.ts timing invariants.
      expect(key).toBe(`${REDIS_KEY_PREFIXES.TTS_AUDIO}job-123`);
      expect(mockRedis.setex).toHaveBeenCalledWith(
        `${REDIS_KEY_PREFIXES.TTS_AUDIO}job-123`,
        MULTI_TAG.REDIS_TTL_SEC,
        audio
      );
    });

    it('should accept custom TTL', async () => {
      mockRedis.setex.mockResolvedValue('OK');

      await redisService.storeTTSAudio('job-123', Buffer.alloc(10), 600);

      expect(mockRedis.setex).toHaveBeenCalledWith(expect.any(String), 600, expect.any(Buffer));
    });

    it('should propagate Redis errors', async () => {
      mockRedis.setex.mockRejectedValue(new Error('Redis full'));

      await expect(redisService.storeTTSAudio('job-123', Buffer.alloc(10))).rejects.toThrow(
        'Redis full'
      );
    });
  });

  describe('getTTSAudio', () => {
    it('should return audio buffer when found', async () => {
      const audio = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00]);
      mockRedis.getBuffer.mockResolvedValue(audio);

      const result = await redisService.getTTSAudio('tts-audio:job-123');

      expect(result).toEqual(audio);
      expect(mockRedis.getBuffer).toHaveBeenCalledWith('tts-audio:job-123');
    });

    it('should return null when key not found', async () => {
      mockRedis.getBuffer.mockResolvedValue(null);

      const result = await redisService.getTTSAudio('tts-audio:expired');

      expect(result).toBeNull();
    });

    it('should return null on Redis error', async () => {
      mockRedis.getBuffer.mockRejectedValue(new Error('Connection lost'));

      const result = await redisService.getTTSAudio('tts-audio:job-123');

      expect(result).toBeNull();
    });
  });

  describe('close', () => {
    it('should call redis.quit on close', async () => {
      mockRedis.quit.mockResolvedValue('OK');

      await redisService.close();

      expect(mockRedis.quit).toHaveBeenCalled();
    });

    it('should handle quit errors gracefully', async () => {
      mockRedis.quit.mockRejectedValue(new Error('Already disconnected'));

      // Should not throw - just propagate
      await expect(redisService.close()).rejects.toThrow('Already disconnected');
    });
  });
});
