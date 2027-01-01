/**
 * Tests for visionDescribeGates — the pre-invoke gates `describeImage` runs
 * before ever calling a vision provider (positive cache, negative cache,
 * single-flight), plus the failure-classification pieces they share with the
 * fallback loop (`VisionModelError`, the terminate/long-TTL category sets,
 * `buildFailureFallback`).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ApiErrorCategory,
  VISION_FAILURE_CACHE_POLICY,
} from '@tzurot/common-types/constants/error';
import { INTERVALS } from '@tzurot/common-types/constants/timing';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  buildFailureFallback,
  hasHonouredCachedFailure,
  isTransientVisionFailure,
  runDescribeImageGates,
  VisionModelError,
  LONG_TTL_FAILURE_CATEGORIES,
  VISION_TERMINATE_CATEGORIES,
} from './visionDescribeGates.js';
import { isLikelyErrorDescription } from './visionDescriptionValidity.js';
import {
  AssetDescriptionStore,
  registerAssetDescriptionStore,
  resetAssetDescriptionStoreRegistration,
} from './AssetDescriptionStore.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const mockGetFailure = vi.fn();
const mockCacheStore = vi.fn();
vi.mock('../../redis.js', () => ({
  visionDescriptionCache: {
    getFailure: (options: unknown) => mockGetFailure(options),
    store: (options: unknown, description: string) => mockCacheStore(options, description),
  },
}));

const mockReadValidCachedDescription = vi.fn();
vi.mock('./visionDescriptionValidity.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./visionDescriptionValidity.js')>();
  return {
    ...actual,
    readValidCachedDescription: (...args: unknown[]) => mockReadValidCachedDescription(...args),
  };
});

const mockEnterSingleFlight = vi.fn();
vi.mock('./visionSingleFlight.js', () => ({
  enterSingleFlight: (...args: unknown[]) => mockEnterSingleFlight(...args),
}));

describe('cache-policy / fallback-set invariant', () => {
  it('every LONG_TTL_FAILURE_CATEGORIES member must use VISION_FAILURE_TTL_LONG', () => {
    // The `LONG_TTL_FAILURE_CATEGORIES` set (in `visionDescribeGates.ts`) drives
    // the user-facing fallback message; the LONG-TTL entries in
    // `VISION_FAILURE_CACHE_POLICY` (in `error.ts`) drive the negative-cache cooldown.
    // Both encode the same "this failure is bound to the attachment, not transient
    // state" decision in different shapes — they must stay in sync. Adding a new
    // category to one structure but not the other would silently produce a TTL
    // mismatch (short cooldown when long is expected) or fallback-message mismatch
    // (generic "temporarily unavailable" when a specific label is expected).
    for (const category of LONG_TTL_FAILURE_CATEGORIES) {
      expect(VISION_FAILURE_CACHE_POLICY[category].l1TtlSeconds).toBe(
        INTERVALS.VISION_FAILURE_TTL_LONG
      );
    }
  });

  // (The FAILURE_LABELS-coverage invariant test was removed with FAILURE_LABELS
  // itself: buildFailureFallback no longer renders per-category labels — the
  // placeholder distinguishes only permanent vs transient vs auth wording.)
});

describe('terminate-set / attachment-bound-set invariant', () => {
  // `VISION_TERMINATE_CATEGORIES` (the categories where the fallback LOOP stops trying
  // other tiers) and `LONG_TTL_FAILURE_CATEGORIES` (the categories the negative
  // cache treats as image-bound for TTL purposes) encode two RELATED-but-distinct
  // decisions. The relationship is a deliberate strict subset: only MEDIA_NOT_FOUND
  // (the attachment can't be fetched, so no tier could ever see it) terminates the
  // loop. Four categories are attachment-bound for cache-TTL purposes yet are exactly
  // what the loop routes around because each is TIER-SPECIFIC: CONTENT_POLICY (a
  // provider/router refusal), CENSORED (a model's output filtered), MODEL_NOT_FOUND (a
  // different tier is a different model), and PROVIDER_CONTENT_REFUSED (a different
  // tier is a different provider's filter) — so the chain must advance rather than
  // terminate on any of them. These tests pin that relationship so a future edit to
  // either set surfaces the divergence at PR time.

  it('VISION_TERMINATE_CATEGORIES is a strict subset of LONG_TTL_FAILURE_CATEGORIES', () => {
    for (const category of VISION_TERMINATE_CATEGORIES) {
      expect(LONG_TTL_FAILURE_CATEGORIES.has(category)).toBe(true);
    }
    // Strict (proper) subset: the attachment-bound set must have at least one member the
    // terminate set lacks (those members are asserted to be the four below).
    expect(LONG_TTL_FAILURE_CATEGORIES.size).toBeGreaterThan(VISION_TERMINATE_CATEGORIES.size);
  });

  it('the set difference (attachment-bound \\ terminate) is exactly { MODEL_NOT_FOUND, PROVIDER_CONTENT_REFUSED, CONTENT_POLICY, CENSORED }', () => {
    // MODEL_NOT_FOUND: a missing model won't reappear for THIS attachment on the SAME
    // model, but a different tier is a different model, so the loop advances.
    // PROVIDER_CONTENT_REFUSED: a provider's input filter won't reappear for THIS
    // attachment on the SAME provider, but a different tier is a different provider's
    // filter, so the loop must also advance rather than terminate.
    // CONTENT_POLICY: a provider or router refused the request, but a different tier is
    // a different provider/router, so the loop advances.
    // CENSORED: the model answered with its output filtered, but a different tier is a
    // different model, so the loop advances.
    const difference = [...LONG_TTL_FAILURE_CATEGORIES].filter(
      category => !VISION_TERMINATE_CATEGORIES.has(category)
    );
    expect(new Set(difference)).toEqual(
      new Set([
        ApiErrorCategory.MODEL_NOT_FOUND,
        ApiErrorCategory.PROVIDER_CONTENT_REFUSED,
        ApiErrorCategory.CONTENT_POLICY,
        ApiErrorCategory.CENSORED,
      ])
    );
  });

  it('VISION_TERMINATE_CATEGORIES does NOT contain PROVIDER_CONTENT_REFUSED — the chain must advance, not terminate', () => {
    expect(VISION_TERMINATE_CATEGORIES.has(ApiErrorCategory.PROVIDER_CONTENT_REFUSED)).toBe(false);
  });

  it('VISION_TERMINATE_CATEGORIES does NOT contain CONTENT_POLICY — the chain must advance, not terminate', () => {
    expect(VISION_TERMINATE_CATEGORIES.has(ApiErrorCategory.CONTENT_POLICY)).toBe(false);
  });

  it('VISION_TERMINATE_CATEGORIES does NOT contain CENSORED — the chain must advance, not terminate', () => {
    expect(VISION_TERMINATE_CATEGORIES.has(ApiErrorCategory.CENSORED)).toBe(false);
  });

  it('VISION_TERMINATE_CATEGORIES contains exactly MEDIA_NOT_FOUND', () => {
    expect(new Set(VISION_TERMINATE_CATEGORIES)).toEqual(
      new Set([ApiErrorCategory.MEDIA_NOT_FOUND])
    );
  });

  it('ROUTING_EXHAUSTED advances, never terminates, and never long-caches', () => {
    // A routing miss is host availability under the model's routing rules —
    // tier-specific exactly like MODEL_NOT_FOUND: a different tier is a
    // different set of hosts, so the loop must advance. It is NOT
    // attachment-bound, so it stays out of the LONG-TTL set and the negative
    // cache holds it only for the short cooldown.
    expect(VISION_TERMINATE_CATEGORIES.has(ApiErrorCategory.ROUTING_EXHAUSTED)).toBe(false);
    expect(LONG_TTL_FAILURE_CATEGORIES.has(ApiErrorCategory.ROUTING_EXHAUSTED)).toBe(false);
    expect(VISION_FAILURE_CACHE_POLICY[ApiErrorCategory.ROUTING_EXHAUSTED].l1TtlSeconds).toBe(
      INTERVALS.VISION_FAILURE_TTL
    );
  });
});

describe('buildFailureFallback', () => {
  it('always starts with the [Image prefix, regardless of category/source/filename', () => {
    const combos: Array<[ApiErrorCategory, 'user' | 'system' | undefined, string | undefined]> = [
      [ApiErrorCategory.AUTHENTICATION, 'user', 'test-image.png'],
      [ApiErrorCategory.AUTHENTICATION, 'system', 'test-image.png'],
      [ApiErrorCategory.AUTHENTICATION, undefined, 'test-image.png'],
      [ApiErrorCategory.PROVIDER_CONTENT_REFUSED, 'system', 'test-image.png'],
      [ApiErrorCategory.CONTENT_POLICY, 'system', 'test-image.png'],
      [ApiErrorCategory.RATE_LIMIT, 'system', 'test-image.png'],
      [ApiErrorCategory.AUTHENTICATION, 'user', undefined],
      [ApiErrorCategory.RATE_LIMIT, 'system', undefined],
    ];
    for (const [category, source, filename] of combos) {
      const rendered = buildFailureFallback(category, source, filename);
      expect(rendered.startsWith('[Image')).toBe(true);
      // Must not match any ERROR_DESCRIPTION_PATTERNS substring — a placeholder
      // that trips the error-shape detector would poison the positive cache.
      expect(isLikelyErrorDescription(rendered)).toBe(false);
    }
  });

  it('AUTHENTICATION + user source points at /settings apikey set', () => {
    const rendered = buildFailureFallback(ApiErrorCategory.AUTHENTICATION, 'user', 'pic.png');
    expect(rendered).toContain('/settings apikey set');
    expect(rendered).toContain('"pic.png"');
  });

  it('AUTHENTICATION + system source uses the non-blaming transient wording', () => {
    const rendered = buildFailureFallback(ApiErrorCategory.AUTHENTICATION, 'system', 'pic.png');
    expect(rendered).not.toContain('/settings apikey set');
    expect(rendered).toContain('temporary problem');
  });

  it('AUTHENTICATION + undefined source falls to the same non-blaming wording as system', () => {
    const rendered = buildFailureFallback(ApiErrorCategory.AUTHENTICATION, undefined, 'pic.png');
    expect(rendered).toBe(
      buildFailureFallback(ApiErrorCategory.AUTHENTICATION, 'system', 'pic.png')
    );
  });

  it('PROVIDER_CONTENT_REFUSED renders the content-filter wording', () => {
    const rendered = buildFailureFallback(
      ApiErrorCategory.PROVIDER_CONTENT_REFUSED,
      'system',
      'pic.png'
    );
    expect(rendered).toContain('content filter declined');
  });

  it('a LONG_TTL_FAILURE_CATEGORIES member (CONTENT_POLICY) renders the permanent wording', () => {
    const rendered = buildFailureFallback(ApiErrorCategory.CONTENT_POLICY, 'system', 'pic.png');
    expect(rendered).toContain("can't see its contents");
    expect(rendered).not.toContain('may succeed later');
  });

  it('a transient (non-LONG_TTL) category renders the "may succeed later" wording', () => {
    const rendered = buildFailureFallback(ApiErrorCategory.RATE_LIMIT, 'system', 'pic.png');
    expect(rendered).toContain('may succeed later');
  });

  it('omits the quoted filename when none is given', () => {
    const withFilename = buildFailureFallback(ApiErrorCategory.RATE_LIMIT, 'system', 'pic.png');
    const withoutFilename = buildFailureFallback(ApiErrorCategory.RATE_LIMIT, 'system', undefined);
    expect(withFilename).toContain('"pic.png"');
    expect(withoutFilename).not.toContain('"');
  });
});

describe('runDescribeImageGates', () => {
  const mockAttachment: AttachmentMetadata = {
    id: '123456789012345678',
    url: 'https://cdn.discordapp.com/test-image.png',
    name: 'test-image.png',
    contentType: 'image/png',
    size: 1024,
  };
  const cacheKeyOptions = {
    attachmentId: mockAttachment.id,
    url: mockAttachment.url,
    model: 'gpt-4o',
  };

  function baseInput(overrides: Partial<Parameters<typeof runDescribeImageGates>[0]> = {}) {
    return {
      cacheKeyOptions,
      attachment: mockAttachment,
      apiKeySource: undefined as 'user' | 'system' | undefined,
      skipCache: false,
      skipNegativeCache: false,
      throwOnFailure: false,
      notifyAttribution: vi.fn(),
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockGetFailure.mockResolvedValue(null);
    mockReadValidCachedDescription.mockResolvedValue(null);
    mockEnterSingleFlight.mockResolvedValue({ acquired: true, coalesced: null });
    mockCacheStore.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // The durable sticker tests register a real store; clear it per-test.
    resetAssetDescriptionStoreRegistration();
  });

  it('positive-cache hit resolves with the cached description and notifies attribution', async () => {
    mockReadValidCachedDescription.mockResolvedValue({
      description: 'A cached description',
      model: 'cached-model',
    });
    const notifyAttribution = vi.fn();

    const result = await runDescribeImageGates(baseInput({ notifyAttribution }));

    expect(result).toEqual({ kind: 'resolved', description: 'A cached description' });
    expect(notifyAttribution).toHaveBeenCalledWith({ model: 'cached-model', fromCache: true });
    expect(mockGetFailure).not.toHaveBeenCalled();
    expect(mockEnterSingleFlight).not.toHaveBeenCalled();
  });

  it('skipCache: true bypasses the positive cache entirely', async () => {
    mockReadValidCachedDescription.mockResolvedValue({
      description: 'A cached description',
      model: 'cached-model',
    });

    const result = await runDescribeImageGates(baseInput({ skipCache: true }));

    expect(mockReadValidCachedDescription).not.toHaveBeenCalled();
    expect(result).toEqual({ kind: 'proceed', flight: { acquired: true, coalesced: null } });
  });

  it('negative-cache hit with throwOnFailure: false resolves with the buildFailureFallback render', async () => {
    mockGetFailure.mockResolvedValue({
      category: ApiErrorCategory.RATE_LIMIT,
      cachedAt: '2026-04-28T18:22:42.000Z',
    });

    const result = await runDescribeImageGates(
      baseInput({ apiKeySource: 'system', throwOnFailure: false })
    );

    expect(result).toEqual({
      kind: 'resolved',
      description: buildFailureFallback(ApiErrorCategory.RATE_LIMIT, 'system', mockAttachment.name),
    });
    expect(mockEnterSingleFlight).not.toHaveBeenCalled();
  });

  it('negative-cache hit with throwOnFailure: true throws VisionModelError carrying the cached category', async () => {
    mockGetFailure.mockResolvedValue({
      category: ApiErrorCategory.CONTENT_POLICY,
      cachedAt: '2026-04-28T18:22:42.000Z',
    });

    let caught: unknown;
    try {
      await runDescribeImageGates(baseInput({ throwOnFailure: true }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(VisionModelError);
    expect((caught as VisionModelError).category).toBe(ApiErrorCategory.CONTENT_POLICY);
    expect(mockEnterSingleFlight).not.toHaveBeenCalled();
  });

  it('skipNegativeCache: true runs checkNegativeCache with longTtlOnly: true — a SHORT-TTL failure does not short-circuit', async () => {
    // RATE_LIMIT is transient (not in LONG_TTL_FAILURE_CATEGORIES) — the reference
    // path re-attempts rather than honoring it.
    mockGetFailure.mockResolvedValue({
      category: ApiErrorCategory.RATE_LIMIT,
      cachedAt: '2026-04-28T18:22:42.000Z',
    });

    const result = await runDescribeImageGates(baseInput({ skipNegativeCache: true }));

    expect(mockGetFailure).toHaveBeenCalledWith(cacheKeyOptions);
    expect(result).toEqual({ kind: 'proceed', flight: { acquired: true, coalesced: null } });
  });

  it('skipNegativeCache: true still honors a LONG-TTL cached failure — it short-circuits', async () => {
    mockGetFailure.mockResolvedValue({
      category: ApiErrorCategory.CONTENT_POLICY,
      cachedAt: '2026-04-28T18:22:42.000Z',
    });

    const result = await runDescribeImageGates(baseInput({ skipNegativeCache: true }));

    expect(result).toEqual({
      kind: 'resolved',
      description: buildFailureFallback(
        ApiErrorCategory.CONTENT_POLICY,
        undefined,
        mockAttachment.name
      ),
    });
    expect(mockEnterSingleFlight).not.toHaveBeenCalled();
  });

  it('single-flight coalesced resolves with the winner description and notifies attribution', async () => {
    mockEnterSingleFlight.mockResolvedValue({
      acquired: false,
      coalesced: { description: 'Winner description', model: 'winner-model' },
    });
    const notifyAttribution = vi.fn();

    const result = await runDescribeImageGates(baseInput({ notifyAttribution }));

    expect(result).toEqual({ kind: 'resolved', description: 'Winner description' });
    expect(notifyAttribution).toHaveBeenCalledWith({ model: 'winner-model', fromCache: true });
  });

  it('all gates pass through to proceed, returning the single-flight handle', async () => {
    const flight = { acquired: true, coalesced: null };
    mockEnterSingleFlight.mockResolvedValue(flight);

    const result = await runDescribeImageGates(baseInput());

    expect(result).toEqual({ kind: 'proceed', flight });
    expect(mockEnterSingleFlight).toHaveBeenCalledWith(cacheKeyOptions, mockAttachment, false);
  });

  it('gate ORDER: a positive-cache hit wins over a cached failure, and single-flight is never entered', async () => {
    mockReadValidCachedDescription.mockResolvedValue({
      description: 'A cached description',
      model: 'cached-model',
    });
    mockGetFailure.mockResolvedValue({
      category: ApiErrorCategory.RATE_LIMIT,
      cachedAt: '2026-04-28T18:22:42.000Z',
    });

    const result = await runDescribeImageGates(baseInput());

    expect(result).toEqual({ kind: 'resolved', description: 'A cached description' });
    expect(mockGetFailure).not.toHaveBeenCalled();
    expect(mockEnterSingleFlight).not.toHaveBeenCalled();
  });

  describe('durable asset read (tier-3 fallthrough: stickers and emoji)', () => {
    const stickerAttachment: AttachmentMetadata = {
      id: '123456789012345679',
      url: 'https://cdn.discordapp.com/stickers/sticker.png',
      name: 'Cool Sticker',
      contentType: 'image/png',
      isSticker: true,
    };
    // Caller's own model: paid tier, the same tier as `durableRow`, so the hit
    // tests pin the equal-tier boundary. Deliberately different from the row's
    // producer so the L1 re-promotion attribution below can't pass by accident.
    const stickerKeyOptions = {
      attachmentId: stickerAttachment.id,
      url: stickerAttachment.url,
      model: 'caller-model',
    };
    const durableRow = {
      snowflake: '123456789012345679',
      kind: 'sticker',
      name: 'Cool Sticker',
      description: 'A waving green frog sticker',
      model: 'paid-model',
      tier: 2,
      createdAt: new Date(),
    };

    /**
     * A REAL AssetDescriptionStore whose `findUnique` behaves as given — the
     * tests drive the gates' durable read through the real registry + helper,
     * so `findUnique` calls are the observable for "the durable layer was
     * consulted".
     */
    function registerStoreWith(findUnique: ReturnType<typeof vi.fn>): ReturnType<typeof vi.fn> {
      const prisma = {
        discordAssetDescription: { findUnique, create: vi.fn() },
      } as unknown as PrismaClient;
      registerAssetDescriptionStore(new AssetDescriptionStore(prisma));
      return findUnique;
    }

    function stickerInput(overrides: Partial<Parameters<typeof runDescribeImageGates>[0]> = {}) {
      return baseInput({
        cacheKeyOptions: stickerKeyOptions,
        attachment: stickerAttachment,
        ...overrides,
      });
    }

    it('a durable hit outranks a primed negative cache: resolves with the row description, no negative-cache consult, no flight', async () => {
      // The asset was described successfully once; a later transient-failure
      // entry must not re-trigger a vision call for it — that is why the
      // durable read sits BEFORE the negative-cache check.
      registerStoreWith(vi.fn().mockResolvedValue(durableRow));
      mockGetFailure.mockResolvedValue({
        category: ApiErrorCategory.RATE_LIMIT,
        cachedAt: '2026-04-28T18:22:42.000Z',
      });
      const notifyAttribution = vi.fn();

      const result = await runDescribeImageGates(stickerInput({ notifyAttribution }));

      expect(result).toEqual({ kind: 'resolved', description: durableRow.description });
      expect(notifyAttribution).toHaveBeenCalledWith({ model: 'paid-model', fromCache: true });
      expect(mockGetFailure).not.toHaveBeenCalled();
      expect(mockEnterSingleFlight).not.toHaveBeenCalled();
    });

    it("re-promotes the L1 canonical entry under the ROW's own model, never the caller's", async () => {
      registerStoreWith(vi.fn().mockResolvedValue(durableRow));

      await runDescribeImageGates(stickerInput());

      expect(mockCacheStore).toHaveBeenCalledWith(
        { ...stickerKeyOptions, model: 'paid-model' },
        durableRow.description
      );
    });

    it("a row below the caller's tier is a miss: the negative cache and the flight run", async () => {
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));

      const result = await runDescribeImageGates(stickerInput());

      expect(findUnique).toHaveBeenCalled();
      expect(mockGetFailure).toHaveBeenCalledWith(stickerKeyOptions);
      expect(result.kind).toBe('proceed');
    });

    it('a below-tier row fires no attribution and no L1 re-promotion', async () => {
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));
      const notifyAttribution = vi.fn();

      await runDescribeImageGates(stickerInput({ notifyAttribution }));

      expect(notifyAttribution).not.toHaveBeenCalled();
      expect(mockCacheStore).not.toHaveBeenCalled();
    });

    it('a below-tier row serves over a cached long-TTL failure instead of the placeholder (throwOnFailure: false)', async () => {
      // The accepted-limit case: the paid describe was refused (CONTENT_POLICY,
      // long-TTL cached), so the only stored description is the free-tier row.
      // Free-but-described beats undescribed — the row answers, not the placeholder.
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));
      mockGetFailure.mockResolvedValue({
        category: ApiErrorCategory.CONTENT_POLICY,
        cachedAt: '2026-04-28T18:22:42.000Z',
      });
      const notifyAttribution = vi.fn();

      const result = await runDescribeImageGates(
        stickerInput({ notifyAttribution, throwOnFailure: false })
      );

      expect(result).toEqual({ kind: 'resolved', description: durableRow.description });
      expect(notifyAttribution).toHaveBeenCalledWith({ model: 'paid-model', fromCache: true });
      expect(mockCacheStore).toHaveBeenCalledWith(
        { ...stickerKeyOptions, model: 'paid-model' },
        durableRow.description
      );
      expect(mockEnterSingleFlight).not.toHaveBeenCalled();
    });

    it('throwOnFailure: true also serves the below-tier row over a cached failure — no throw', async () => {
      // The row wins BEFORE the throw branch, so the fallback loop keeps the
      // pre-tier-gate behavior too (a row hit never reached the loop).
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));
      mockGetFailure.mockResolvedValue({
        category: ApiErrorCategory.CONTENT_POLICY,
        cachedAt: '2026-04-28T18:22:42.000Z',
      });
      const notifyAttribution = vi.fn();

      const result = await runDescribeImageGates(
        stickerInput({ notifyAttribution, throwOnFailure: true })
      );

      expect(result).toEqual({ kind: 'resolved', description: durableRow.description });
    });

    it('the below-tier-serve runs the shared seam exactly once — attribution and L1 re-promotion, nothing else', async () => {
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));
      mockGetFailure.mockResolvedValue({
        category: ApiErrorCategory.CONTENT_POLICY,
        cachedAt: '2026-04-28T18:22:42.000Z',
      });
      const notifyAttribution = vi.fn();

      const result = await runDescribeImageGates(stickerInput({ notifyAttribution }));

      expect(result).toEqual({ kind: 'resolved', description: durableRow.description });
      expect(notifyAttribution).toHaveBeenCalledExactlyOnceWith({
        model: 'paid-model',
        fromCache: true,
      });
      expect(mockCacheStore).toHaveBeenCalledExactlyOnceWith(
        { ...stickerKeyOptions, model: 'paid-model' },
        durableRow.description
      );
      expect(mockGetFailure).toHaveBeenCalledExactlyOnceWith(stickerKeyOptions);
    });

    // The tier-1 case is the one that pins "no model counts as the free tier";
    // a paid-tier row would be served under either reading.
    it.each([
      { tier: 2, model: undefined },
      { tier: 1, model: undefined },
      { tier: 1, model: '' },
    ])('a caller with no model ($model) is served by a tier-$tier row', async ({ tier, model }) => {
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier }));
      const noModelKeyOptions = {
        attachmentId: stickerAttachment.id,
        url: stickerAttachment.url,
        model,
      };

      const result = await runDescribeImageGates(
        stickerInput({ cacheKeyOptions: noModelKeyOptions })
      );

      expect(result).toEqual({ kind: 'resolved', description: durableRow.description });
      expect(mockCacheStore).toHaveBeenCalledWith(
        { ...noModelKeyOptions, model: 'paid-model' },
        durableRow.description
      );
    });

    it('the below-tier debug log carries only the snowflake and the two tiers', async () => {
      registerStoreWith(vi.fn().mockResolvedValue({ ...durableRow, tier: 1 }));
      mockLogger.debug.mockClear();

      await runDescribeImageGates(stickerInput());

      expect(mockLogger.debug).toHaveBeenCalledExactlyOnceWith(
        { snowflake: stickerAttachment.id, rowTier: 1, callerTier: 2 },
        expect.any(String)
      );
    });

    it('a non-sticker attachment never consults the durable store', async () => {
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue(durableRow));

      const result = await runDescribeImageGates(baseInput());

      expect(findUnique).not.toHaveBeenCalled();
      expect(result.kind).toBe('proceed');
    });

    it('an emoji attachment consults the durable store and a hit resolves with the row description', async () => {
      const emojiAttachment: AttachmentMetadata = {
        id: '1406074680338813041',
        url: 'https://cdn.discordapp.com/emojis/1406074680338813041.gif',
        name: 'spray',
        contentType: 'image/gif',
        isEmoji: true,
      };
      const emojiRow = {
        ...durableRow,
        snowflake: emojiAttachment.id,
        kind: 'emoji',
        name: 'spray',
      };
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue(emojiRow));
      const notifyAttribution = vi.fn();

      const result = await runDescribeImageGates(
        baseInput({
          cacheKeyOptions: {
            attachmentId: emojiAttachment.id,
            url: emojiAttachment.url,
            model: 'caller-model',
          },
          attachment: emojiAttachment,
          notifyAttribution,
        })
      );

      expect(findUnique).toHaveBeenCalledWith({ where: { snowflake: emojiAttachment.id } });
      expect(result).toEqual({ kind: 'resolved', description: emojiRow.description });
      expect(notifyAttribution).toHaveBeenCalledWith({ model: 'paid-model', fromCache: true });
    });

    it('an emoji with no attachment id cannot key the durable read and proceeds', async () => {
      const noIdEmoji: AttachmentMetadata = {
        id: undefined,
        url: 'https://cdn.discordapp.com/emojis/1406074680338813041.gif',
        name: 'spray',
        contentType: 'image/gif',
        isEmoji: true,
      };
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue(durableRow));

      const result = await runDescribeImageGates(
        baseInput({
          cacheKeyOptions: { url: noIdEmoji.url, model: 'caller-model' },
          attachment: noIdEmoji,
        })
      );

      expect(findUnique).not.toHaveBeenCalled();
      expect(result.kind).toBe('proceed');
    });

    it('skipCache: true skips the durable read — a fresh describe is honored', async () => {
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue(durableRow));

      const result = await runDescribeImageGates(stickerInput({ skipCache: true }));

      expect(findUnique).not.toHaveBeenCalled();
      expect(result.kind).toBe('proceed');
    });

    it('a durable miss falls through to the negative cache and the flight as usual', async () => {
      registerStoreWith(vi.fn().mockResolvedValue(null));

      const result = await runDescribeImageGates(stickerInput());

      expect(mockGetFailure).toHaveBeenCalledWith(stickerKeyOptions);
      expect(result.kind).toBe('proceed');
    });

    it('a dormant durable layer (no registered store) proceeds as a miss', async () => {
      const result = await runDescribeImageGates(stickerInput());

      expect(result.kind).toBe('proceed');
      expect(mockGetFailure).toHaveBeenCalledWith(stickerKeyOptions);
    });

    it('a sticker with no attachment id cannot key the durable read and proceeds', async () => {
      const noIdSticker: AttachmentMetadata = { ...stickerAttachment, id: undefined };
      const findUnique = registerStoreWith(vi.fn().mockResolvedValue(durableRow));

      const result = await runDescribeImageGates(
        baseInput({
          cacheKeyOptions: { url: noIdSticker.url, model: 'caller-model' },
          attachment: noIdSticker,
        })
      );

      expect(findUnique).not.toHaveBeenCalled();
      expect(result.kind).toBe('proceed');
    });

    it('a Prisma failure in the durable read degrades to a normal proceed — no throw', async () => {
      // The store's own try/catch must convert the DB hiccup into a miss so
      // the describe proceeds through the normal vision path.
      registerStoreWith(vi.fn().mockRejectedValue(new Error('database hiccup')));

      const result = await runDescribeImageGates(stickerInput());

      expect(result.kind).toBe('proceed');
      expect(mockCacheStore).not.toHaveBeenCalled();
    });
  });
});

