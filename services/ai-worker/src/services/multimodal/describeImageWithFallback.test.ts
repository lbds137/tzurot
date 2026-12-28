/**
 * Tests for describeImageWithFallback — the Phase-4 vision fallback loop.
 *
 * The wrapper turns the single-model `describeImage` into a retry-down-the-chain:
 * on a RETRYABLE failure it advances to the next fallback tier; on a TERMINATE
 * category (the attachment itself can't be fetched, so no tier could see it) it
 * short-circuits to a placeholder; on an all-AUTH exhaustion it surfaces the
 * "configure your key" guidance.
 *
 * Collaborators mocked here:
 * - `describeImage` / `selectVisionModel` / `buildFailureFallback` from VisionProcessor
 *   (the REAL `VisionModelError` and `VISION_TERMINATE_CATEGORIES` are kept via importOriginal).
 * - `resolveVisionAuth` from visionAuthResolver (the REAL
 *   `visionAuthFailFastDescription` is kept) and `createVisionQuotaTracker` from
 *   visionQuotaTracker.
 * - the paid floor (fallbackVisionModel setting) to be deterministic
 *   (the REAL `ApiErrorCategory` is kept).
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  AIProvider,
  AUTO_ROUTER_MODEL,
  FREE_ROUTER_MODEL,
  MODEL_DEFAULTS,
  ZAI_FREE_TIER_MODEL,
  isZaiFreeTierModel,
} from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { EncryptionMisconfiguredError } from '../ApiKeyResolver.js';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  composeVisionTiers,
  composeWalkTiers,
  describeImageWithFallback,
  sinkFreeRouteFallbacks,
} from './describeImageWithFallback.js';
import { describeImage, selectVisionModel } from './VisionProcessor.js';
import { buildFailureFallback, VisionModelError } from './visionDescribeGates.js';
import { resolveVisionAuth } from './visionAuthResolver.js';
import type { ResolveVisionConfigOptions, VisionConfigResult } from './visionAuthResolver.js';
import { createVisionQuotaTracker, type VisionQuotaTracker } from './visionQuotaTracker.js';

const FALLBACK_PAID_MODEL = 'openrouter/paid-floor';

// common-types: keep everything real except getConfig (we only need
// the paid floor (fallbackVisionModel system setting) to be deterministic —
// registered through the real ambient accessor in beforeAll — and a silent
// logger. The free floor deliberately stays on its registry fallback.
beforeAll(() => {
  registerSystemSettings({
    get: (key: string) =>
      key === 'fallbackVisionModel'
        ? 'openrouter/paid-floor'
        : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
  } as unknown as SystemSettingsService);
});

afterAll(() => resetSystemSettingsRegistration());

// One shared logger object rather than a fresh one per createLogger call: the
// exhausted-chain warn is the only place the last attempt's routed model
// surfaces, so its spy has to be reachable from the tests below.
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

const mockZaiReactor = vi.fn().mockResolvedValue(undefined);
vi.mock('../../redis.js', () => ({
  zaiFreeTierFailureReactor: (...args: unknown[]) => mockZaiReactor(...args),
  visionDescriptionCache: {
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
    get: vi.fn().mockResolvedValue(null),
    getCanonical: vi.fn().mockResolvedValue(null),
    store: vi.fn().mockResolvedValue(undefined),
    getFailure: vi.fn().mockResolvedValue(null),
    storeFailure: vi.fn().mockResolvedValue(undefined),
  },
  visionFallbackQuota: { tryConsume: vi.fn().mockResolvedValue(true) },
  checkModelVisionSupport: vi.fn().mockResolvedValue(false),
  zaiFreeTierAdmission: {
    admit: vi.fn().mockResolvedValue({ admitted: false, reason: 'disabled' }),
    systemKey: vi.fn().mockReturnValue(undefined),
    isEnabled: vi.fn().mockReturnValue(false),
  },
}));

// VisionProcessor: mock describeImage/selectVisionModel.
vi.mock('./VisionProcessor.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./VisionProcessor.js')>();
  return {
    ...actual,
    describeImage: vi.fn(),
    selectVisionModel: vi.fn(),
  };
});

// visionDescribeGates: mock buildFailureFallback, keep the REAL VisionModelError +
// VISION_TERMINATE_CATEGORIES so the wrapper's `instanceof` and terminate-set
// membership checks behave against real values.
vi.mock('./visionDescribeGates.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./visionDescribeGates.js')>();
  return {
    ...actual,
    // Declaration-time real-string impl as a safety default; beforeEach re-sets it
    // to the source-aware `[fallback:<category>/<source>]` render the assertions use.
    // (visionAuthFailFastDescription calls this at CALL time — no module-load bake.)
    buildFailureFallback: vi.fn(
      (category: unknown, source?: unknown) =>
        `[Image unavailable: mock ${String(category)}/${String(source ?? 'none')}]`
    ),
  };
});

// visionAuthResolver: mock resolveVisionAuth, keep the REAL
// visionAuthFailFastDescription (it delegates to the mocked buildFailureFallback
// above at call time).
vi.mock('./visionAuthResolver.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./visionAuthResolver.js')>();
  return {
    ...actual,
    resolveVisionAuth: vi.fn(),
  };
});

vi.mock('./visionQuotaTracker.js', () => ({
  createVisionQuotaTracker: vi.fn(),
}));

const mockDescribeImage = vi.mocked(describeImage);
const mockSelectVisionModel = vi.mocked(selectVisionModel);
const mockBuildFailureFallback = vi.mocked(buildFailureFallback);
const mockResolveVisionAuth = vi.mocked(resolveVisionAuth);
const mockCreateVisionQuotaTracker = vi.mocked(createVisionQuotaTracker);

/** A resolved-auth result whose config.model echoes the requested tier model. */
function resolvedFor(model: string): VisionConfigResult {
  return {
    kind: 'resolved',
    config: {
      providerRoutingOptOut: false,
      apiKey: 'k',
      provider: AIProvider.OpenRouter,
      model,
      source: 'system',
      isGuestMode: false,
    },
  };
}

function makePersonality(overrides: Partial<LoadedPersonality> = {}): LoadedPersonality {
  return {
    id: 'pers-1',
    ownerId: 'owner-1',
    name: 'TestPersona',
    slug: 'test',
    model: 'glm-5.1',
    visionModel: 'primary/model',
    visionFallbackModels: [],
    systemPrompt: '',
    temperature: 0.7,
    topP: 1,
    ...overrides,
  } as unknown as LoadedPersonality;
}

const attachment: AttachmentMetadata = {
  id: '123456789012345678',
  url: 'https://cdn.discordapp.com/img.png',
  contentType: 'image/png',
  name: 'img.png',
  size: 100,
} as AttachmentMetadata;

const mockTryResolveUserKey = vi.fn();
let mockTryClaimOwnZaiVision = vi.fn<() => boolean>();

