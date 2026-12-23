/**
 * RedisService
 * Handles Redis operations for transcript caching and job results
 *
 * Uses ioredis (unified Redis client for all services - BullMQ requires it anyway)
 */

import type { Redis } from 'ioredis';
import {
  ApiErrorCategory,
  ApiErrorType,
  USER_ERROR_MESSAGES,
  generateErrorReferenceId,
} from '@tzurot/common-types/constants/error';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { REDIS_KEY_PREFIXES } from '@tzurot/common-types/constants/queue';
import { MemoryModeSessionSchema } from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { ApiError } from '../utils/apiErrorParser.js';

const logger = createLogger('RedisService');

/**
 * The two session-backed memory modes: incognito blocks memory WRITES, fresh
 * blocks memory READS. The worker reads these sessions only for a job (or
 * skipped entry) that carries no turn mode. Sessions are written by the
 * api-gateway's MemoryModeSessionManager; the key shape must stay in lockstep.
 */
const MEMORY_MODE_PREFIXES = {
  incognito: REDIS_KEY_PREFIXES.INCOGNITO,
  fresh: REDIS_KEY_PREFIXES.FRESH,
} as const;

type MemoryMode = keyof typeof MEMORY_MODE_PREFIXES;

/**
 * Thrown when the mode store cannot be read after a single retry.
 * Carries `ApiErrorCategory.UNKNOWN` so the pipeline fails the turn with the
 * standard try-again notice rather than guessing a mode or retargeting models.
 *
 * Applies only to a job (or skipped entry) with no turn mode. One that carries
 * a mode uses what the gateway read on arrival and never asks this store.
 *
 * Trade-off for a job with no turn mode: `isIncognitoActive` runs
 * post-generation (before LTM storage), so a sustained Redis outage drops an
 * already-billed completion instead of guessing mode on delivery. TASK-1835
 * owns removing this fallback.
 */
export class ModeStoreUnavailableError extends ApiError {
  constructor(mode: MemoryMode, cause: unknown) {
    super(`Memory mode store unavailable while checking ${mode} mode`, {
      type: ApiErrorType.TRANSIENT,
      category: ApiErrorCategory.UNKNOWN,
      userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.UNKNOWN],
      technicalMessage: `Memory mode store unavailable while checking ${mode} mode`,
      referenceId: generateErrorReferenceId(),
      shouldRetry: false,
    });
    this.name = 'ModeStoreUnavailableError';
    this.cause = cause;
  }
}

/**
 * Build Redis key for a memory-mode session
 * @param personalityId - Personality UUID or 'all' for a global session
 */
function buildModeKey(mode: MemoryMode, userId: string, personalityId: string): string {
  return `${MEMORY_MODE_PREFIXES[mode]}${userId}:${personalityId}`;
}

export class RedisService {
  constructor(private redis: Redis) {}

  /**
   * Publish job result to Redis Stream for async delivery
   * @param jobId BullMQ job ID
   * @param requestId Request ID for tracking
   * @param result Job result payload
   */
  async publishJobResult(jobId: string, requestId: string, result: unknown): Promise<void> {
    try {
      // ioredis xadd uses varargs: xadd(key, id, ...fieldValuePairs)
      const messageId = await this.redis.xadd(
        'job-results',
        '*',
        'jobId',
        jobId,
        'requestId',
        requestId,
        'result',
        JSON.stringify(result),
        'completedAt',
        new Date().toISOString()
      );

      logger.info(
        { jobId, requestId, messageId },
        `Published job result to stream (message: ${messageId})`
      );

      // Trim stream to prevent unbounded growth (~10k messages, approximately 1 week of results)
      // Using approximate trimming (~) for better performance
      // ioredis xtrim signature: xtrim(key, strategy, modifier, count)
      await this.redis.xtrim('job-results', 'MAXLEN', '~', 10000);
    } catch (error) {
      logger.error({ err: error, jobId, requestId }, 'Failed to publish job result to stream');
      throw error; // Re-throw so caller knows about failure
    }
  }

  /**
   * Store job result in Redis for dependent jobs to fetch
   * Results are stored with a TTL of 1 hour
   * @param jobId Job ID to store result for
   * @param result Job result payload
   */
  async storeJobResult(jobId: string, result: unknown): Promise<void> {
    try {
      const key = `${REDIS_KEY_PREFIXES.JOB_RESULT}${jobId}`;
      const value = JSON.stringify(result);
      const ttlSeconds = 3600; // 1 hour

      // ioredis uses lowercase method names: setex instead of setEx
      await this.redis.setex(key, ttlSeconds, value);

      logger.debug({ jobId, key }, 'Stored job result (TTL: 1 hour)');
    } catch (error) {
      logger.error({ err: error, jobId }, 'Failed to store job result');
      throw error;
    }
  }