describe('isTransientVisionFailure', () => {
  const expectedTransient = new Set<ApiErrorCategory>([
    ApiErrorCategory.RATE_LIMIT,
    ApiErrorCategory.SERVER_ERROR,
    ApiErrorCategory.NETWORK,
    ApiErrorCategory.ROUTING_EXHAUSTED,
    ApiErrorCategory.EMPTY_RESPONSE,
  ]);

  const expectedNonTransient = new Set<ApiErrorCategory>([
    ApiErrorCategory.TIMEOUT,
    ApiErrorCategory.CREDIT_EXHAUSTION,
    ApiErrorCategory.FREE_TIER_QUOTA,
    ApiErrorCategory.QUOTA_EXCEEDED,
    ApiErrorCategory.BAD_REQUEST,
    ApiErrorCategory.MEDIA_NOT_FOUND,
    ApiErrorCategory.CONTENT_POLICY,
    ApiErrorCategory.CENSORED,
    ApiErrorCategory.MODEL_NOT_FOUND,
    ApiErrorCategory.PROVIDER_CONTENT_REFUSED,
    ApiErrorCategory.VOICE_NOT_FOUND,
    ApiErrorCategory.CLONING_FAILED,
    ApiErrorCategory.UNKNOWN,
  ]);

  it('classifies every ApiErrorCategory exhaustively', () => {
    const allCategories = Object.values(ApiErrorCategory);
    const classified = new Set<ApiErrorCategory>([
      ApiErrorCategory.AUTHENTICATION,
      ...expectedTransient,
      ...expectedNonTransient,
    ]);
    expect(new Set(allCategories)).toEqual(classified);
  });

  it.each([...expectedTransient])(
    'returns true for transient category %s regardless of key source',
    category => {
      expect(isTransientVisionFailure(category, 'system')).toBe(true);
      expect(isTransientVisionFailure(category, 'user')).toBe(true);
      expect(isTransientVisionFailure(category, undefined)).toBe(true);
    }
  );

  it.each([...expectedNonTransient])(
    'returns false for non-transient/excluded category %s regardless of key source',
    category => {
      expect(isTransientVisionFailure(category, 'system')).toBe(false);
      expect(isTransientVisionFailure(category, 'user')).toBe(false);
      expect(isTransientVisionFailure(category, undefined)).toBe(false);
    }
  );

  it('treats AUTHENTICATION as transient only when the key is not user-owned', () => {
    expect(isTransientVisionFailure(ApiErrorCategory.AUTHENTICATION, 'system')).toBe(true);
    expect(isTransientVisionFailure(ApiErrorCategory.AUTHENTICATION, undefined)).toBe(true);
    expect(isTransientVisionFailure(ApiErrorCategory.AUTHENTICATION, 'user')).toBe(false);
  });
});

describe('hasHonouredCachedFailure', () => {
  const attachment = { id: 'att-9', url: 'https://cdn.discordapp.com/a/b/c.png' };

  beforeEach(() => {
    mockGetFailure.mockReset();
  });

  it('asks the negative cache about this model and attachment', async () => {
    mockGetFailure.mockResolvedValue(null);

    expect(await hasHonouredCachedFailure(attachment, 'vendor/model')).toBe(false);
    expect(mockGetFailure).toHaveBeenCalledWith({
      attachmentId: 'att-9',
      url: attachment.url,
      model: 'vendor/model',
    });
  });

  it('is true for a long-lived cached failure', async () => {
    mockGetFailure.mockResolvedValue({ category: ApiErrorCategory.CONTENT_POLICY });

    expect(await hasHonouredCachedFailure(attachment, 'vendor/model')).toBe(true);
  });

  it('is false for a transient cached failure, which the retry path does not honour', async () => {
    mockGetFailure.mockResolvedValue({ category: ApiErrorCategory.RATE_LIMIT });

    expect(await hasHonouredCachedFailure(attachment, 'vendor/model')).toBe(false);
  });
});