function makeAuthOptions(
  overrides: Partial<ResolveVisionConfigOptions> = {}
): ResolveVisionConfigOptions {
  return {
    personality: makePersonality(),
    mainProvider: undefined,
    mainApiKey: undefined,
    isGuestMode: false,
    userId: 'user-1',
    apiKeyResolver: {
      tryResolveUserKey: mockTryResolveUserKey,
    } as unknown as ResolveVisionConfigOptions['apiKeyResolver'],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: user has NO OpenRouter key — the pre-BYOK-ordering baseline.
  mockTryResolveUserKey.mockResolvedValue(null);
  mockTryClaimOwnZaiVision = vi.fn<() => boolean>().mockReturnValue(true);
  // Default quota tracker — always allows.
  mockCreateVisionQuotaTracker.mockReturnValue({
    tryConsume: vi.fn().mockResolvedValue(true),
    canClaimOwnZaiVision: vi.fn().mockReturnValue(true),
    tryClaimOwnZaiVision: mockTryClaimOwnZaiVision,
    ownZaiPlanKey: vi.fn().mockResolvedValue(null),
  } satisfies VisionQuotaTracker);
  // Default: resolve auth to the tier's own model (exercises dedup-by-resolved-model realistically).
  mockResolveVisionAuth.mockImplementation(async tierModel => resolvedFor(tierModel));
  // Default buildFailureFallback: `[fallback:<category>/<source>]` — source-aware so the
  // fail-fast render (source 'user') stays distinguishable from an attempted-401 (source
  // 'system') now that both derive from the same mocked function at call time.
  mockBuildFailureFallback.mockImplementation(
    (category: ApiErrorCategory, source?: 'user' | 'system') =>
      `[fallback:${category}/${source ?? 'none'}]`
  );
});

describe('composeVisionTiers', () => {
  it('produces order = [primary, ...visionFallbackModels, floor]', () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
    const tiers = composeVisionTiers('primary/model', personality, false);
    // primary + tier-a + tier-b fill MAX_VISION_FALLBACK_TIERS (3); the floor is kept
    // outside the cap and appended after them.
    expect(tiers).toEqual(['primary/model', 'tier-a', 'tier-b', FALLBACK_PAID_MODEL]);
  });

  it('appends the paid floor (fallbackVisionModel setting) when NOT guest mode', () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', FALLBACK_PAID_MODEL]);
  });

  it('appends the free floor (FREE_ROUTER_MODEL) when guest mode', () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    const tiers = composeVisionTiers('primary/model', personality, true);
    expect(tiers).toEqual(['primary/model', FREE_ROUTER_MODEL]);
  });

  it('dedups repeated models across primary/fallbacks/floor', () => {
    // primary === a fallback, and the floor === primary → collapses to unique set.
    const personality = makePersonality({
      visionFallbackModels: ['primary/model', FALLBACK_PAID_MODEL],
    });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', FALLBACK_PAID_MODEL]);
  });

  it('caps primary + fallbacks at 3 (MAX_VISION_FALLBACK_TIERS) and keeps the floor', () => {
    const personality = makePersonality({
      visionFallbackModels: ['tier-a', 'tier-b', 'tier-c', 'tier-d'],
    });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', 'tier-a', 'tier-b', FALLBACK_PAID_MODEL]);
  });

  it('never reorders on its own — the stamped free-first order is preserved as-composed', () => {
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    // The stamped members keep their composed order — that is the assertion here.
    // The cap keeps primary + both stamped fallbacks; the paid floor is appended after
    // them and is not a router alias, so no concrete successor follows it.
    const tiers = composeVisionTiers('qwen/qwen3.7-plus', personality, false);
    expect(tiers).toEqual([
      'qwen/qwen3.7-plus',
      FREE_ROUTER_MODEL,
      'openrouter/auto',
      FALLBACK_PAID_MODEL,
    ]);
  });

  it('appends nothing when the alias is NOT the tail — something concrete already follows', () => {
    const personality = makePersonality({ visionFallbackModels: [AUTO_ROUTER_MODEL] });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', AUTO_ROUTER_MODEL, FALLBACK_PAID_MODEL]);
    expect(tiers).not.toContain(MODEL_DEFAULTS.VISION_FALLBACK);
  });

  it('drops empty-string models', () => {
    const personality = makePersonality({ visionFallbackModels: ['', 'tier-a', ''] });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', 'tier-a', FALLBACK_PAID_MODEL]);
  });

  it('appends nothing after a concrete paid floor — the alias-only successor is the router alias case', () => {
    // Uses the outer (module-level) registration: floor = 'openrouter/paid-floor', a
    // concrete model, so there is nothing for a router-alias successor to guard against.
    const personality = makePersonality({ visionFallbackModels: [] });
    const tiers = composeVisionTiers('primary/model', personality, false);
    expect(tiers).toEqual(['primary/model', FALLBACK_PAID_MODEL]);
  });

  describe('router-alias paid floor (AUTO_ROUTER_MODEL)', () => {
    beforeAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? AUTO_ROUTER_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    afterAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? FALLBACK_PAID_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    it('appends the concrete VISION_FALLBACK after the router-alias floor when non-guest', () => {
      const personality = makePersonality({ visionFallbackModels: [] });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual(['primary/model', AUTO_ROUTER_MODEL, MODEL_DEFAULTS.VISION_FALLBACK]);
    });

    it('guest mode is untouched — the alias floor stays the free floor, no concrete successor', () => {
      const personality = makePersonality({ visionFallbackModels: [] });
      const tiers = composeVisionTiers('primary/model', personality, true);
      expect(tiers).toEqual(['primary/model', FREE_ROUTER_MODEL]);
      expect(tiers).not.toContain(MODEL_DEFAULTS.VISION_FALLBACK);
    });

    it('dedups the concrete successor when it is already a stamped fallback', () => {
      const personality = makePersonality({
        visionFallbackModels: [MODEL_DEFAULTS.VISION_FALLBACK],
      });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers.filter(model => model === MODEL_DEFAULTS.VISION_FALLBACK)).toHaveLength(1);
    });

    it('appends the concrete successor after a router-alias floor', () => {
      // primary + tier-a are capped as-is, then the router-alias floor is appended and
      // the tail is the alias — so the concrete VISION_FALLBACK follows it as a fourth
      // tier, so the chain never ends on a router with nothing concrete left.
      const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual([
        'primary/model',
        'tier-a',
        AUTO_ROUTER_MODEL,
        MODEL_DEFAULTS.VISION_FALLBACK,
      ]);
      expect(tiers).toHaveLength(4);
    });

    it('composes the production five-tier chain: cap plus the alias floor plus its concrete successor', () => {
      // primary + tier-a + tier-b fill the cap (3), the router-alias floor is appended
      // outside it, and the concrete VISION_FALLBACK follows the alias as the fifth tier.
      const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual([
        'primary/model',
        'tier-a',
        'tier-b',
        AUTO_ROUTER_MODEL,
        MODEL_DEFAULTS.VISION_FALLBACK,
      ]);
      expect(tiers).toHaveLength(5);
    });

    it('appends nothing when the concrete default is already earlier in the chain', () => {
      const personality = makePersonality({
        visionFallbackModels: [MODEL_DEFAULTS.VISION_FALLBACK],
      });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual(['primary/model', MODEL_DEFAULTS.VISION_FALLBACK, AUTO_ROUTER_MODEL]);
      expect(tiers.length).toBeLessThanOrEqual(3);
    });

    it('guest mode gets no concrete successor; the free floor stays the tail', () => {
      // Guest floor is always a free model (getFreeVisionFloor), so the stamped alias is
      // not the tail here: the free floor is. The billing firewall must hold regardless of
      // list shape, so the concrete default is asserted absent explicitly.
      const personality = makePersonality({
        visionFallbackModels: ['stamped-1', AUTO_ROUTER_MODEL],
      });
      const tiers = composeVisionTiers('primary/model', personality, true);
      expect(tiers).toEqual(['primary/model', 'stamped-1', AUTO_ROUTER_MODEL, FREE_ROUTER_MODEL]);
      expect(tiers).not.toContain(MODEL_DEFAULTS.VISION_FALLBACK);
    });
  });

  describe('router-alias paid floor (FREE_ROUTER_MODEL)', () => {
    beforeAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? FREE_ROUTER_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    afterAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? FALLBACK_PAID_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    it('appends the concrete VISION_FALLBACK after the router-alias floor when non-guest', () => {
      const personality = makePersonality({ visionFallbackModels: [] });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual(['primary/model', FREE_ROUTER_MODEL, MODEL_DEFAULTS.VISION_FALLBACK]);
    });

    it('guest mode gets no concrete successor — the billing firewall extends to the free-alias floor too', () => {
      // The existing guest tests here only cover AUTO_ROUTER_MODEL as the tail; the
      // firewall must hold identically when the alias itself IS the free floor.
      const personality = makePersonality({ visionFallbackModels: [] });
      const tiers = composeVisionTiers('primary/model', personality, true);
      expect(tiers).toEqual(['primary/model', FREE_ROUTER_MODEL]);
    });
  });

  describe('router alias arriving from the STAMPED list (empty floor)', () => {
    beforeAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? ''
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    afterAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? FALLBACK_PAID_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    it('appends the concrete successor when the floor is empty and a stamped alias is the tail', () => {
      // The paid floor is empty, so the stamped alias is the capped tail. A stamped alias
      // at the tail must still get the concrete successor rather than end on the router.
      const personality = makePersonality({
        visionFallbackModels: ['stamped-1', AUTO_ROUTER_MODEL],
      });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual([
        'primary/model',
        'stamped-1',
        AUTO_ROUTER_MODEL,
        MODEL_DEFAULTS.VISION_FALLBACK,
      ]);
    });

    it('appends the concrete successor when the floor is empty and the STAMPED alias is FREE_ROUTER_MODEL, not AUTO', () => {
      // Same shape as the AUTO_ROUTER_MODEL case above, but the stamped fallback that
      // survives the cap is the free-router alias — the concrete-terminal rule keys off
      // isRouterAliasModel, not the AUTO constant specifically.
      const personality = makePersonality({
        visionFallbackModels: ['stamped-1', FREE_ROUTER_MODEL],
      });
      const tiers = composeVisionTiers('primary/model', personality, false);
      expect(tiers).toEqual([
        'primary/model',
        'stamped-1',
        FREE_ROUTER_MODEL,
        MODEL_DEFAULTS.VISION_FALLBACK,
      ]);
    });
  });
});

