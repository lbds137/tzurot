/**
 * z.ai free-tier reactions built on the shared business-code classifier.
 *
 * The pure classifier (`classifyZaiBusinessError`, `describeZaiFailureChain`)
 * lives in `@tzurot/common-types/utils/zaiBusinessCodes` so api-gateway's key
 * validator and this worker reaction share one code table and precedence rule.
 *
 * The generic `parseApiError` HTTP-status classification stays authoritative
 * for retry/fallback semantics (extraction's delay path deliberately treats
 * all of these as BUSY). This module adds the free-tier REACTIONS on top:
 * window exhaustion closes admission until the window resets, and account
 * problems trip the kill switch so guest traffic stops hammering a broken
 * plan. Both are read by `ZaiFreeTierAdmission`. content-refused (1301) is
 * classified so its no-reaction is explicit (one debug line), not an
 * unknown-code accident.
 */

import type { Redis } from 'ioredis';
import {
  ZAI_FREE_TIER_KILL_SWITCH_KEY,
  ZAI_FREE_TIER_EXHAUSTED_KEY,
} from '@tzurot/common-types/constants/redis-keys';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  classifyZaiBusinessError,
  describeZaiFailureChain,
  type ZaiBusinessClass,
} from '@tzurot/common-types/utils/zaiBusinessCodes';
import type { ZaiPlanMeter } from './ZaiPlanMeter.js';

export { classifyZaiBusinessError, type ZaiBusinessClass };

const logger = createLogger('ZaiBusinessCodes');

const BUSY_CLASS = 'busy' as const;
const WINDOW_EXHAUSTED_CLASS = 'window-exhausted' as const;
const CONTENT_REFUSED_CLASS = 'content-refused' as const;
const ACCOUNT_PROBLEM_CLASS = 'account-problem' as const;

/** Fallback cooldown when neither the error nor the meter names a reset time. */
const DEFAULT_EXHAUSTED_COOLDOWN_SECONDS = 30 * 60;
/** Bound a reset-derived TTL so a bogus far-future timestamp can't wedge the tier. */
const MAX_EXHAUSTED_COOLDOWN_SECONDS = 8 * 60 * 60;

/**
 * React to a z.ai failure on the FREE-TIER path (never called for BYOK z.ai
 * traffic — a user's own plan state is theirs). Window exhaustion closes
 * admission until the plan window resets (meter-derived when available);
 * an account problem trips the kill switch (no TTL — manual DEL after the
 * owner fixes the plan). Fail-soft: a Redis error only logs — the request's
 * own degrade path is not disturbed.
 */
export async function reactToZaiFreeTierFailure(
  redis: Redis,
  meter: ZaiPlanMeter,
  error: unknown
): Promise<void> {
  const businessClass = classifyZaiBusinessError(error);
  if (businessClass === null) {
    // Structured fields only: no error object or message text (no raw content in logs).
    const { status, codeKind } = describeZaiFailureChain(error);
    logger.info({ status, codeKind }, 'z.ai free-tier failure carried no business code');
    return;
  }
  if (businessClass === CONTENT_REFUSED_CLASS) {
    // Deliberate no-op: a per-request safety refusal says nothing about the plan.
    logger.debug({ class: CONTENT_REFUSED_CLASS }, 'z.ai content refusal — no free-tier reaction');
    return;
  }
  try {
    if (businessClass === ACCOUNT_PROBLEM_CLASS) {
      await redis.set(ZAI_FREE_TIER_KILL_SWITCH_KEY, new Date().toISOString());
      // Status + code shape only, like the no-business-code line: the error object and code value are never logged.
      logger.error(
        { class: businessClass, ...describeZaiFailureChain(error) },
        'z.ai account problem (arrears/disabled) — free-tier KILL SWITCH set; fix the plan then DEL zaifreeq:killswitch'
      );
      return;
    }
    if (businessClass === BUSY_CLASS) {
      logger.debug({ class: BUSY_CLASS }, 'z.ai busy — no free-tier reaction');
      return;
    }
    if (businessClass !== WINDOW_EXHAUSTED_CLASS) {
      return;
    }

    const reading = await meter.getReading();
    const msUntilReset =
      reading?.resetAt !== null && reading?.resetAt !== undefined
        ? reading.resetAt.getTime() - Date.now()
        : null;
    const ttlSeconds =
      msUntilReset !== null && msUntilReset > 0
        ? Math.min(Math.ceil(msUntilReset / 1000), MAX_EXHAUSTED_COOLDOWN_SECONDS)
        : DEFAULT_EXHAUSTED_COOLDOWN_SECONDS;
    await redis.set(ZAI_FREE_TIER_EXHAUSTED_KEY, new Date().toISOString(), 'EX', ttlSeconds);
    logger.warn(
      { ttlSeconds, resetAt: reading?.resetAt?.toISOString() },
      'z.ai plan window exhausted — free tier closed until the window resets'
    );
  } catch (redisError) {
    logger.warn({ err: redisError }, 'Failed to record z.ai free-tier failure reaction');
  }
}
