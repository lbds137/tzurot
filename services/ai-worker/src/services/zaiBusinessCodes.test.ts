import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import {
  ZAI_FREE_TIER_KILL_SWITCH_KEY,
  ZAI_FREE_TIER_EXHAUSTED_KEY,
} from '@tzurot/common-types/constants/redis-keys';
import { RetryError } from '../utils/retry.js';
import { reactToZaiFreeTierFailure } from './zaiBusinessCodes.js';
import type { ZaiPlanMeter } from './ZaiPlanMeter.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => mockLogger,
}));

function zaiError(code: number): Error {
  // Message-shape fallback: the body folded into the message text (unverified as a real z.ai framing).
  return new Error(`429 {"error":{"code":"${code}","message":"limit"}}`);
}

/**
 * Mirrors the openai SDK's APIError (core/error.js, openai 7.62.0). `body` is
 * the response's inner `error` object, which is what `generate()` passes in:
 * `.error` holds that object, and `.code` is set from its `code` field. The
 * message is `${status} ${body.message}` when the inner object has a string
 * `message`; the full body is not folded in. The real class is not importable
 * here because `openai` is not a direct dependency of @tzurot/ai-worker.
 */
class SdkShapeApiError extends Error {
  readonly code: unknown;
  readonly error: unknown;

  constructor(status: number, body: { code?: unknown; message: string }) {
    super(`${status} ${body.message}`);
    this.code = body.code;
    this.error = body;
  }
}

function sdkRateLimitError(code: unknown, message = 'Usage limit reached'): SdkShapeApiError {
  return new SdkShapeApiError(429, { code, message });
}

function redisStub(): Redis {
  return { set: vi.fn().mockResolvedValue('OK') } as unknown as Redis;
}

function meterWithReset(resetAt: Date | null): ZaiPlanMeter {
  return {
    getReading: vi
      .fn()
      .mockResolvedValue(
        resetAt === null ? null : { tighterWindowConsumedPct: 100, resetAt, fetchedAt: new Date() }
      ),
  } as unknown as ZaiPlanMeter;
}

