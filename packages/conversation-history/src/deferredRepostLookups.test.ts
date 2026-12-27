/**
 * Unit tests for `SweepLookups`: settled-cache hits, in-sweep memoization,
 * per-sweep lookup budget, 429 cooldown vs non-rate-limited unavailable,
 * lookup grace window, exact vs non-exact copy answers, and error resilience.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';
import { type RateLimitState, type SettledCopy } from './proxyReposts.js';

const { mockLoggerWarn } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: vi.fn(),
    }),
  };
});

import { BUDGET_EXHAUSTED, SweepLookups } from './deferredRepostLookups.js';

const NOW = Date.parse('2026-06-02T12:00:00.000Z');
const OLD_BASE = NOW - 60 * 60_000;
const sfAt = (ms: number) => String(msToSnowflake(ms));
const oldSf = (offsetMs: number) => sfAt(OLD_BASE + offsetMs);

describe('SweepLookups', () => {
  let lookup: ReturnType<typeof vi.fn<ProxyMessageLookup>>;
  let settled: TTLCache<SettledCopy>;

  beforeEach(() => {
    vi.clearAllMocks();
    lookup = vi.fn<ProxyMessageLookup>().mockResolvedValue({ kind: 'not-found' });
    settled = new TTLCache<SettledCopy>({
      ttl: PROXY_REPOST.SETTLED_TTL_MS,
      maxSize: PROXY_REPOST.SETTLED_MAX_ENTRIES,
    });
  });

  describe('askCopy', () => {
    it('returns remembered settled answers without calling lookup or consuming budget', async () => {
      const copy1 = oldSf(100);
      const copy2 = oldSf(200);
      const orig = oldSf(50);
      settled.set(copy1, { originalId: orig });
      settled.set(copy2, { originalId: null });

      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(copy1)).toEqual({
        kind: 'settled',
        originalId: orig,
        exact: true,
      });
      expect(await lookups.askCopy(copy2)).toEqual({
        kind: 'settled',
        originalId: null,
        exact: true,
      });
      expect(lookup).not.toHaveBeenCalled();
      expect(lookups.calls).toBe(0);
    });

    it('memoizes copy outcomes within one sweep even when not cached in settled', async () => {
      const copy = oldSf(100);
      lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(copy)).toEqual({ kind: 'undecided' });
      expect(await lookups.askCopy(copy)).toEqual({ kind: 'undecided' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookups.calls).toBe(1);
    });

    it('caches exact found answers in settled, and does not cache non-exact found answers', async () => {
      const exactCopy = oldSf(100);
      const nonExactCopy = oldSf(200);
      const otherCopy = oldSf(300);
      const orig = oldSf(10);

      lookup
        .mockResolvedValueOnce({ kind: 'found', copyId: exactCopy, originalId: orig })
        .mockResolvedValueOnce({ kind: 'found', copyId: otherCopy, originalId: orig });

      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(exactCopy)).toEqual({
        kind: 'settled',
        originalId: orig,
        exact: true,
      });
      expect(settled.get(exactCopy)).toEqual({ originalId: orig });

      expect(await lookups.askCopy(nonExactCopy)).toEqual({
        kind: 'settled',
        originalId: orig,
        exact: false,
      });
      expect(settled.get(nonExactCopy)).toBeNull();
    });

    it('treats not-found within LOOKUP_GRACE_MS as undecided and at LOOKUP_GRACE_MS as settled null', async () => {
      const youngCopy = sfAt(NOW - PROXY_REPOST.LOOKUP_GRACE_MS + 1);
      const boundaryCopy = sfAt(NOW - PROXY_REPOST.LOOKUP_GRACE_MS);
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(youngCopy)).toEqual({ kind: 'undecided' });
      expect(settled.get(youngCopy)).toBeNull();

      expect(await lookups.askCopy(boundaryCopy)).toEqual({
        kind: 'settled',
        originalId: null,
        exact: true,
      });
      expect(settled.get(boundaryCopy)).toEqual({ originalId: null });
    });

    it('does not set rateLimit on non-rate-limited unavailable and keeps querying', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      lookup
        .mockResolvedValueOnce({ kind: 'unavailable', rateLimited: false })
        .mockResolvedValueOnce({ kind: 'not-found' });
      const lookups = new SweepLookups({ lookup, settled, rateLimit }, NOW);

      expect(await lookups.askCopy(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(rateLimit.until).toBe(0);
      expect(await lookups.askCopy(oldSf(200))).toEqual({
        kind: 'settled',
        originalId: null,
        exact: true,
      });
      expect(lookup).toHaveBeenCalledTimes(2);
    });

    it('sets rateLimit cooldown on 429 and skips subsequent copy and original lookups', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      lookup.mockResolvedValueOnce({ kind: 'unavailable', rateLimited: true });
      const lookups = new SweepLookups({ lookup, settled, rateLimit }, NOW);

      expect(await lookups.askCopy(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(rateLimit.until).toBe(NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS);
      expect(await lookups.askCopy(oldSf(200))).toEqual({ kind: 'undecided' });
      expect(await lookups.askOriginal(oldSf(300))).toEqual({ kind: 'undecided' });
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it('tracks in-sweep 429 cooldown even when no shared rateLimit state is provided', async () => {
      lookup.mockResolvedValueOnce({ kind: 'unavailable', rateLimited: true });
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(await lookups.askCopy(oldSf(200))).toEqual({ kind: 'undecided' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('skips lookups while shared rateLimit.until > now and resumes at until === now', async () => {
      const active = new SweepLookups({ lookup, settled, rateLimit: { until: NOW + 1 } }, NOW);
      expect(await active.askCopy(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(lookup).not.toHaveBeenCalled();

      const expired = new SweepLookups({ lookup, settled, rateLimit: { until: NOW } }, NOW);
      expect(await expired.askCopy(oldSf(100))).toEqual({
        kind: 'settled',
        originalId: null,
        exact: true,
      });
      expect(lookup).toHaveBeenCalledTimes(1);
    });

    it('returns BUDGET_EXHAUSTED once DEFERRED_SWEEP_MAX_LOOKUPS calls have been made', async () => {
      const lookups = new SweepLookups({ lookup, settled }, NOW);
      for (let i = 0; i < PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS; i++) {
        await lookups.askCopy(oldSf(i * 100));
      }
      expect(lookups.calls).toBe(PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS);
      expect(await lookups.askCopy(oldSf(99_000))).toEqual({ kind: BUDGET_EXHAUSTED });
      expect(await lookups.askOriginal(oldSf(99_100))).toEqual({ kind: BUDGET_EXHAUSTED });
      expect(lookup).toHaveBeenCalledTimes(PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS);
    });

    it('logs a warning and returns undecided when lookup throws', async () => {
      const err = new Error('network timeout');
      lookup.mockRejectedValueOnce(err);
      const copy = oldSf(100);
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askCopy(copy)).toEqual({ kind: 'undecided' });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { err, copyId: copy },
        'Deferred sweep candidate lookup failed'
      );
      expect(await lookups.askCopy(copy)).toEqual({ kind: 'undecided' });
      expect(lookup).toHaveBeenCalledTimes(1);
    });
  });

  describe('askOriginal', () => {
    it('returns found details and memoizes within the sweep', async () => {
      const orig = oldSf(100);
      const copy = oldSf(200);
      lookup.mockResolvedValueOnce({ kind: 'found', copyId: copy, originalId: orig });
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askOriginal(orig)).toEqual({
        kind: 'found',
        copyId: copy,
        originalId: orig,
      });
      expect(await lookups.askOriginal(orig)).toEqual({
        kind: 'found',
        copyId: copy,
        originalId: orig,
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookups.calls).toBe(1);
    });

    it('returns undecided for not-found and non-rate-limited unavailable without setting rateLimit', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      lookup
        .mockResolvedValueOnce({ kind: 'not-found' })
        .mockResolvedValueOnce({ kind: 'unavailable', rateLimited: false });
      const lookups = new SweepLookups({ lookup, settled, rateLimit }, NOW);

      expect(await lookups.askOriginal(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(await lookups.askOriginal(oldSf(200))).toEqual({ kind: 'undecided' });
      expect(rateLimit.until).toBe(0);
      expect(lookup).toHaveBeenCalledTimes(2);
    });

    it('marks rate-limited on 429 from original lookup and respects shared cooldown boundary', async () => {
      const rateLimit: RateLimitState = { until: 0 };
      lookup.mockResolvedValueOnce({ kind: 'unavailable', rateLimited: true });
      const lookups = new SweepLookups({ lookup, settled, rateLimit }, NOW);

      expect(await lookups.askOriginal(oldSf(100))).toEqual({ kind: 'undecided' });
      expect(rateLimit.until).toBe(NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS);
      expect(await lookups.askOriginal(oldSf(200))).toEqual({ kind: 'undecided' });
      expect(lookup).toHaveBeenCalledTimes(1);

      const expired = new SweepLookups({ lookup, settled, rateLimit: { until: NOW } }, NOW);
      lookup.mockResolvedValueOnce({ kind: 'found', copyId: oldSf(400), originalId: oldSf(300) });
      expect(await expired.askOriginal(oldSf(300))).toEqual({
        kind: 'found',
        copyId: oldSf(400),
        originalId: oldSf(300),
      });
    });

    it('logs a warning and returns undecided when original lookup throws', async () => {
      const err = new Error('pk down');
      lookup.mockRejectedValueOnce(err);
      const orig = oldSf(100);
      const lookups = new SweepLookups({ lookup, settled }, NOW);

      expect(await lookups.askOriginal(orig)).toEqual({ kind: 'undecided' });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { err, originalId: orig },
        'Deferred sweep original-id lookup failed'
      );
    });
  });
});
