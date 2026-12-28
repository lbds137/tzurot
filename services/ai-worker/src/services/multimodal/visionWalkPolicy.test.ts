/**
 * Tests for the walk's pre-spend decisions: the cached-result read, the quota
 * tracker setup, and the own-plan tier skip.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MODEL_DEFAULTS, ZAI_FREE_TIER_MODEL } from '@tzurot/common-types/constants/ai';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import {
  createWalkQuotaTracker,
  isOwnPlanFallbackTier,
  readCachedWalkResult,
} from './visionWalkPolicy.js';
import { type ResolveVisionConfigOptions } from './visionAuthResolver.js';

const mockTryConsume = vi.fn();
vi.mock('../../redis.js', () => ({
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mockTryConsume(...args),
  },
}));

const mockReadValidCachedDescription = vi.fn();
vi.mock('./visionDescriptionValidity.js', () => ({
  readValidCachedDescription: (...args: unknown[]) => mockReadValidCachedDescription(...args),
}));

const mockHasHonouredCachedFailure = vi.fn();
vi.mock('./visionDescribeGates.js', () => ({
  hasHonouredCachedFailure: (...args: unknown[]) => mockHasHonouredCachedFailure(...args),
  buildFailureFallback: vi.fn(),
}));

vi.mock('../freeFloors.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../freeFloors.js')>();
  return { ...actual, getFreeVisionFloor: () => 'floor/free-vision' };
});

const attachment: AttachmentMetadata = {
  id: 'att-1',
  url: 'https://cdn.discordapp.com/a/b/c.png',
  contentType: 'image/png',
  name: 'c.png',
};

const PAID_MODEL = MODEL_DEFAULTS.VISION_FALLBACK;

function authOptions(overrides: Partial<ResolveVisionConfigOptions>): ResolveVisionConfigOptions {
  return { userId: 'user-1', isGuestMode: false, ...overrides } as ResolveVisionConfigOptions;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTryConsume.mockResolvedValue(true);
  mockHasHonouredCachedFailure.mockResolvedValue(false);
});

describe('readCachedWalkResult', () => {
  it('returns a cached description attributed to the model that wrote it', async () => {
    mockReadValidCachedDescription.mockResolvedValue({ description: 'a cat', model: 'm/1' });

    expect(await readCachedWalkResult(attachment, false)).toEqual({
      description: 'a cat',
      attribution: { model: 'm/1', fromCache: true },
    });
    expect(mockReadValidCachedDescription).toHaveBeenCalledWith(
      { attachmentId: 'att-1', url: attachment.url },
      attachment
    );
  });

  it('returns null on a miss', async () => {
    mockReadValidCachedDescription.mockResolvedValue(null);

    expect(await readCachedWalkResult(attachment, false)).toBeNull();
  });

  it('does not read the cache at all under skipCache', async () => {
    mockReadValidCachedDescription.mockResolvedValue({ description: 'a cat', model: 'm/1' });

    expect(await readCachedWalkResult(attachment, true)).toBeNull();
    expect(mockReadValidCachedDescription).not.toHaveBeenCalled();
  });
});

describe('createWalkQuotaTracker', () => {
  it('asks about the free floor model and does not charge for a settled describe', async () => {
    mockHasHonouredCachedFailure.mockResolvedValue(true);
    const tracker = createWalkQuotaTracker(authOptions({}), attachment);

    expect(await tracker.tryConsume()).toBe(true);
    expect(mockHasHonouredCachedFailure).toHaveBeenCalledWith(attachment, 'floor/free-vision');
    expect(mockTryConsume).not.toHaveBeenCalled();
  });

  it('charges an unsettled describe', async () => {
    const tracker = createWalkQuotaTracker(authOptions({}), attachment);

    await tracker.tryConsume();

    expect(mockTryConsume).toHaveBeenCalledWith('user-1');
  });

  it('starts a blocked non-guest walk with the own-plan claim spent', () => {
    const tracker = createWalkQuotaTracker(authOptions({ ownPlanVision: 'blocked' }), attachment);

    expect(tracker.canClaimOwnZaiVision()).toBe(false);
  });

  it.each<[string, Partial<ResolveVisionConfigOptions>]>([
    ['allowed', { ownPlanVision: 'allowed' }],
    ['unset', {}],
    ['blocked but guest', { ownPlanVision: 'blocked', isGuestMode: true }],
  ])('leaves the claim available when %s', (_label, overrides) => {
    const tracker = createWalkQuotaTracker(authOptions(overrides), attachment);

    expect(tracker.canClaimOwnZaiVision()).toBe(true);
  });
});

describe('isOwnPlanFallbackTier', () => {
  const blocked = authOptions({ ownPlanVision: 'blocked' });

  it('skips a non-primary z.ai tier on a blocked walk', () => {
    expect(isOwnPlanFallbackTier(blocked, ZAI_FREE_TIER_MODEL, false)).toBe(true);
  });

  it('keeps the primary z.ai tier, which is the configured model', () => {
    expect(isOwnPlanFallbackTier(blocked, ZAI_FREE_TIER_MODEL, true)).toBe(false);
  });

  it('keeps a non-primary tier on another provider', () => {
    expect(isOwnPlanFallbackTier(blocked, PAID_MODEL, false)).toBe(false);
  });

  it.each<[string, Partial<ResolveVisionConfigOptions>]>([
    ['allowed', { ownPlanVision: 'allowed' }],
    ['a guest', { ownPlanVision: 'blocked', isGuestMode: true }],
  ])('keeps a non-primary z.ai tier when %s', (_label, overrides) => {
    expect(isOwnPlanFallbackTier(authOptions(overrides), ZAI_FREE_TIER_MODEL, false)).toBe(false);
  });
});