describe('reactToZaiFreeTierFailure', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-11T12:00:00Z'));
    for (const logFn of Object.values(mockLogger)) {
      logFn.mockClear();
    }
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('busy and unclassified errors are no-ops', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), zaiError(1302));
    await reactToZaiFreeTierFailure(redis, meterWithReset(null), new Error('boring'));

    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('content-refused (1301) is a no-op: debug line only, no redis calls, bare or wrapped', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), zaiError(1301));
    expect(mockLogger.debug).toHaveBeenCalledWith(
      { class: 'content-refused' },
      'z.ai content refusal — no free-tier reaction'
    );

    await reactToZaiFreeTierFailure(
      redis,
      meterWithReset(null),
      new RetryError('failed', 2, zaiError(1301))
    );

    expect(mockLogger.debug).toHaveBeenCalledTimes(2);
    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('RetryError wrapping a window-exhaustion body sets the exhausted key', async () => {
    const redis = redisStub();
    const resetAt = new Date('2026-07-11T13:00:00Z');

    await reactToZaiFreeTierFailure(
      redis,
      meterWithReset(resetAt),
      new RetryError('failed', 3, zaiError(1308))
    );

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_EXHAUSTED_KEY,
      expect.any(String),
      'EX',
      3600
    );
  });

  it('RetryError wrapping an account-problem field body trips the kill switch', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(
      redis,
      meterWithReset(null),
      new RetryError('failed', 3, sdkRateLimitError(1113))
    );

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_KILL_SWITCH_KEY,
      expect.any(String)
    );
  });

  it('RetryError wrapping a message-token account-problem body sets no kill switch', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(
      redis,
      meterWithReset(null),
      new RetryError('failed', 3, zaiError(1113))
    );

    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('a message-only 1113/1309 sets NO kill-switch key', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), zaiError(1113));
    await reactToZaiFreeTierFailure(redis, meterWithReset(null), zaiError(1309));
    await reactToZaiFreeTierFailure(redis, meterWithReset(null), '{"code":1309}');

    expect(vi.mocked(redis.set)).not.toHaveBeenCalledWith(
      ZAI_FREE_TIER_KILL_SWITCH_KEY,
      expect.anything()
    );
    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('a busy code logs one debug line with the class and makes no redis call', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), sdkRateLimitError(1302));

    expect(mockLogger.debug).toHaveBeenCalledWith(
      { class: 'busy' },
      'z.ai busy — no free-tier reaction'
    );
    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('RetryError wrapping an SDK-shape 1308 sets the exhausted key', async () => {
    const redis = redisStub();
    const resetAt = new Date('2026-07-11T13:00:00Z');

    await reactToZaiFreeTierFailure(
      redis,
      meterWithReset(resetAt),
      new RetryError('op failed after 3 attempts', 3, sdkRateLimitError(1308))
    );

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_EXHAUSTED_KEY,
      expect.any(String),
      'EX',
      3600
    );
  });

  it('account-problem trips the kill switch with NO TTL (manual reset only)', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), sdkRateLimitError(1113));

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_KILL_SWITCH_KEY,
      expect.any(String)
    );
  });

  it('kill-switch log is shape-only: class, status and codeKind, no err key', async () => {
    const redis = redisStub();
    const arrears = Object.assign(sdkRateLimitError(1113, 'Account in arrears'), { status: 429 });

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), arrears);

    expect(mockLogger.error).toHaveBeenCalledTimes(1);
    const [fields] = mockLogger.error.mock.calls[0] as [Record<string, unknown>, string];
    expect(fields).toEqual({ class: 'account-problem', status: 429, codeKind: 'four-digit' });
    expect(fields).not.toHaveProperty('err');
  });

  it('window exhaustion sets the cooldown until the plan window resets', async () => {
    const redis = redisStub();
    const resetAt = new Date('2026-07-11T13:00:00Z'); // one hour out

    await reactToZaiFreeTierFailure(redis, meterWithReset(resetAt), zaiError(1310));

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_EXHAUSTED_KEY,
      expect.any(String),
      'EX',
      3600
    );
  });

  it('window exhaustion falls back to the default cooldown without a reset time', async () => {
    const redis = redisStub();

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), zaiError(1316));

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_EXHAUSTED_KEY,
      expect.any(String),
      'EX',
      30 * 60
    );
  });

  it('caps a bogus far-future reset so the tier cannot be wedged for days', async () => {
    const redis = redisStub();
    const farFuture = new Date('2026-07-20T12:00:00Z');

    await reactToZaiFreeTierFailure(redis, meterWithReset(farFuture), zaiError(1308));

    expect(vi.mocked(redis.set)).toHaveBeenCalledWith(
      ZAI_FREE_TIER_EXHAUSTED_KEY,
      expect.any(String),
      'EX',
      8 * 60 * 60
    );
  });

  it('logs one structured info line for an unclassifiable failure (status + codeKind only)', async () => {
    const redis = redisStub();
    const unclassified = Object.assign(new Error('socket hang up with secret detail'), {
      status: 503,
      code: 'ECONNRESET',
    });

    await reactToZaiFreeTierFailure(redis, meterWithReset(null), unclassified);

    expect(mockLogger.info).toHaveBeenCalledTimes(1);
    expect(mockLogger.info).toHaveBeenCalledWith(
      { status: 503, codeKind: 'other-string' },
      'z.ai free-tier failure carried no business code'
    );
    expect(vi.mocked(redis.set)).not.toHaveBeenCalled();
  });

  it('logs codeKind none and the wrapped status when no link exposes a code field', async () => {
    await reactToZaiFreeTierFailure(
      redisStub(),
      meterWithReset(null),
      new RetryError('failed', 3, Object.assign(new Error('boom'), { status: 500 }))
    );

    expect(mockLogger.info).toHaveBeenCalledWith(
      { status: 500, codeKind: 'none' },
      'z.ai free-tier failure carried no business code'
    );
  });

  it.each([
    ['ECONNRESET', 'other-string'],
    ['rate_limit_exceeded', 'other-string'],
    [1999, 'four-digit'],
    [42, 'other-number'],
    [true, 'other'],
    [{}, 'other'],
    [null, 'none'],
  ])('logs codeKind for a non-classified code %j as %s', async (code, codeKind) => {
    await reactToZaiFreeTierFailure(
      redisStub(),
      meterWithReset(null),
      Object.assign(new Error('boom'), { code })
    );

    expect(mockLogger.info).toHaveBeenCalledWith(
      { status: undefined, codeKind },
      'z.ai free-tier failure carried no business code'
    );
  });

  it('does not emit the no-business-code info line for a classified 1308', async () => {
    await reactToZaiFreeTierFailure(redisStub(), meterWithReset(null), sdkRateLimitError(1308));

    expect(mockLogger.info).not.toHaveBeenCalled();
  });

  it('fails soft when Redis is down (the degrade path is not disturbed)', async () => {
    const redis = { set: vi.fn().mockRejectedValue(new Error('down')) } as unknown as Redis;

    await expect(
      reactToZaiFreeTierFailure(redis, meterWithReset(null), sdkRateLimitError(1113))
    ).resolves.toBeUndefined();
  });
});