  /**
   * Fetch job result from Redis (for dependent jobs)
   * @param jobId Job ID to fetch result for
   * @returns Parsed job result or null if not found
   */
  async getJobResult<T = unknown>(jobId: string): Promise<T | null> {
    try {
      const key = `${REDIS_KEY_PREFIXES.JOB_RESULT}${jobId}`;
      const value = await this.redis.get(key);

      if (value === null || value.length === 0) {
        logger.debug({ jobId, key }, 'Job result not found');
        return null;
      }

      const result = JSON.parse(value) as T;
      logger.debug({ jobId, key }, 'Retrieved job result');
      return result;
    } catch (error) {
      logger.error({ err: error, jobId }, 'Failed to get job result');
      return null;
    }
  }

  /**
   * Read and validate both specific and global session keys once.
   */
  private async readModeActiveOnce(
    mode: MemoryMode,
    userId: string,
    personalityId: string
  ): Promise<boolean> {
    const [specificKey, globalKey] = [
      buildModeKey(mode, userId, personalityId),
      buildModeKey(mode, userId, 'all'),
    ];

    const [specificSession, globalSession] = await Promise.all([
      this.redis.get(specificKey),
      this.redis.get(globalKey),
    ]);

    let isActive = false;

    if (specificSession !== null) {
      try {
        MemoryModeSessionSchema.parse(JSON.parse(specificSession));
        isActive = true;
      } catch {
        // Invalid session data - clean up
        await this.redis.del(specificKey);
        logger.warn({ mode, key: specificKey }, 'Cleaned up invalid memory-mode session');
      }
    }

    if (!isActive && globalSession !== null) {
      try {
        MemoryModeSessionSchema.parse(JSON.parse(globalSession));
        isActive = true;
      } catch {
        // Invalid session data - clean up
        await this.redis.del(globalKey);
        logger.warn({ mode, key: globalKey }, 'Cleaned up invalid memory-mode session');
      }
    }

    if (isActive) {
      logger.debug({ mode, userId, personalityId }, 'Memory mode active');
    }

    return isActive;
  }

  /**
   * Check if a memory mode is active for a user and personality.
   * Checks both the specific personality and 'all' (global session).
   * Retries once on store error, then fails closed by throwing
   * {@link ModeStoreUnavailableError} so the turn never runs under a guessed mode.
   */
  private async isModeActive(
    mode: MemoryMode,
    userId: string,
    personalityId: string
  ): Promise<boolean> {
    try {
      return await this.readModeActiveOnce(mode, userId, personalityId);
    } catch (firstError) {
      logger.warn(
        { err: firstError, mode, userId, personalityId },
        'Error checking memory-mode status — retrying once'
      );
      try {
        return await this.readModeActiveOnce(mode, userId, personalityId);
      } catch (retryError) {
        logger.error(
          { err: retryError, mode, userId, personalityId },
          'Error checking memory-mode status after retry — failing closed'
        );
        throw new ModeStoreUnavailableError(mode, retryError);
      }
    }
  }

  /**
   * Check if incognito mode is active (memory WRITES should be skipped)
   *
   * @param userId Discord user ID
   * @param personalityId Personality ID
   * @returns true if incognito is active
   */
  async isIncognitoActive(userId: string, personalityId: string): Promise<boolean> {
    return this.isModeActive('incognito', userId, personalityId);
  }

  /**
   * Check if fresh mode is active (memory READS should be skipped —
   * memories are kept, just not used)
   *
   * @param userId Discord user ID
   * @param personalityId Personality ID
   * @returns true if fresh mode is active
   */
  async isFreshActive(userId: string, personalityId: string): Promise<boolean> {
    return this.isModeActive('fresh', userId, personalityId);
  }

