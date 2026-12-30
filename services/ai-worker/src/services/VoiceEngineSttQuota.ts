/**
 * Voice-Engine STT Quota — per-user rolling hourly rate limit for free
 * self-hosted voice-engine speech-to-text.
 *
 * BYOK keys (Mistral / ElevenLabs) and Redis transcript cache hits are exempt
 * (enforced by the caller order in `AudioProcessor.transcribeAudio`).
 *
 * Uses a per-user Redis ZSET (`requestId` → timestamp ms) checked before any
 * mutation so denied requests do not bleed quota, with retry-idempotent
 * `requestId` membership and fail-open handling on Redis errors — matching
 * `FreeTierRequestQuota`'s plain-TS (no Lua) counter pattern.
 *
 * Intentional trade-offs:
 * - **Best-effort concurrency**: the check-then-add sequence runs as separate
 *   Redis commands (`zremrangebyscore` → `zscore` → `zcard` → `zadd` → `expire`)
 *   without Lua/EVALSHA, matching `FreeTierRequestQuota`'s fail-open design;
 *   concurrent same-user overshoot is bounded by worker concurrency.
 * - **Pre-download slot consumption**: slots are consumed before audio download
 *   or voice-engine warmup so capped users fail fast without triggering
 *   attachment downloads or serverless voice-engine wakeups. As a consequence,
 *   requests that later fail or are rejected (timeouts, voice-engine outages,
 *   post-download `too_large`/`too_long`/`unsupported_format` rejections) still
 *   consume a rolling-window slot.
 */

import type { Redis } from 'ioredis';
import { CACHE_KEY_PREFIXES } from '@tzurot/common-types/constants/redis-keys';
import { SttRateLimitError } from '@tzurot/common-types/utils/errors';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('VoiceEngineSttQuota');

/** Default rolling window length for free voice-engine STT rate limiting (minutes). */
export const VOICE_ENGINE_STT_WINDOW_MINUTES = 60;

/** Default maximum free voice-engine STT requests per user per rolling window. */
export const VOICE_ENGINE_STT_MAX_PER_WINDOW = 60;

/** Extra TTL beyond the rolling window so keys survive a full quiet window. */
const WINDOW_TTL_MARGIN_SECONDS = 5 * 60;

export interface VoiceEngineSttQuotaOptions {
  /** Rolling window length in minutes (defaults to {@link VOICE_ENGINE_STT_WINDOW_MINUTES}). */
  windowMinutes?: number;
  /** Maximum requests per user per window (defaults to {@link VOICE_ENGINE_STT_MAX_PER_WINDOW}). */
  maxPerWindow?: number;
}

export interface VoiceEngineSttQuotaVerdict {
  /** True when the request is allowed (and counted, unless fail-open or retry-idempotent). */
  allowed: boolean;
  /** User's current count in the rolling window after this decision (0 on fail-open). */
  count: number;
  /** Configured maximum requests per window. */
  limit: number;
}

/** Per-request identity for the free voice-engine STT rate limit. */
export interface VoiceEngineSttQuotaContext {
  userId: string;
  requestId: string;
}

/**
 * Enforce the free voice-engine STT quota for a non-system user.
 * Throws {@link SttRateLimitError} when the user's rolling window is full.
 */
export async function enforceVoiceEngineSttQuota(
  quota: Pick<VoiceEngineSttQuota, 'tryConsume'>,
  quotaContext?: VoiceEngineSttQuotaContext
): Promise<void> {
  if (
    quotaContext === undefined ||
    quotaContext.userId.length === 0 ||
    quotaContext.userId === 'system'
  ) {
    return;
  }
  const verdict = await quota.tryConsume(quotaContext.userId, quotaContext.requestId);
  if (!verdict.allowed) {
    throw new SttRateLimitError();
  }
}

export class VoiceEngineSttQuota {
  private readonly windowMinutes: number;
  private readonly maxPerWindow: number;

  constructor(
    private readonly redis: Redis,
    options?: VoiceEngineSttQuotaOptions,
    private readonly now: () => number = () => Date.now()
  ) {
    this.windowMinutes = options?.windowMinutes ?? VOICE_ENGINE_STT_WINDOW_MINUTES;
    this.maxPerWindow = options?.maxPerWindow ?? VOICE_ENGINE_STT_MAX_PER_WINDOW;
  }

  /**
   * Evaluate and record one free voice-engine STT request for `userId`.
   * Retry-idempotent per `(userId, requestId)` and fail-open on Redis errors
   * (pinned by `VoiceEngineSttQuota.test.ts`).
   *
   * Best-effort under concurrent worker execution (non-Lua multi-command
   * sequence; overshoot bounded by worker concurrency). Because callers consume
   * a slot before download/inference, subsequent failures or rejections
   * (timeouts, outages, `too_large`/`too_long`/`unsupported_format`) still
   * occupy a rolling-window slot — an intentional fail-fast trade-off to avoid
   * downloads and serverless voice-engine wakeups for capped users.
   */
  async tryConsume(userId: string, requestId: string): Promise<VoiceEngineSttQuotaVerdict> {
    const limit = this.maxPerWindow;
    try {
      const currentMs = this.now();
      const windowSeconds = this.windowMinutes * 60;
      const windowMs = windowSeconds * 1000;
      const key = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}${userId}`;

      await this.redis.zremrangebyscore(key, '-inf', currentMs - windowMs);

      const existingScore = await this.redis.zscore(key, requestId);
      if (existingScore !== null) {
        const count = await this.redis.zcard(key);
        return { allowed: true, count, limit };
      }

      const count = await this.redis.zcard(key);
      if (count >= limit) {
        logger.info(
          { userId, count, limit },
          'User over hourly voice-engine STT rate limit — denying request'
        );
        return { allowed: false, count, limit };
      }

      await this.redis.zadd(key, currentMs, requestId);
      await this.redis.expire(key, windowSeconds + WINDOW_TTL_MARGIN_SECONDS);
      return { allowed: true, count: count + 1, limit };
    } catch (error) {
      logger.warn(
        { err: error, userId },
        'Voice-engine STT quota check failed — failing open (allowing the request)'
      );
      return { allowed: true, count: 0, limit };
    }
  }
}