describe('sinkFreeRouteFallbacks', () => {
  it('sinks free-route fallbacks below paid ones', () => {
    expect(
      sinkFreeRouteFallbacks(['qwen/qwen3.7-plus', FREE_ROUTER_MODEL, 'openrouter/auto'])
    ).toEqual(['qwen/qwen3.7-plus', 'openrouter/auto', FREE_ROUTER_MODEL]);
  });

  it('sinks :free-suffix models too, preserving relative order within each partition', () => {
    expect(
      sinkFreeRouteFallbacks(['primary/model', 'x-ai/grok-4.1:free', 'openrouter/auto'])
    ).toEqual(['primary/model', 'openrouter/auto', 'x-ai/grok-4.1:free']);
  });

  it('never moves a free-route PRIMARY — explicit config wins over the key signal', () => {
    const tiers = sinkFreeRouteFallbacks([FREE_ROUTER_MODEL, 'openrouter/auto']);
    expect(tiers).toEqual([FREE_ROUTER_MODEL, 'openrouter/auto']);
  });
});

describe('describeImageWithFallback', () => {
  it('returns the primary tier description and never falls back on success', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockResolvedValueOnce('primary description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('primary description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    // No selectVisionModel — describeOptions.model was supplied.
    expect(mockSelectVisionModel).not.toHaveBeenCalled();
  });

  it('surfaces the producing model as attribution on primary-tier success', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockImplementationOnce(async (_att, _pers, _guest, _key, options) => {
      (options as { onAttribution?: (a: unknown) => void }).onAttribution?.({
        model: 'primary/model',
        fromCache: false,
      });
      return 'primary description';
    });

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.attribution).toEqual({ model: 'primary/model', fromCache: false });
  });

  it('surfaces the provider-served model as routedModel when a fallback tier resolves through a router alias', async () => {
    const personality = makePersonality({ visionFallbackModels: ['openrouter/auto'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockImplementationOnce(async (_att, _pers, _guest, _key, options) => {
        (options as { onAttribution?: (a: unknown) => void }).onAttribution?.({
          model: 'openrouter/auto',
          routedModel: 'google/gemini-2.5-flash',
          fromCache: false,
        });
        return 'auto description';
      });

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.attribution).toEqual({
      model: 'openrouter/auto',
      routedModel: 'google/gemini-2.5-flash',
      fromCache: false,
    });
  });

  describe('serving-tier log line', () => {
    const SERVED_MESSAGE = 'Vision fallback tier served the description';
    const servedCalls = (): unknown[][] =>
      mockLogger.info.mock.calls.filter(call => call[1] === SERVED_MESSAGE);

    it('logs tier 0, the model and the key source when the primary tier serves', async () => {
      const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
      mockDescribeImage.mockImplementationOnce(async (_att, _pers, _guest, _key, options) => {
        (options as { onAttribution?: (a: unknown) => void }).onAttribution?.({
          model: 'primary/model',
          fromCache: false,
        });
        return 'primary description';
      });

      await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
        model: 'primary/model',
      });

      expect(servedCalls()).toHaveLength(1);
      // Exact object: pins that no description text or filename rides along.
      expect(servedCalls()[0][0]).toEqual({
        attachmentId: attachment.id,
        isSticker: false,
        tierIndex: 0,
        model: 'primary/model',
        routedModel: undefined,
        fromCache: false,
        keySource: 'system',
      });
    });

    it('logs the fallback tier index and model when tier 0 fails retryable and tier 1 serves', async () => {
      const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
      mockDescribeImage
        .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
        .mockImplementationOnce(async (_att, _pers, _guest, _key, options) => {
          (options as { onAttribution?: (a: unknown) => void }).onAttribution?.({
            model: 'tier-a',
            routedModel: 'vendor/tier-a-served',
            fromCache: false,
          });
          return 'tier-a description';
        });

      const sticker = { ...attachment, isSticker: true };
      await describeImageWithFallback(sticker, personality, makeAuthOptions({ personality }), {
        model: 'primary/model',
      });

      expect(servedCalls()).toHaveLength(1);
      expect(servedCalls()[0][0]).toEqual({
        attachmentId: attachment.id,
        isSticker: true,
        tierIndex: 1,
        model: 'tier-a',
        routedModel: 'vendor/tier-a-served',
        fromCache: false,
        keySource: 'system',
      });
    });

    it('does not log the line for a terminate-category placeholder', async () => {
      const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
      mockDescribeImage.mockRejectedValueOnce(
        new VisionModelError(ApiErrorCategory.MEDIA_NOT_FOUND, 'gone')
      );

      await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
        model: 'primary/model',
      });

      expect(servedCalls()).toHaveLength(0);
    });
  });

  it('returns null attribution when the whole chain is exhausted', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockDescribeImage.mockRejectedValue(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.attribution).toBeNull();
  });

  it('logs at error and keeps the default tier order when the OpenRouter probe hits an encryption misconfiguration', async () => {
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    const misconfigured = new EncryptionMisconfiguredError();
    mockTryResolveUserKey.mockRejectedValue(misconfigured);
    // The probe runs lazily, only once the primary tier has failed.
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('described');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('described');
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: misconfigured, userId: 'user-1' }),
      expect.stringContaining('encryption misconfiguration')
    );
    // Fail-soft return stays false: the default order keeps the free route at tier 2.
    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).toEqual([
      'qwen/qwen3.7-plus',
      FREE_ROUTER_MODEL,
    ]);
  });

  it('walks the chain in BYOK order when the user has an OpenRouter key (7da570d8 shape)', async () => {
    // Incident chain: [qwen, free, auto]. With a paid key the walk must reach
    // openrouter/auto at tier 2, with the free route demoted to last resort.
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    mockTryResolveUserKey.mockResolvedValue('sk-or-user-key');
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('auto description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('auto description');
    // Seam: the probe asks the resolver for the USER's OpenRouter wallet entry.
    expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
    // Tier order crossing the auth seam: qwen first, then auto — free never reached.
    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).toEqual([
      'qwen/qwen3.7-plus',
      'openrouter/auto',
    ]);
  });

  it('keeps the stamped order and never probes the wallet for a guest', async () => {
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('free description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality, isGuestMode: true }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('free description');
    expect(mockTryResolveUserKey).not.toHaveBeenCalled();
    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).toEqual([
      'qwen/qwen3.7-plus',
      FREE_ROUTER_MODEL,
    ]);
  });

  it('never probes the wallet when the primary tier succeeds — even with a mixed tail', async () => {
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    mockTryResolveUserKey.mockResolvedValue('sk-or-user-key');
    mockDescribeImage.mockResolvedValueOnce('primary description');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'qwen/qwen3.7-plus',
    });

    expect(mockTryResolveUserKey).not.toHaveBeenCalled();
  });

  it('skips the wallet probe when the fallback tail has no free route (reorder is a no-op)', async () => {
    // Primary FAILS so the walk reaches the reorder point — the skip must come from the
    // tail-content gate, not from never advancing past tier 0.
    const personality = makePersonality({ visionFallbackModels: ['openrouter/auto'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('auto description');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'qwen/qwen3.7-plus',
    });

    expect(mockTryResolveUserKey).not.toHaveBeenCalled();
  });

  describe('wallet probe with an empty paid floor', () => {
    beforeAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? ''
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    afterAll(() => {
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModel'
            ? FALLBACK_PAID_MODEL
            : SYSTEM_SETTINGS_FALLBACKS[key as keyof typeof SYSTEM_SETTINGS_FALLBACKS],
      } as unknown as SystemSettingsService);
    });

    it('skips the wallet probe when the fallback tail is all free routes (reorder is a no-op)', async () => {
      // Deliberately NOT guest — the guest short-circuit lives in the probe itself, so an
      // authenticated user is what proves the tail-content gate skips the resolver call.
      // The paid floor is empty and both stamped fallbacks are free, so the tail is all-free.
      // Primary FAILS so the walk reaches the reorder point.
      const personality = makePersonality({
        visionFallbackModels: [FREE_ROUTER_MODEL, 'google/gemma-4-31b-it:free'],
      });
      mockDescribeImage
        .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
        .mockResolvedValueOnce('free description');

      await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
        model: 'qwen/qwen3.7-plus',
      });

      expect(mockTryResolveUserKey).not.toHaveBeenCalled();
    });
  });

  it('probes the wallet once when a free stamped fallback sits beside the paid floor, and runs the paid floor first', async () => {
    // A free stamped fallback plus the paid floor is not an all-free tail, so the probe runs
    // once. For an OpenRouter-key holder the sink then moves the paid floor ahead of the free
    // route, so the free route is reached only after the paid floor has failed.
    const personality = makePersonality({ visionFallbackModels: [FREE_ROUTER_MODEL] });
    mockTryResolveUserKey.mockResolvedValue('sk-or-user-key');
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('free description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('free description');
    expect(mockTryResolveUserKey).toHaveBeenCalledTimes(1);
    expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
    // Provider seam: the models that actually reached describeImage, in walk order.
    expect(mockDescribeImage.mock.calls.map(call => call[4]?.model)).toEqual([
      'qwen/qwen3.7-plus',
      FALLBACK_PAID_MODEL,
      FREE_ROUTER_MODEL,
    ]);
  });

  it('names the last attempt routed model on the exhausted-chain log', async () => {
    // The whole point of the instrumentation: every tier fails, and the chain log
    // has to name the model that actually served the LAST failure — for a router
    // alias the tier string is the alias, not the id that answered.
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL],
    });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockRejectedValue(
        new VisionModelError(ApiErrorCategory.EMPTY_RESPONSE, 'empty response', {
          routedModel: 'qwen/qwen-2.5-vl-72b-instruct',
        })
      );

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'openrouter/auto',
    });

    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        lastAttempt: expect.objectContaining({ routedModel: 'qwen/qwen-2.5-vl-72b-instruct' }),
      }),
      'Vision fallback chain exhausted — all tiers failed'
    );
  });

  it('promotes a non-OpenRouter paid tier on OpenRouter-key evidence (accepted slop, pinned)', async () => {
    // The sink is provider-agnostic while the key evidence is OpenRouter-only: a mixed
    // free + z.ai-paid tail reorders on an unrelated OpenRouter key. Pinned so a future
    // isFreeModel/provider-detection refactor cannot change this silently. The free
    // route is stamped FIRST so the assertion below fails unless the promotion ran.
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'z-ai/glm-4.8'],
    });
    mockTryResolveUserKey.mockResolvedValue('sk-or-user-key');
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('zai description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('zai description');
    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).toEqual([
      'qwen/qwen3.7-plus',
      'z-ai/glm-4.8',
    ]);
  });

  it('keeps the default order when the wallet probe throws (degrade, not fail)', async () => {
    const personality = makePersonality({
      visionFallbackModels: [FREE_ROUTER_MODEL, 'openrouter/auto'],
    });
    mockTryResolveUserKey.mockRejectedValue(new Error('redis down'));
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'refused'))
      .mockResolvedValueOnce('free description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'qwen/qwen3.7-plus' }
    );

    expect(result.description).toBe('free description');
    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).toEqual([
      'qwen/qwen3.7-plus',
      FREE_ROUTER_MODEL,
    ]);
  });

  it('advances to the next tier when the primary fails on a RETRYABLE category', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'))
      .mockResolvedValueOnce('second tier description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('second tier description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('also treats SERVER_ERROR as retryable and advances', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.SERVER_ERROR, 'boom'))
      .mockResolvedValueOnce('recovered');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('recovered');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('also treats ROUTING_EXHAUSTED as retryable and advances', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(
        new VisionModelError(ApiErrorCategory.ROUTING_EXHAUSTED, 'all providers ignored')
      )
      .mockResolvedValueOnce('recovered');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // A routing miss is host availability under the model's routing rules —
    // a different tier is a different set of hosts, so the chain advances.
    expect(result.description).toBe('recovered');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('advances past a tier that throws a NON-VisionModelError (e.g. createChatModel missing-key)', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(new Error('No API key available for provider openrouter'))
      .mockResolvedValueOnce('second tier description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // The loop is the graceful-degradation boundary — a non-VisionModelError advances
    // instead of propagating, so the next tier still gets a shot.
    expect(result.description).toBe('second tier description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('never throws — renders a generic fallback when selectVisionModel throws', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockSelectVisionModel.mockRejectedValueOnce(new Error('redis down'));

    // No describeOptions.model → the wrapper calls selectVisionModel, which throws BEFORE
    // the tier loop. The top-level catch must degrade to a generic fallback, not propagate.
    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality })
    );

    expect(mockBuildFailureFallback).toHaveBeenCalledWith(
      ApiErrorCategory.UNKNOWN,
      undefined,
      'img.png'
    );
    expect(mockDescribeImage).not.toHaveBeenCalled();
    expect(typeof result.description).toBe('string');
    expect(result.attribution).toBeNull();
  });

  it('advances on CONTENT_POLICY to the next tier', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.CONTENT_POLICY, 'filtered'))
      .mockResolvedValueOnce('second tier description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // CONTENT_POLICY is tier-specific (a different tier is a different provider/router),
    // so the loop advances rather than terminating.
    expect(result.description).toBe('second tier description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('advances on CENSORED to the next tier', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.CENSORED, 'censored'))
      .mockResolvedValueOnce('second tier description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // CENSORED is tier-specific (a different tier is a different model), so the loop
    // advances rather than terminating.
    expect(result.description).toBe('second tier description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(2);
  });

  it('walks the observed prod path: provider filter refusal, then router content_policy, then the third tier answers', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
    // First hop is the category TASK-747's fix advances on (a provider input filter);
    // second hop is the one this change advances on (a router content-policy refusal).
    mockDescribeImage
      .mockRejectedValueOnce(
        new VisionModelError(ApiErrorCategory.PROVIDER_CONTENT_REFUSED, 'data_inspection_failed')
      )
      .mockRejectedValueOnce(
        new VisionModelError(ApiErrorCategory.CONTENT_POLICY, 'content policy')
      )
      .mockResolvedValueOnce('third tier description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('third tier description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(3);
    expect(mockBuildFailureFallback).not.toHaveBeenCalled();
  });

  it('a CONTENT_POLICY refusal on the LAST tier exhausts the chain with the permanent placeholder', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockRejectedValue(
      new VisionModelError(ApiErrorCategory.CONTENT_POLICY, 'filtered')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe(`[fallback:${ApiErrorCategory.CONTENT_POLICY}/system]`);
    // primary/model, tier-a, and the paid floor are three distinct resolved models.
    expect(mockDescribeImage).toHaveBeenCalledTimes(3);
    expect(mockBuildFailureFallback).toHaveBeenLastCalledWith(
      ApiErrorCategory.CONTENT_POLICY,
      'system',
      'img.png'
    );
  });

  it('short-circuits on a TERMINATE category (MEDIA_NOT_FOUND) without trying later tiers', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a', 'tier-b'] });
    mockDescribeImage.mockRejectedValueOnce(
      new VisionModelError(ApiErrorCategory.MEDIA_NOT_FOUND, 'gone')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // Returns buildFailureFallback(MEDIA_NOT_FOUND, ...) immediately — no other tier
    // could fetch this attachment either, so the advance path is never taken.
    expect(result.description).toBe(`[fallback:${ApiErrorCategory.MEDIA_NOT_FOUND}/system]`);
    expect(mockBuildFailureFallback).toHaveBeenCalledWith(
      ApiErrorCategory.MEDIA_NOT_FOUND,
      expect.anything(),
      'img.png' // the filename crosses the seam so the placeholder can name the image
    );
    // Only the primary tier was attempted — no later tiers.
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
  });

  it('returns buildFailureFallback(lastCategory) when every tier fails on a non-auth category', async () => {
    // Three distinct tiers (primary + one fallback + paid floor), all rate-limited.
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockRejectedValue(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe(`[fallback:${ApiErrorCategory.RATE_LIMIT}/system]`);
    // primary/model, tier-a, and the paid floor are three distinct resolved models.
    expect(mockDescribeImage).toHaveBeenCalledTimes(3);
    // Source is threaded from the last attempted tier (resolvedFor → 'system').
    expect(mockBuildFailureFallback).toHaveBeenLastCalledWith(
      ApiErrorCategory.RATE_LIMIT,
      'system',
      'img.png'
    );
  });

  it('renders an attempted-401 via buildFailureFallback honoring the key source (NOT the fixed auth message)', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    // Every tier RESOLVES a key (resolvedFor → source 'system') then the provider 401s —
    // i.e. a revoked/expired SYSTEM key, not a missing user key.
    mockDescribeImage.mockRejectedValue(
      new VisionModelError(ApiErrorCategory.AUTHENTICATION, 'bad key')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // A resolved-key 401 must respect the source (buildFailureFallback maps system-source AUTH
    // to a non-blaming "temporarily unavailable"), NOT the fixed "configure your key" string
    // — which would wrongly tell a guest to fix a key they don't own.
    expect(result.description).toBe(`[fallback:${ApiErrorCategory.AUTHENTICATION}/system]`);
    expect(mockBuildFailureFallback).toHaveBeenCalledWith(
      ApiErrorCategory.AUTHENTICATION,
      'system',
      'img.png'
    );
  });

  it('renders the fail-fast auth placeholder (with the filename) when every tier resolves to failFast', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    // Never resolves auth — every tier fails fast on the provider.
    mockResolveVisionAuth.mockResolvedValue({ kind: 'failFast', provider: AIProvider.OpenRouter });

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // visionAuthFailFastDescription(attachment.name) → AUTH + 'user' + the filename.
    expect(result.description).toBe(`[fallback:${ApiErrorCategory.AUTHENTICATION}/user]`);
    expect(mockBuildFailureFallback).toHaveBeenCalledWith(
      ApiErrorCategory.AUTHENTICATION,
      'user',
      'img.png'
    );
    // failFast means describeImage is never invoked for any tier.
    expect(mockDescribeImage).not.toHaveBeenCalled();
  });

  it('does NOT surface the auth message when a real attempt failed before a downstream failFast', async () => {
    // Regression: tier 1 makes a GENUINE attempt that fails RATE_LIMIT (the shared free model
    // is rate-limited — the case this loop exists for); tiers 2+ then failFast because the
    // once-per-request quota is already exhausted. The exhaustion message must reflect the
    // REAL RATE_LIMIT failure, not clobber it to "configure your key."
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === 'primary/model'
        ? resolvedFor(tierModel)
        : { kind: 'failFast', provider: AIProvider.OpenRouter }
    );
    mockDescribeImage.mockRejectedValueOnce(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // Rendered via buildFailureFallback(RATE_LIMIT, <the attempted tier's source>), NOT the
    // auth placeholder — the genuine RATE_LIMIT failure survives the later failFast tiers.
    expect(result.description).toBe(`[fallback:${ApiErrorCategory.RATE_LIMIT}/system]`);
    expect(mockBuildFailureFallback).toHaveBeenCalledWith(
      ApiErrorCategory.RATE_LIMIT,
      'system',
      'img.png'
    );
    // Only tier 1 was actually attempted (tiers 2/3 failFast).
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
  });

  it('skips describeImage on a failFast tier and advances to the next (resolvable) tier', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    // First tier fails fast (no usable key); second tier resolves + succeeds.
    mockResolveVisionAuth
      .mockResolvedValueOnce({ kind: 'failFast', provider: AIProvider.OpenRouter })
      .mockImplementationOnce(async tierModel => resolvedFor(tierModel));
    mockDescribeImage.mockResolvedValueOnce('tier-a description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('tier-a description');
    // describeImage was called exactly once — only for the second (resolved) tier.
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
  });

  it('dedups by RESOLVED model — collapsed tiers hit describeImage only once', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    // Two DIFFERENT tier models resolve to the SAME model (broad-free collapse).
    mockResolveVisionAuth.mockImplementation(async () => resolvedFor('collapsed-free'));
    // First call fails retryably so the loop would advance; the second tier resolves
    // to the same model and must be SKIPPED (attempted-set dedup) → the floor (also
    // 'collapsed-free') is skipped too, so describeImage runs exactly once.
    mockDescribeImage.mockRejectedValueOnce(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited')
    );

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    // Every attempt collapsed onto 'collapsed-free' → only one real describeImage call.
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    // Chain exhausted on a retryable (rate-limit) category → generic fallback.
    expect(result.description).toBe(`[fallback:${ApiErrorCategory.RATE_LIMIT}/system]`);
  });

  it('passes throwOnFailure + skipNegativeCache to describeImage', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockDescribeImage.mockResolvedValueOnce('ok');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'primary/model',
    });

    expect(mockDescribeImage).toHaveBeenCalledWith(
      attachment,
      personality,
      false, // isGuestMode from resolved config
      'k', // apiKey from resolved config
      expect.objectContaining({
        throwOnFailure: true,
        skipNegativeCache: true,
        model: 'primary/model',
        provider: 'openrouter',
      })
    );
  });

  it('creates a fresh quota tracker per call — meters the free-tier quota PER IMAGE', async () => {
    // Each image's describeImageWithFallback gets its OWN tracker, so the free-vision daily
    // cap meters per image (a 2-image message spends up to 2 units, not 1) — the deliberate
    // per-image accounting documented on VisionFallbackQuota. A single per-request tracker
    // would undercount a multi-image message as one.
    const personality = makePersonality({ visionFallbackModels: [] });
    mockDescribeImage.mockResolvedValue('ok');
    const opts = makeAuthOptions({ personality });

    // Two images through the loop, as a multi-attachment message would drive it.
    await describeImageWithFallback(attachment, personality, opts, { model: 'primary/model' });
    await describeImageWithFallback(attachment, personality, opts, { model: 'primary/model' });

    expect(mockCreateVisionQuotaTracker).toHaveBeenCalledTimes(2);
  });

  it('spends the own-plan vision claim once when a tier resolves to ZAI_FREE_TIER_MODEL', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockResolvedValueOnce(resolvedFor(ZAI_FREE_TIER_MODEL));
    mockDescribeImage.mockResolvedValueOnce('flash description');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'primary/model',
    });

    expect(mockTryClaimOwnZaiVision).toHaveBeenCalledTimes(1);
  });

  it('does not spend the own-plan vision claim when no tier is flash', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockResolvedValueOnce('primary description');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'primary/model',
    });

    expect(mockTryClaimOwnZaiVision).not.toHaveBeenCalled();
  });

  it('does not raise the own-plan vision claim count for a dedup-skipped flash tier', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockResolveVisionAuth.mockImplementation(async () => resolvedFor(ZAI_FREE_TIER_MODEL));
    mockDescribeImage.mockRejectedValueOnce(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited')
    );

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'primary/model',
    });

    expect(mockResolveVisionAuth).toHaveBeenCalledTimes(3);
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    expect(mockTryClaimOwnZaiVision).toHaveBeenCalledTimes(1);
  });

  it('derives the primary model via selectVisionModel when describeOptions.model is omitted', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockSelectVisionModel.mockResolvedValueOnce('selected/model');
    mockDescribeImage.mockResolvedValueOnce('ok');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality })
      // no describeOptions → falls through to selectVisionModel
    );

    expect(result.description).toBe('ok');
    expect(mockSelectVisionModel).toHaveBeenCalledWith(personality, false);
    // The resolved model echoes the selected primary — and the first tier is
    // flagged primary (the only tier allowed the same-provider fast path).
    expect(mockResolveVisionAuth).toHaveBeenCalledWith(
      'selected/model',
      expect.anything(),
      expect.anything(),
      true
    );
  });

  it('flags ONLY the first tier as primary (fallback tiers skip the fast path)', async () => {
    const personality = makePersonality({ visionFallbackModels: ['fallback/model'] });
    // Tier 1 advances (retryable failure), tier 2 resolves.
    mockResolveVisionAuth
      .mockResolvedValueOnce(resolvedFor('primary/model'))
      .mockResolvedValueOnce(resolvedFor('fallback/model'));
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rl'))
      .mockResolvedValueOnce('ok');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('ok');
    // Seam assertion: isPrimaryTier must be true for tier 1 and false afterwards —
    // a fallback tier taking the fast path would retry the identical dead key.
    expect(mockResolveVisionAuth).toHaveBeenNthCalledWith(
      1,
      'primary/model',
      expect.anything(),
      expect.anything(),
      true
    );
    expect(mockResolveVisionAuth).toHaveBeenNthCalledWith(
      2,
      'fallback/model',
      expect.anything(),
      expect.anything(),
      false
    );
  });
});