  /**
   * Acquire idempotency lock for a (Discord message, personality) pair.
   * Uses SET NX EX to atomically set a key only if it doesn't exist.
   *
   * The lock key is composite — keyed on both the Discord message ID and the
   * target personality ID — so that multi-tag fan-out (N parallel jobs for
   * the same message, one per character) doesn't collapse into a single
   * response. A single-message lock would let only the first job win;
   * the rest would be silently dropped as "duplicates".
   *
   * IMPORTANT: If processing fails after acquiring the lock, call
   * releaseMessageLock() to allow BullMQ retries. Otherwise the retry will
   * be blocked as a duplicate.
   *
   * The lock VALUE is the acquiring job's ID, which makes the lock
   * ownership-aware: a process killed between acquire and release (deploy
   * kill, OOM) leaves the lock orphaned with no code path to release it, so
   * the stall-recovery re-run of the SAME job must recognize its own lock
   * and proceed — otherwise the re-run skips as a "duplicate" and the reply
   * is silently swallowed. Only a lock held by a DIFFERENT job ID is a true
   * duplicate (Discord event dupes, double-submits of the same message).
   *
   * Trade-off, decided deliberately: on a FALSE stall (BullMQ declares a
   * live, still-processing job stalled after minutes of failed lock
   * renewals), the re-run also passes this check, so the original and the
   * re-run can each bill the provider and each deliver a reply. The
   * alternative — skipping every same-key re-run — silently swallowed the
   * reply of every REAL stall (dead process), which recurs on any deploy
   * with in-flight work. Real stalls are frequent; false stalls require
   * sustained renewal failure inside a live worker. Tracked alongside the
   * preprocessing spend-idempotency rows in the backlog; a fencing token
   * is the complete fix if that trigger ever fires.
   *
   * TTL Rationale (1 hour):
   * - Long enough to cover: queue backlog, retries, and processing time
   * - Short enough to not block legitimate re-triggers (e.g., bot restart)
   * - Message edits create new Discord events with the SAME message ID, so
   *   edits within the TTL window will be deduplicated (intentional —
   *   prevents spam)
   *
   * @param messageId Discord message ID that triggered the request
   * @param personalityId Personality being targeted by this specific job
   * @param jobId BullMQ job ID of the acquiring job (stable across re-runs)
   * @returns true if lock acquired or re-acquired (should process), false if duplicate
   */
  async markMessageProcessing(
    messageId: string,
    personalityId: string,
    jobId: string
  ): Promise<boolean> {
    try {
      const key = `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}${messageId}:${personalityId}`;
      // 1 hour TTL - see docstring for rationale
      const result = await this.redis.set(key, jobId, 'EX', 3600, 'NX');

      // Result is 'OK' if key was set (new), null if key already exists
      if (result === 'OK') {
        return true;
      }

      const holder = await this.redis.get(key);
      if (holder === jobId) {
        // Our own lock from a previous run that died without releasing —
        // re-acquire and refresh the TTL so the re-run gets a full window.
        await this.redis.set(key, jobId, 'EX', 3600);
        logger.info(
          { messageId, personalityId, jobId },
          'Re-acquired own idempotency lock - job re-run after process death'
        );
        return true;
      }

      logger.info(
        { messageId, personalityId, jobId, holder },
        'Duplicate (message, personality) detected - skipping processing'
      );
      return false;
    } catch (error) {
      logger.error(
        { err: error, messageId, personalityId },
        'Error acquiring idempotency lock - allowing processing'
      );
      // On error, default to allowing processing (fail open)
      return true;
    }
  }

  /**
   * Release idempotency lock for a (Discord message, personality) pair.
   * Call this when job processing FAILS to allow BullMQ retries.
   * Do NOT call on success - the lock should remain to prevent reprocessing.
   *
   * @param messageId Discord message ID that triggered the request
   * @param personalityId Personality that was being targeted by this job
   */
  async releaseMessageLock(messageId: string, personalityId: string): Promise<void> {
    try {
      const key = `${REDIS_KEY_PREFIXES.PROCESSED_MESSAGE}${messageId}:${personalityId}`;
      await this.redis.del(key);
      logger.debug({ messageId, personalityId }, 'Released idempotency lock for retry');
    } catch (error) {
      // Log but don't throw - lock release failure shouldn't block error propagation
      logger.error({ err: error, messageId, personalityId }, 'Failed to release idempotency lock');
    }
  }

  /**
   * Store TTS audio buffer in Redis with TTL.
   *
   * Intentionally does NOT catch errors — callers (TTSStep) handle failures
   * as non-fatal and fall back to text-only responses.
   *
   * The default TTL is `MULTI_TAG.REDIS_TTL_SEC` (not a few minutes):
   * delivery can lag generation by up to the multi-tag safety window when a
   * reply queues behind a wedged group in the per-channel ordered-delivery
   * buffer, and the synthetic-timeout late-result path can deliver up to
   * the recovery marker's lifetime — which is this same constant. Audio
   * expiring before its reply is delivered strips the voice from an
   * otherwise-successful response, so the audio must outlive every delivery
   * path the system is still willing to take.
   *
   * @param jobId Job ID (used to build key: tts-audio:{jobId})
   * @param audio Audio buffer (binary)
   * @param ttlSeconds TTL in seconds (default: MULTI_TAG.REDIS_TTL_SEC)
   * @returns Redis key for retrieval
   */
  async storeTTSAudio(
    jobId: string,
    audio: Buffer,
    ttlSeconds: number = MULTI_TAG.REDIS_TTL_SEC
  ): Promise<string> {
    const key = `${REDIS_KEY_PREFIXES.TTS_AUDIO}${jobId}`;
    // Store as binary via ioredis Buffer support
    await this.redis.setex(key, ttlSeconds, audio);
    logger.debug({ jobId, key, audioSize: audio.length }, 'Stored TTS audio');
    return key;
  }

  /**
   * Fetch TTS audio buffer from Redis.
   * @param key Redis key (tts-audio:{jobId})
   * @returns Audio buffer or null if expired/not found
   */
  async getTTSAudio(key: string): Promise<Buffer | null> {
    try {
      const value = await this.redis.getBuffer(key);
      if (value === null) {
        logger.debug({ key }, 'TTS audio not found or expired');
        return null;
      }
      logger.debug({ key, audioSize: value.length }, 'Retrieved TTS audio');
      return value;
    } catch (error) {
      logger.error({ err: error, key }, 'Failed to get TTS audio');
      return null;
    }
  }

  /**
   * Graceful shutdown
   */
  async close(): Promise<void> {
    logger.info('Closing Redis connection...');
    await this.redis.quit();
    logger.info('Redis connection closed');
  }
}
