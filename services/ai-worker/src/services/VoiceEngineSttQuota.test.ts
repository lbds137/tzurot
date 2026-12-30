/**
 * Tests for VoiceEngineSttQuota
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';
import { CACHE_KEY_PREFIXES } from '@tzurot/common-types/constants/redis-keys';
import { SttRateLimitError } from '@tzurot/common-types/utils/errors';
import {
  enforceVoiceEngineSttQuota,
  VoiceEngineSttQuota,
  VOICE_ENGINE_STT_MAX_PER_WINDOW,
  VOICE_ENGINE_STT_WINDOW_MINUTES,
} from './VoiceEngineSttQuota.js';

interface FakeZsetRedis {
  zsets: Map<string, Map<string, number>>;
  ttls: Map<string, number>;
  zremrangebyscore: ReturnType<typeof vi.fn>;
  zscore: ReturnType<typeof vi.fn>;
  zcard: ReturnType<typeof vi.fn>;
  zadd: ReturnType<typeof vi.fn>;
  expire: ReturnType<typeof vi.fn>;
}

function createFakeZsetRedis(): FakeZsetRedis {
  const zsets = new Map<string, Map<string, number>>();
  const ttls = new Map<string, number>();

  const getSet = (key: string): Map<string, number> => {
    let set = zsets.get(key);
    if (set === undefined) {
      set = new Map();
      zsets.set(key, set);
    }
    return set;
  };

  return {
    zsets,
    ttls,
    zremrangebyscore: vi.fn(async (key: string, _min: string | number, max: number) => {
      const set = zsets.get(key);
      if (set === undefined) {
        return 0;
      }
      let removed = 0;
      for (const [member, score] of set.entries()) {
        if (score <= max) {
          set.delete(member);
          removed += 1;
        }
      }
      return removed;
    }),
    zscore: vi.fn(async (key: string, member: string) => {
      const score = zsets.get(key)?.get(member);
      return score === undefined ? null : String(score);
    }),
    zcard: vi.fn(async (key: string) => zsets.get(key)?.size ?? 0),
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      const set = getSet(key);
      const isNew = !set.has(member);
      set.set(member, score);
      return isNew ? 1 : 0;
    }),
    expire: vi.fn(async (key: string, seconds: number) => {
      ttls.set(key, seconds);
      return 1;
    }),
  };
}

describe('VoiceEngineSttQuota', () => {
  let fakeRedis: FakeZsetRedis;
  let nowMs: number;

  beforeEach(() => {
    fakeRedis = createFakeZsetRedis();
    nowMs = 1_700_000_000_000;
  });

  it('allows requests under the cap, increments the count, and sets rolling TTL', async () => {
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 3 },
      () => nowMs
    );

    const v1 = await quota.tryConsume('user-1', 'req-1');
    const v2 = await quota.tryConsume('user-1', 'req-2');
    const v3 = await quota.tryConsume('user-1', 'req-3');

    expect(v1).toEqual({ allowed: true, count: 1, limit: 3 });
    expect(v2).toEqual({ allowed: true, count: 2, limit: 3 });
    expect(v3).toEqual({ allowed: true, count: 3, limit: 3 });

    const key = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-1`;
    expect(fakeRedis.ttls.get(key)).toBe(60 * 60 + 5 * 60);
  });

  it('denies at the cap without mutating the ZSET', async () => {
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 2 },
      () => nowMs
    );

    await quota.tryConsume('user-1', 'req-1');
    await quota.tryConsume('user-1', 'req-2');
    fakeRedis.zadd.mockClear();

    const denied = await quota.tryConsume('user-1', 'req-3');

    expect(denied).toEqual({ allowed: false, count: 2, limit: 2 });
    expect(fakeRedis.zadd).not.toHaveBeenCalled();
    const key = `${CACHE_KEY_PREFIXES.VOICE_ENGINE_STT_QUOTA}user-1`;
    expect(fakeRedis.zsets.get(key)?.has('req-3')).toBe(false);
  });

  it('treats a retry with the same requestId at the cap as allowed without adding a member', async () => {
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 2 },
      () => nowMs
    );

    await quota.tryConsume('user-1', 'req-1');
    await quota.tryConsume('user-1', 'req-2');
    fakeRedis.zadd.mockClear();

    const retry = await quota.tryConsume('user-1', 'req-2');

    expect(retry).toEqual({ allowed: true, count: 2, limit: 2 });
    expect(fakeRedis.zadd).not.toHaveBeenCalled();
  });

  it('frees slots as earlier requests age out of the rolling window', async () => {
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 2 },
      () => nowMs
    );

    await quota.tryConsume('user-1', 'req-1');
    nowMs += 10 * 60 * 1000; // +10 min
    await quota.tryConsume('user-1', 'req-2');

    expect((await quota.tryConsume('user-1', 'req-3')).allowed).toBe(false);

    // Advance past req-1's 60-min window (total +60m01s from req-1)
    nowMs += 50 * 60 * 1000 + 1000;
    const afterExpiry = await quota.tryConsume('user-1', 'req-3');

    expect(afterExpiry).toEqual({ allowed: true, count: 2, limit: 2 });
  });

  it('isolates windows per userId', async () => {
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 1 },
      () => nowMs
    );

    await quota.tryConsume('user-a', 'req-1');
    expect((await quota.tryConsume('user-a', 'req-2')).allowed).toBe(false);
    expect((await quota.tryConsume('user-b', 'req-3')).allowed).toBe(true);
  });

  it('uses the default 60-minute / 60-request window when options are omitted', async () => {
    expect(VOICE_ENGINE_STT_WINDOW_MINUTES).toBe(60);
    expect(VOICE_ENGINE_STT_MAX_PER_WINDOW).toBe(60);

    const quota = new VoiceEngineSttQuota(fakeRedis as unknown as Redis, undefined, () => nowMs);
    const verdict = await quota.tryConsume('user-1', 'req-1');
    expect(verdict).toEqual({ allowed: true, count: 1, limit: 60 });
  });

  it('fails open when Redis throws an error', async () => {
    fakeRedis.zremrangebyscore.mockRejectedValueOnce(new Error('ECONNRESET'));
    const quota = new VoiceEngineSttQuota(
      fakeRedis as unknown as Redis,
      { windowMinutes: 60, maxPerWindow: 10 },
      () => nowMs
    );

    const verdict = await quota.tryConsume('user-1', 'req-1');
    expect(verdict).toEqual({ allowed: true, count: 0, limit: 10 });
  });

  it('enforceVoiceEngineSttQuota skips undefined/empty/system userId and throws SttRateLimitError on deny', async () => {
    const mockQuota = {
      tryConsume: vi.fn().mockResolvedValue({ allowed: false, count: 60, limit: 60 }),
    };

    await enforceVoiceEngineSttQuota(mockQuota, undefined);
    await enforceVoiceEngineSttQuota(mockQuota, { userId: '', requestId: 'req-1' });
    await enforceVoiceEngineSttQuota(mockQuota, { userId: 'system', requestId: 'req-2' });
    expect(mockQuota.tryConsume).not.toHaveBeenCalled();

    await expect(
      enforceVoiceEngineSttQuota(mockQuota, { userId: 'user-7', requestId: 'req-3' })
    ).rejects.toThrow(SttRateLimitError);
    expect(mockQuota.tryConsume).toHaveBeenCalledWith('user-7', 'req-3');
  });
});