describe('z.ai piggyback vision tier (composeWalkTiers)', () => {
  const eligible = (personality: LoadedPersonality): ResolveVisionConfigOptions =>
    makeAuthOptions({ personality, isGuestMode: true, userId: 'guest-1', requestId: 'req-1' });

  it('hoists a mid-chain stamped flash — the case the old membership test suppressed', () => {
    // Runtime shape: primary is the free-floor model itself, and the DB has stamped
    // flash as a TAIL fallback (below a non-flash paid fallback). The old "prepend on
    // absence" logic saw flash already present anywhere in the chain and suppressed
    // the piggyback entirely, so flash sat unreachable below the free-floor primary.
    const personality = makePersonality({
      visionFallbackModels: ['qwen/qwen3.7-plus', `z-ai/${ZAI_FREE_TIER_MODEL}`],
    });

    const walk = composeWalkTiers(FREE_ROUTER_MODEL, personality, eligible(personality));

    expect(walk.tiers[0]).toBe(ZAI_FREE_TIER_MODEL);
    expect(walk.tiers.filter(isZaiFreeTierModel)).toHaveLength(1);
    expect(walk.tiers.slice(1)).toEqual([FREE_ROUTER_MODEL, 'qwen/qwen3.7-plus']);
    expect(walk.primaryTierIndex).toBe(1);
  });

  it('prepend never evicts the floor — tail is byte-identical to the no-piggyback chain', () => {
    // Only ONE stamped fallback, so the (primary, fallback, floor) triple fits
    // under the cap BEFORE the piggyback prepend — the floor survives in both.
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });

    const walk = composeWalkTiers('primary/model', personality, eligible(personality));
    const withoutPiggyback = composeVisionTiers('primary/model', personality, true);

    expect(walk.tiers[0]).toBe(ZAI_FREE_TIER_MODEL);
    expect(walk.tiers.slice(1)).toEqual(withoutPiggyback);
    expect(walk.primaryTierIndex).toBe(1);
    // Regression floor: the un-prepended chain is today's exact output.
    expect(withoutPiggyback).toEqual(['primary/model', 'tier-a', FREE_ROUTER_MODEL]);
  });

  it('bare-flash primary keeps index 0 — hoisting an already-first tier is order-neutral', () => {
    const personality = makePersonality({ visionFallbackModels: ['paid/global-default'] });

    const walk = composeWalkTiers(ZAI_FREE_TIER_MODEL, personality, eligible(personality));

    expect(walk.tiers).toEqual(composeVisionTiers(ZAI_FREE_TIER_MODEL, personality, true));
    expect(walk.primaryTierIndex).toBe(0);
  });

  it('prefixed-flash primary is normalized to the bare id — primary index stays 0', () => {
    const personality = makePersonality({ visionFallbackModels: ['paid/global-default'] });
    const prefixedFlash = `z-ai/${ZAI_FREE_TIER_MODEL}`;

    const walk = composeWalkTiers(prefixedFlash, personality, eligible(personality));
    const base = composeVisionTiers(prefixedFlash, personality, true);

    // Normalizing the prefixed form to the bare id matches how the resolver runs an
    // admitted guest (the bare piggyback model on the system coding plan) and keeps
    // admission to a single consult.
    expect(walk.tiers[0]).toBe(ZAI_FREE_TIER_MODEL);
    expect(walk.tiers.filter(isZaiFreeTierModel)).toHaveLength(1);
    expect(walk.tiers.slice(1)).toEqual(base.filter(model => !isZaiFreeTierModel(model)));
    expect(walk.primaryTierIndex).toBe(0);
  });

  it('prefixed flash as a stamped fallback is hoisted — the walk consults admission once', () => {
    const personality = makePersonality({
      visionFallbackModels: [`z-ai/${ZAI_FREE_TIER_MODEL}`],
    });

    const walk = composeWalkTiers('primary/model', personality, eligible(personality));
    const base = composeVisionTiers('primary/model', personality, true);

    expect(walk.tiers[0]).toBe(ZAI_FREE_TIER_MODEL);
    expect(walk.tiers.filter(isZaiFreeTierModel)).toHaveLength(1);
    expect(walk.primaryTierIndex).toBe(1);
    expect(walk.tiers.slice(1)).toEqual(base.filter(model => !isZaiFreeTierModel(model)));
  });

  it('an ineligible walk is untouched — no prepend, primary index 0', () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    const notGuest = makeAuthOptions({ personality, userId: 'user-1', requestId: 'req-1' });

    const walk = composeWalkTiers('primary/model', personality, notGuest);

    expect(walk.tiers).toEqual(composeVisionTiers('primary/model', personality, false));
    expect(walk.primaryTierIndex).toBe(0);
  });

  it('an ineligible walk is untouched even when the base chain already contains flash', () => {
    const personality = makePersonality({
      visionFallbackModels: [`z-ai/${ZAI_FREE_TIER_MODEL}`],
    });
    const notGuest = makeAuthOptions({ personality, userId: 'user-1', requestId: 'req-1' });

    const walk = composeWalkTiers('primary/model', personality, notGuest);

    expect(walk.tiers).toEqual(composeVisionTiers('primary/model', personality, false));
    expect(walk.tiers[0]).not.toBe(ZAI_FREE_TIER_MODEL);
    expect(walk.primaryTierIndex).toBe(0);
  });
});

