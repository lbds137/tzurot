import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Redis } from 'ioredis';
import {
  ZAI_FREE_TIER_KILL_SWITCH_KEY,
  ZAI_FREE_TIER_EXHAUSTED_KEY,
} from '@tzurot/common-types/constants/redis-keys';
import { RetryError } from '../utils/retry.js';
import { classifyZaiBusinessError, reactToZaiFreeTierFailure } from './zaiBusinessCodes.js';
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

describe('classifyZaiBusinessError', () => {
  it.each([1302, 1305, 1313])('classifies %i as busy', code => {
    expect(classifyZaiBusinessError(zaiError(code))).toBe('busy');
  });

  it.each([1308, 1310, 1316, 1317, 1318, 1319, 1320, 1321])(
    'classifies %i as window-exhausted',
    code => {
      expect(classifyZaiBusinessError(zaiError(code))).toBe('window-exhausted');
    }
  );

  it.each([1113, 1309])(
    'yields no class for a %i message token (account-problem is read from a field only)',
    code => {
      expect(classifyZaiBusinessError(zaiError(code))).toBeNull();
    }
  );

  it.each([1113, 1309])('classifies a %i from the .code field as account-problem', code => {
    expect(classifyZaiBusinessError(sdkRateLimitError(code))).toBe('account-problem');
  });

  it('yields no class for an account code in a message with no code field', () => {
    expect(classifyZaiBusinessError(new Error('{"code":1113} arrears'))).toBeNull();
    expect(classifyZaiBusinessError(new Error('{"code":1309} disabled'))).toBeNull();
  });

  it('yields no class for an account code in a plain string link', () => {
    expect(classifyZaiBusinessError('{"code":1309}')).toBeNull();
    expect(classifyZaiBusinessError('{"code":1113}')).toBeNull();
  });

  it('reads an account code from .error.code (1309) as account-problem', () => {
    const err = Object.assign(new Error('429 Account disabled'), { error: { code: 1309 } });
    expect(classifyZaiBusinessError(err)).toBe('account-problem');
  });

  it('a message-token account code does not mask a window-exhausted field code on the same link', () => {
    const err = Object.assign(new Error('429 {"code":"1113"} Usage limit reached'), {
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('a structured busy .code is not overridden by a message-token window code on the same link', () => {
    const err = Object.assign(new Error('429 {"code":"1308"} Rate limited'), { code: 1302 });
    expect(classifyZaiBusinessError(err)).toBe('busy');
  });

  it('an unclassified structured four-digit .code still suppresses message tokens on its link', () => {
    const err = Object.assign(new Error('429 {"code":"1308"} Rate limited'), { code: 9999 });
    expect(classifyZaiBusinessError(err)).toBeNull();
  });

  it('handles an unquoted numeric code field', () => {
    expect(classifyZaiBusinessError(new Error('{"code": 1308, "msg": "x"}'))).toBe(
      'window-exhausted'
    );
  });

  it('returns null for unknown codes and codeless errors', () => {
    expect(classifyZaiBusinessError(zaiError(9999))).toBeNull();
    expect(classifyZaiBusinessError(new Error('plain 429 too many requests'))).toBeNull();
    expect(classifyZaiBusinessError('not even an error')).toBeNull();
  });

  it.each([
    ['a Node-style Error code', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })],
    [
      'a Node-style Error code wrapped as RetryError lastError',
      new RetryError(
        'failed',
        3,
        Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      ),
    ],
  ])('returns null for %s', (_label, error) => {
    expect(classifyZaiBusinessError(error)).toBeNull();
  });

  it('does not false-match bare numbers outside a code field', () => {
    expect(classifyZaiBusinessError(new Error('took 1308 ms and failed'))).toBeNull();
  });

  it('ignores a longer code rather than misreading its 4-digit prefix', () => {
    expect(classifyZaiBusinessError(zaiError(13080))).toBeNull();
  });

  it('classifies 1301 as content-refused (bare and RetryError-wrapped)', () => {
    expect(classifyZaiBusinessError(zaiError(1301))).toBe('content-refused');
    expect(classifyZaiBusinessError(new RetryError('failed', 2, zaiError(1301)))).toBe(
      'content-refused'
    );
  });

  it('unwraps a RetryError to classify the body in lastError', () => {
    expect(
      classifyZaiBusinessError(new RetryError('failed after 3 attempts', 3, zaiError(1308)))
    ).toBe('window-exhausted');
    expect(
      classifyZaiBusinessError(new RetryError('failed after 3 attempts', 3, zaiError(1113)))
    ).toBeNull();
    expect(
      classifyZaiBusinessError(
        new RetryError('failed after 3 attempts', 3, sdkRateLimitError(1113))
      )
    ).toBe('account-problem');
  });

  it('unwraps an Error.cause chain to classify the body', () => {
    const wrapper = new Error('upstream call failed');
    wrapper.cause = zaiError(1310);
    expect(classifyZaiBusinessError(wrapper)).toBe('window-exhausted');
  });

  it('terminates on a cyclic cause chain and returns null', () => {
    const first = new Error('first');
    const second = new Error('second');
    first.cause = second;
    second.cause = first;
    expect(classifyZaiBusinessError(first)).toBeNull();
  });

  it('precedence: an outer busy code does not hide an inner window-exhausted code', () => {
    const outer = new Error('{"code":"1302"}');
    outer.cause = sdkRateLimitError(1308);
    expect(classifyZaiBusinessError(outer)).toBe('window-exhausted');
  });

  it('precedence: an outer window-exhausted code does not hide an inner account-problem code', () => {
    const outer = new Error('{"code":"1308"}');
    outer.cause = sdkRateLimitError(1113);
    expect(classifyZaiBusinessError(outer)).toBe('account-problem');
  });

  it('same-link precedence: a busy message code does not hide a window-exhausted code later in the same message', () => {
    expect(classifyZaiBusinessError(new Error('{"code":"1302"} ... {"code":"1308"}'))).toBe(
      'window-exhausted'
    );
  });

  it('classifies a plain object carrying a numeric code (not an Error)', () => {
    expect(classifyZaiBusinessError({ code: 1308 })).toBe('window-exhausted');
  });

  it('classifies a RetryError whose lastError is a string body', () => {
    expect(classifyZaiBusinessError(new RetryError('x', 3, '429 {"code":"1308"}'))).toBe(
      'window-exhausted'
    );
  });
});

describe('classifyZaiBusinessError on SDK-shaped errors', () => {
  it('(a) reads the code from .code on a bare SDK-shape error with no code in the message', () => {
    const err = sdkRateLimitError(1308);
    expect(err.message).not.toContain('"code":');
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('(b) classifies the same SDK-shape error wrapped in a RetryError', () => {
    const wrapped = new RetryError('op failed after 3 attempts', 3, sdkRateLimitError(1308));
    expect(classifyZaiBusinessError(wrapped)).toBe('window-exhausted');
  });

  it('(c) reads a numeric code from .error.code when the top-level code is absent', () => {
    const err = Object.assign(new Error('429 Account in arrears'), { error: { code: 1113 } });
    expect(classifyZaiBusinessError(err)).toBe('account-problem');
  });

  it('(c) reads a numeric code 1113 from the SDK shape', () => {
    expect(classifyZaiBusinessError(sdkRateLimitError(1113, 'Account in arrears'))).toBe(
      'account-problem'
    );
  });

  it('same-link precedence: a busy .code does not hide a window-exhausted .error.code on the same error', () => {
    const err = Object.assign(new Error('429 Usage limit reached'), {
      code: 1302,
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('(d) an outer message code that maps to null does not shadow the inner SDK code', () => {
    const outer = new Error('upstream failed {"code":9999}');
    outer.cause = sdkRateLimitError(1308);
    expect(classifyZaiBusinessError(outer)).toBe('window-exhausted');
  });

  it('(e) a 5-digit code field yields null and is not read by its prefix', () => {
    const err = Object.assign(new Error('429 Usage limit reached'), { code: '13080' });
    expect(classifyZaiBusinessError(err)).toBeNull();
  });

  it('an unclassified 4-digit code does not shadow a classifiable error.code on the same link', () => {
    const err = Object.assign(new Error('429 Usage limit reached'), {
      code: 9999,
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('a non-4-digit string code does not hide a classifiable error.code (SDK-shape rate_limit_exceeded)', () => {
    const err = Object.assign(new Error('429 Usage limit reached'), {
      code: 'rate_limit_exceeded',
      error: { code: 1308 },
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('reads the message fallback when .code is undefined and .error is a plain string', () => {
    const err = Object.assign(new Error('429 {"code":"1308","message":"limit"}'), {
      error: 'limit',
    });
    expect(classifyZaiBusinessError(err)).toBe('window-exhausted');
  });

  it('bounds the walk to MAX_UNWRAP_HOPS links', () => {
    // Five links are read (the 5th carries the code); a 6th-link code is not reached.
    let fifth: Error = sdkRateLimitError(1308);
    for (let i = 0; i < 4; i++) {
      const wrapper = new Error(`wrap ${i}`);
      wrapper.cause = fifth;
      fifth = wrapper;
    }
    expect(classifyZaiBusinessError(fifth)).toBe('window-exhausted');

    let sixth: Error = sdkRateLimitError(1308);
    for (let i = 0; i < 5; i++) {
      const wrapper = new Error(`wrap ${i}`);
      wrapper.cause = sixth;
      sixth = wrapper;
    }
    expect(classifyZaiBusinessError(sixth)).toBeNull();
  });
});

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
