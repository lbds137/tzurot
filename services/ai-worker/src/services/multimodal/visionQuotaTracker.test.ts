/**
 * Tests for the per-walk vision quota tracker.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createVisionQuotaTracker } from './visionQuotaTracker.js';

const mockTryConsume = vi.fn();
vi.mock('../../redis.js', () => ({
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mockTryConsume(...args),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mockTryConsume.mockResolvedValue(true);
});

describe('createVisionQuotaTracker', () => {
  it('latches after ANY real check — an over-cap first answer stops later store hits', async () => {
    // The seam: the underlying Redis-backed store must be hit at most ONCE per
    // tracker, even when the first answer is over-cap (false) — the answer can't
    // change within one tracker's lifetime, and re-hitting the store costs real
    // INCR+EXPIRE round-trips for an already-denied user.
    mockTryConsume.mockResolvedValueOnce(false);
    const tracker = createVisionQuotaTracker('user-1');

    expect(await tracker.tryConsume()).toBe(false);
    expect(await tracker.tryConsume()).toBe(false);
    expect(mockTryConsume).toHaveBeenCalledTimes(1);
  });

  it('tryClaimOwnZaiVision returns true then false, and is independent of tryConsume', async () => {
    const tracker = createVisionQuotaTracker('user-1');

    expect(await tracker.tryConsume()).toBe(true);
    expect(await tracker.tryConsume()).toBe(false);

    expect(tracker.tryClaimOwnZaiVision()).toBe(true);
    expect(tracker.tryClaimOwnZaiVision()).toBe(false);

    const secondTracker = createVisionQuotaTracker('user-1');
    expect(secondTracker.tryClaimOwnZaiVision()).toBe(true);
    expect(secondTracker.tryClaimOwnZaiVision()).toBe(false);
    expect(await secondTracker.tryConsume()).toBe(true);
  });

  it('canClaimOwnZaiVision returns true before and false after tryClaimOwnZaiVision', () => {
    const tracker = createVisionQuotaTracker('user-1');

    expect(tracker.canClaimOwnZaiVision()).toBe(true);
    expect(tracker.tryClaimOwnZaiVision()).toBe(true);
    expect(tracker.canClaimOwnZaiVision()).toBe(false);
  });

  it('ownZaiPlanKey invokes lookup once and returns the stored promise on later calls', async () => {
    const tracker = createVisionQuotaTracker('user-1');
    const lookup = vi.fn<() => Promise<string | null>>().mockResolvedValue('zai-plan-key');

    const first = await tracker.ownZaiPlanKey(lookup);
    const second = await tracker.ownZaiPlanKey(lookup);

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(first).toBe('zai-plan-key');
    expect(second).toBe('zai-plan-key');
  });

  describe('a describe that is already settled', () => {
    it('allows without touching the store, and does not latch', async () => {
      const settled = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(true);
      settled.mockResolvedValue(false);
      const tracker = createVisionQuotaTracker('user-1', settled);

      expect(await tracker.tryConsume()).toBe(true);
      expect(mockTryConsume).not.toHaveBeenCalled();

      // Not latched: a later, unsettled ask is still charged.
      expect(await tracker.tryConsume()).toBe(true);
      expect(mockTryConsume).toHaveBeenCalledTimes(1);
      expect(mockTryConsume).toHaveBeenCalledWith('user-1');
    });

    it('charges as usual when the predicate says no', async () => {
      mockTryConsume.mockResolvedValue(false);
      const tracker = createVisionQuotaTracker('user-1', () => Promise.resolve(false));

      expect(await tracker.tryConsume()).toBe(false);
      expect(mockTryConsume).toHaveBeenCalledTimes(1);
    });

    it('charges as usual when the predicate throws', async () => {
      mockTryConsume.mockResolvedValue(false);
      const tracker = createVisionQuotaTracker('user-1', () =>
        Promise.reject(new Error('cache unavailable'))
      );

      expect(await tracker.tryConsume()).toBe(false);
      expect(mockTryConsume).toHaveBeenCalledTimes(1);
    });
  });
});