describe('z.ai piggyback vision tier (walkFallbackChain)', () => {
  function makeGuestAuthOptions(
    overrides: Partial<ResolveVisionConfigOptions> = {}
  ): ResolveVisionConfigOptions {
    return makeAuthOptions({
      isGuestMode: true,
      userId: 'guest-1',
      requestId: 'req-1',
      ...overrides,
    });
  }

  function piggybackResolved(): VisionConfigResult {
    return {
      kind: 'resolved',
      config: {
        providerRoutingOptOut: false,
        apiKey: 'zai-key',
        provider: AIProvider.ZaiCoding,
        model: ZAI_FREE_TIER_MODEL,
        source: 'system',
        isGuestMode: true,
      },
    };
  }

  it('admitted, flash fails RETRYABLE → the real primary tier is attempted next', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL ? piggybackResolved() : resolvedFor(tierModel)
    );
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'))
      .mockResolvedValueOnce('primary description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('primary description');
    expect(mockDescribeImage).toHaveBeenNthCalledWith(
      1,
      attachment,
      personality,
      true,
      'zai-key',
      expect.objectContaining({ model: ZAI_FREE_TIER_MODEL, provider: AIProvider.ZaiCoding })
    );
    expect(mockDescribeImage).toHaveBeenNthCalledWith(
      2,
      attachment,
      personality,
      false,
      'k',
      expect.objectContaining({ model: 'primary/model', provider: AIProvider.OpenRouter })
    );
  });

  it('admitted flash succeeds → its description is returned and the floor is never invoked', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL ? piggybackResolved() : resolvedFor(tierModel)
    );
    mockDescribeImage.mockResolvedValueOnce('flash description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('flash description');
    expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    // Seam assertion: without it this test passes vacuously when the tier is never
    // prepended — the single call would just be the primary returning the same string.
    expect(mockDescribeImage).toHaveBeenNthCalledWith(
      1,
      attachment,
      personality,
      true,
      'zai-key',
      expect.objectContaining({ model: ZAI_FREE_TIER_MODEL, provider: AIProvider.ZaiCoding })
    );
  });

  it('denied → the walk continues past the piggyback tier, offered exactly once', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL
        ? { kind: 'failFast', provider: AIProvider.ZaiCoding }
        : resolvedFor(tierModel)
    );
    mockDescribeImage.mockResolvedValueOnce('floor description');

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(result.description).toBe('floor description');
    expect(mockDescribeImage).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ model: ZAI_FREE_TIER_MODEL })
    );
    expect(
      mockResolveVisionAuth.mock.calls.filter(call => call[0] === ZAI_FREE_TIER_MODEL)
    ).toHaveLength(1);
  });

  it('non-guest walk: no piggyback tier is ever offered', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockDescribeImage.mockResolvedValueOnce('primary description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality, isGuestMode: false, userId: 'user-1', requestId: 'req-1' }),
      { model: 'primary/model' }
    );

    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).not.toContain(
      ZAI_FREE_TIER_MODEL
    );
  });

  it('guest WITHOUT requestId: no piggyback tier (strict no-regression gate)', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockDescribeImage.mockResolvedValueOnce('primary description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality, isGuestMode: true, userId: 'guest-1', requestId: undefined }),
      { model: 'primary/model' }
    );

    expect(mockResolveVisionAuth.mock.calls.map(call => call[0])).not.toContain(
      ZAI_FREE_TIER_MODEL
    );
  });

  it('bare-flash primary: the paid stamped fallback stays a NON-primary guest tier', async () => {
    // No prepend happens when the primary already IS the piggyback id, so the
    // primary index must stay 0. Deriving it from `tiers[0] === ZAI_FREE_TIER_MODEL`
    // instead would mark the stamped fallback primary, exempting it from the guest
    // free-forcing and putting a PAID model on the system key.
    const personality = makePersonality({ visionFallbackModels: ['paid/global-default'] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL
        ? { kind: 'failFast', provider: AIProvider.ZaiCoding }
        : resolvedFor(tierModel)
    );
    mockDescribeImage.mockResolvedValueOnce('fallback description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: ZAI_FREE_TIER_MODEL }
    );

    const flashCall = mockResolveVisionAuth.mock.calls.find(
      call => call[0] === ZAI_FREE_TIER_MODEL
    );
    const paidCall = mockResolveVisionAuth.mock.calls.find(
      call => call[0] === 'paid/global-default'
    );
    expect(flashCall?.[3]).toBe(true);
    expect(paidCall?.[3]).toBe(false);
  });

  it('isPrimaryTier offset: the piggyback tier gets false, the real primary gets true', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL ? piggybackResolved() : resolvedFor(tierModel)
    );
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'))
      .mockResolvedValueOnce('floor description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(mockResolveVisionAuth).toHaveBeenNthCalledWith(
      1,
      ZAI_FREE_TIER_MODEL,
      expect.anything(),
      expect.anything(),
      false
    );
    expect(mockResolveVisionAuth).toHaveBeenNthCalledWith(
      2,
      'primary/model',
      expect.anything(),
      expect.anything(),
      true
    );
  });

  it('arms the z.ai reactor on a retryable piggyback failure', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL ? piggybackResolved() : resolvedFor(tierModel)
    );
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'))
      .mockResolvedValueOnce('floor description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(mockZaiReactor).toHaveBeenCalledTimes(1);
  });

  it('does NOT arm the z.ai reactor when the piggyback tier succeeds', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockImplementation(async tierModel =>
      tierModel === ZAI_FREE_TIER_MODEL ? piggybackResolved() : resolvedFor(tierModel)
    );
    mockDescribeImage.mockResolvedValueOnce('flash description');

    await describeImageWithFallback(
      attachment,
      personality,
      makeGuestAuthOptions({ personality }),
      { model: 'primary/model' }
    );

    expect(mockZaiReactor).not.toHaveBeenCalled();
  });

  it('does NOT arm the z.ai reactor on a normal (non-piggyback) tier failure', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'))
      .mockResolvedValueOnce('second tier description');

    await describeImageWithFallback(attachment, personality, makeAuthOptions({ personality }), {
      model: 'primary/model',
    });

    expect(mockZaiReactor).not.toHaveBeenCalled();
  });

  it('sets failureKind transient when chain exhausts on RATE_LIMIT and permanent on MEDIA_NOT_FOUND', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage.mockRejectedValue(
      new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited')
    );

    const transientResult = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );
    expect(transientResult.attribution).toBeNull();
    expect(transientResult.failureKind).toBe('transient');

    mockDescribeImage.mockRejectedValueOnce(
      new VisionModelError(ApiErrorCategory.MEDIA_NOT_FOUND, '404 gone')
    );
    const permanentResult = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );
    expect(permanentResult.attribution).toBeNull();
    expect(permanentResult.failureKind).toBe('permanent');
  });

  it('sets failureKind permanent when every tier fails fast with no usable key', async () => {
    const personality = makePersonality({ visionFallbackModels: [] });
    mockResolveVisionAuth.mockResolvedValue({ kind: 'failFast', provider: AIProvider.OpenRouter });

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );
    expect(result.attribution).toBeNull();
    expect(result.failureKind).toBe('permanent');
  });

  it('sets failureKind permanent when an earlier tier hits TIMEOUT even if the final tier hits RATE_LIMIT', async () => {
    const personality = makePersonality({ visionFallbackModels: ['tier-a'] });
    mockDescribeImage
      .mockRejectedValueOnce(new VisionModelError(ApiErrorCategory.TIMEOUT, 'timed out'))
      .mockRejectedValue(new VisionModelError(ApiErrorCategory.RATE_LIMIT, 'rate limited'));

    const result = await describeImageWithFallback(
      attachment,
      personality,
      makeAuthOptions({ personality }),
      { model: 'primary/model' }
    );
    expect(result.attribution).toBeNull();
    expect(result.failureKind).toBe('permanent');
  });
});
