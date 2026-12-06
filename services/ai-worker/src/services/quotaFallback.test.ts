import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import { AI_DEFAULTS, AIProvider, stripZaiPrefix } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { ApiError } from '../utils/apiErrorParser.js';
import { RetryError } from '../utils/retry.js';
import {
  applyConfigToPersonality,
  checkModelViability,
  classifyBillingQuotaFailure,
  classifyQuotaFailure,
  isCausePrecedenceFailure,
  isRouteAttempted,
  selectFloorTarget,
  selectQuotaFallbackTarget,
  warnRoutingExhaustedForError,
  warnRoutingExhaustedIfNeeded,
  type AttemptedRoute,
  type QuotaFallbackCaches,
} from './quotaFallback.js';

/**
 * Doom-cache mock, BUCKET-AWARE by design: Redis marks live under a
 * (cacheKeyId[, model]) scope, and a mock that answers the same regardless of
 * bucket cannot see a wrong-identity read — the exact class this module's
 * viability checks exist to get right. `exhausted: true` / a bare model
 * string mark every bucket; pass `{ cacheKeyId }` scoping to pin identity.
 */
function buildCaches(overrides?: {
  exhausted?: boolean | string[];
  rateLimitedModels?: (string | { cacheKeyId: string; model: string })[];
  catalogPresence?: (model: string) => Promise<boolean | null>;
}): QuotaFallbackCaches {
  const exhausted = overrides?.exhausted ?? false;
  const rateLimitedModels = overrides?.rateLimitedModels ?? [];
  return {
    creditExhaustion: {
      isCreditExhausted: vi
        .fn()
        .mockImplementation(({ cacheKeyId }: { cacheKeyId: string }) =>
          Promise.resolve(
            exhausted === true || (Array.isArray(exhausted) && exhausted.includes(cacheKeyId))
              ? { exhausted: true, exhaustedAtMs: 0, ttlSeconds: 60 }
              : { exhausted: false }
          )
        ),
    } as unknown as QuotaFallbackCaches['creditExhaustion'],
    keyInvalid: {
      isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
    } as unknown as QuotaFallbackCaches['keyInvalid'],
    rateLimit: {
      isRateLimited: vi
        .fn()
        .mockImplementation(({ cacheKeyId, model }: { cacheKeyId: string; model: string }) =>
          Promise.resolve(
            rateLimitedModels.some(entry =>
              typeof entry === 'string'
                ? entry === model
                : entry.model === model && entry.cacheKeyId === cacheKeyId
            )
              ? { rateLimited: true }
              : { rateLimited: false }
          )
        ),
    } as unknown as QuotaFallbackCaches['rateLimit'],
    ...(overrides?.catalogPresence !== undefined && { catalogPresence: overrides.catalogPresence }),
  } satisfies QuotaFallbackCaches;
}

function buildResolver(options: {
  free?: { model: string } | null;
  global?: { model: string } | null;
}): { getFreeDefaultConfig: () => unknown; getGlobalDefaultConfig: () => unknown } {
  return {
    getFreeDefaultConfig: vi.fn().mockResolvedValue(options.free ?? null),
    getGlobalDefaultConfig: vi.fn().mockResolvedValue(options.global ?? null),
  };
}

describe('warnRoutingExhaustedIfNeeded', () => {
  beforeEach(() => {
    mockLoggerWarn.mockClear();
  });

  it('warns with category and model only for ROUTING_EXHAUSTED', () => {
    warnRoutingExhaustedIfNeeded(ApiErrorCategory.ROUTING_EXHAUSTED, 'vendor/model-a');
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { category: ApiErrorCategory.ROUTING_EXHAUSTED, model: 'vendor/model-a' },
      'OpenRouter routing exhausted: no eligible host for model'
    );
  });

  it.each([ApiErrorCategory.RATE_LIMIT, ApiErrorCategory.QUOTA_EXCEEDED])(
    'does not warn for %s',
    category => {
      warnRoutingExhaustedIfNeeded(category, 'vendor/model-a');
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    }
  );
});

describe('checkModelViability', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.restoreAllMocks());

  it('reports credit exhaustion as the blocking category', async () => {
    const result = await checkModelViability({
      model: 'some/model',
      cacheKeyId: 'user:123',
      caches: buildCaches({ exhausted: true }),
    });
    expect(result).toEqual({ viable: false, category: ApiErrorCategory.CREDIT_EXHAUSTION });
  });

  it('reports a rate-limited model as quota-blocked', async () => {
    const result = await checkModelViability({
      model: 'some/model',
      cacheKeyId: 'user:123',
      caches: buildCaches({ rateLimitedModels: ['some/model'] }),
    });
    expect(result).toEqual({ viable: false, category: ApiErrorCategory.QUOTA_EXCEEDED });
  });

  it('is viable when neither cache blocks', async () => {
    const result = await checkModelViability({
      model: 'some/model',
      cacheKeyId: 'user:123',
      caches: buildCaches(),
    });
    expect(result).toEqual({ viable: true });
  });
});

describe('selectQuotaFallbackTarget — the tier matrix', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.restoreAllMocks());

  const base = {
    failingModel: 'expensive/primary',
    cacheKeyId: 'user:123',
    keyProvenance: 'user' as const,
  };

  // TASK-1570 ruling: selectQuotaFallbackTarget and selectFloorTarget now accept tier: EffectiveTier ('paid' | 'free') instead of isGuestMode: boolean
  it('CREDIT_EXHAUSTION + guest → terminal (the system key itself is broke)', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'free',
      keyProvenance: 'system',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
    });
    expect(target).toBeNull();
  });

  it('CREDIT_EXHAUSTION + demoted BYOK (keyProvenance: user, tier: free) → free default with forced system key (Site 1)', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'free',
      keyProvenance: 'user',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('freebie/model:free');
    expect(target?.forceSystemKey).toBe(true);
  });

  it('CREDIT_EXHAUSTION + BYOK → free default with forced system key', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('freebie/model:free');
    expect(target?.forceSystemKey).toBe(true);
  });

  it("CREDIT_EXHAUSTION + BYOK: the caller's own exhaustion mark never vetoes the forced swap", async () => {
    // The user's account IS marked exhausted (that's what triggered the swap)
    // — but the forced-system-key retry bills a different account, so the
    // viability check must run under the TARGET's bucket, not the caller's.
    const caches = buildCaches({ exhausted: ['user:123'] });
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches,
    });
    expect(target?.forceSystemKey).toBe(true);
    // Seam pin: the exhaustion check DID run, under the system bucket.
    expect(caches.creditExhaustion.isCreditExhausted).toHaveBeenCalledWith({
      cacheKeyId: 'system',
    });
  });

  it('CREDIT_EXHAUSTION + BYOK: a SYSTEM-bucket exhaustion mark vetoes the forced swap (target is doomed too)', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({ exhausted: ['system'] }),
    });
    expect(target).toBeNull();
  });

  it("the forced swap's rate-limit pre-check reads the TARGET's bucket, where the forced retry's 429s are written", async () => {
    // A `system`-bucket mark on the free default means the forced retry is
    // known-doomed — the fail-fast this pre-check exists for.
    const vetoed = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'system', model: 'freebie/model:free' }],
      }),
    });
    expect(vetoed).toBeNull();

    // The caller's own bucket carrying the same mark is irrelevant to a
    // system-key target (the old wrong read) — the swap proceeds.
    const proceeds = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'user:123', model: 'freebie/model:free' }],
      }),
    });
    expect(proceeds?.forceSystemKey).toBe(true);
  });

  it("a guest target's viability is judged under the system bucket even when the caller passes a user bucket", async () => {
    // The BYOK degraded-downgrade funnels (runner + retarget route) call with
    // tier: 'free' and keyProvenance: 'system' while still holding the user's
    // cacheKeyId — the free target runs on the system key regardless, so
    // identity derives internally from keyProvenance.
    const vetoed = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      keyProvenance: 'system',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'system', model: 'freebie/model:free' }],
      }),
    });
    expect(vetoed).toBeNull();

    const proceeds = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      keyProvenance: 'system',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'user:123', model: 'freebie/model:free' }],
      }),
    });
    expect(proceeds?.config.model).toBe('freebie/model:free');
  });

  it("a demoted BYOK user's non-forced retarget (keyProvenance: user, tier: free) checks viability under their OWN user bucket (Site 2)", async () => {
    const vetoedByOwnBucket = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      keyProvenance: 'user',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'user:123', model: 'freebie/model:free' }],
      }),
    });
    expect(vetoedByOwnBucket).toBeNull();

    const ignoresSystemBucket = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      keyProvenance: 'user',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches({
        rateLimitedModels: [{ cacheKeyId: 'system', model: 'freebie/model:free' }],
      }),
    });
    expect(ignoresSystemBucket?.config.model).toBe('freebie/model:free');
    expect(ignoresSystemBucket?.forceSystemKey).toBe(false);
  });

  it('QUOTA_EXCEEDED + BYOK → global (paid) default on the own key', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('paid/default');
    expect(target?.forceSystemKey).toBe(false);
  });

  it('forced system-key swap onto the SAME model as the failing one is still selected', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      failingModel: 'freebie/model:free',
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
    });
    expect(target).not.toBeNull();
    expect(target?.config.model).toBe('freebie/model:free');
    expect(target?.forceSystemKey).toBe(true);
  });

  it('non-forced retarget onto the SAME model as the failing one is vetoed', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      failingModel: 'paid/default',
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches(),
    });
    expect(target).toBeNull();
  });

  it('QUOTA_EXCEEDED + guest → free default', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('freebie/model:free');
    expect(target?.forceSystemKey).toBe(false);
  });

  it('a NON-free free-default (the z.ai piggyback preset) degrades guest targets to the free router', async () => {
    // The admin free default may be the z.ai piggyback preset — paid on
    // OpenRouter, since the coding plan is a separate billing surface. A
    // guest retarget must never bill it to the system key; the dynamic router
    // substitutes (the z.ai upgrade happens only at AuthStep admission).
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'free',
      configResolver: buildResolver({ free: { model: 'z-ai/glm-5.3-flash' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('openrouter/free');
    expect(target?.config.provider).toBe('openrouter');
  });

  describe('guest-safe floor reads the LIVE fallbackTextModelFree setting', () => {
    // Divergent-from-fallback values prove the live read (the registry
    // fallback coincidentally equals the retired constant, so equality with
    // it proves nothing — reviewer-flagged seam gap).
    afterEach(() => resetSystemSettingsRegistration());

    function registerFloor(floor: string): void {
      registerSystemSettings({
        get: (key: string) => (key === 'fallbackTextModelFree' ? floor : undefined),
      } as unknown as SystemSettingsService);
    }

    it('a FREE divergent floor flows through as the substitution target', async () => {
      registerFloor('divergent/floor:free');
      const target = await selectQuotaFallbackTarget({
        ...base,
        category: ApiErrorCategory.QUOTA_EXCEEDED,
        tier: 'free',
        configResolver: buildResolver({ free: { model: 'z-ai/glm-5.3-flash' } }) as never,
        caches: buildCaches(),
      });
      expect(target?.config.model).toBe('divergent/floor:free');
    });

    it('a NON-free floor (out-of-band bag edit) still degrades to the static router — never bills the owner', async () => {
      registerFloor('paid/sneaky-model');
      const target = await selectQuotaFallbackTarget({
        ...base,
        category: ApiErrorCategory.QUOTA_EXCEEDED,
        tier: 'free',
        configResolver: buildResolver({ free: { model: 'z-ai/glm-5.3-flash' } }) as never,
        caches: buildCaches(),
      });
      expect(target?.config.model).toBe('openrouter/free');
    });
  });

  it('the forced-system-key BYOK downgrade gets the same guest-safe substitution', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      configResolver: buildResolver({ free: { model: 'z-ai/glm-5.3-flash' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('openrouter/free');
    expect(target?.forceSystemKey).toBe(true);
  });

  it('terminal when no default pointer is set', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({}) as never,
      caches: buildCaches(),
    });
    expect(target).toBeNull();
  });

  it('terminal when the target IS the failing model (retarget would be a no-op)', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'expensive/primary' } }) as never,
      caches: buildCaches(),
    });
    expect(target).toBeNull();
  });

  it('terminal when the target is itself rate-limited', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ rateLimitedModels: ['paid/default'] }),
    });
    expect(target).toBeNull();
  });

  it('terminal on the non-forced path when the account is credit-exhausted', async () => {
    // QUOTA_EXCEEDED retargets on the same key — if the account meanwhile
    // got marked exhausted, the target is doomed too.
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ exhausted: true }),
    });
    expect(target).toBeNull();
  });
});

describe('selectQuotaFallbackTarget — catalog-absent veto', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.restoreAllMocks());

  const base = {
    failingModel: 'expensive/primary',
    cacheKeyId: 'user:123',
    keyProvenance: 'user' as const,
  };

  it('vetoes a tiered target the catalog confirms is absent — falls through (null)', async () => {
    const catalogPresence = vi.fn().mockResolvedValue(false);
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ catalogPresence }),
    });
    expect(target).toBeNull();
    // Seam pin: the SELECTED TARGET's model is what gets probed, not the failing model.
    expect(catalogPresence).toHaveBeenCalledWith('paid/default');
  });

  it('does NOT veto when the catalog is unavailable (null) — fail-open', async () => {
    const catalogPresence = vi.fn().mockResolvedValue(null);
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ catalogPresence }),
    });
    expect(target?.config.model).toBe('paid/default');
  });

  it('does NOT veto when the catalog confirms the target is listed', async () => {
    const catalogPresence = vi.fn().mockResolvedValue(true);
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ catalogPresence }),
    });
    expect(target?.config.model).toBe('paid/default');
  });

  it('does NOT veto when catalogPresence is omitted entirely', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('paid/default');
  });

  it('does NOT veto a non-OpenRouter-provider target even when the catalog reports it absent', async () => {
    const catalogPresence = vi.fn().mockResolvedValue(false);
    const resolver = {
      getFreeDefaultConfig: vi.fn().mockResolvedValue(null),
      getGlobalDefaultConfig: vi
        .fn()
        .mockResolvedValue({ model: 'glm-5.2', provider: AIProvider.ZaiCoding }),
    };
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: resolver as never,
      caches: buildCaches({ catalogPresence }),
    });
    expect(target?.config.model).toBe('glm-5.2');
  });

  it('does NOT veto when the catalog probe rejects — fail-open', async () => {
    const catalogPresence = vi.fn().mockRejectedValue(new Error('redis down'));
    const target = await selectQuotaFallbackTarget({
      ...base,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      tier: 'paid',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches({ catalogPresence }),
    });
    expect(target?.config.model).toBe('paid/default');
  });
});

describe('applyConfigToPersonality', () => {
  it('swaps the model and the FULL parameter set — unset target params are cleared, not inherited', () => {
    const personality = {
      id: 'p1',
      name: 'Testy',
      model: 'expensive/primary',
      temperature: 0.9,
      topP: 0.5,
      maxTokens: 4000,
      minP: 0.2,
    } as unknown as LoadedPersonality;

    const result = applyConfigToPersonality(personality, {
      model: 'freebie/model:free',
      temperature: 0.7,
      // topP/maxTokens/minP deliberately unset on the target config
    });

    expect(result.model).toBe('freebie/model:free');
    expect(result.temperature).toBe(0.7);
    // The primary preset's params were tuned for a different model — they
    // must NOT leak onto the fallback (provider defaults apply instead).
    expect(result.topP).toBeUndefined();
    expect(result.maxTokens).toBeUndefined();
    expect(result.minP).toBeUndefined();
    // Non-config personality fields survive untouched.
    expect(result.name).toBe('Testy');
    expect(result.id).toBe('p1');
  });

  it('resets a stale non-OpenRouter provider so the target model routes to ITS catalog', () => {
    // The motivating incident's shape: a z.ai-promoted personality carries
    // provider='zai-coding'; sending the OpenRouter admin default's model to
    // z.ai's endpoint would fail — the rescue must rewrite the provider too.
    const promoted = {
      id: 'p1',
      name: 'Testy',
      model: 'glm-5.2',
      provider: 'zai-coding',
    } as unknown as LoadedPersonality;

    const result = applyConfigToPersonality(promoted, { model: 'anthropic/claude-sonnet-4' });

    expect(result.model).toBe('anthropic/claude-sonnet-4');
    expect(result.provider).toBe('openrouter');
  });

  it('honors an explicit provider carried on the target config', () => {
    const personality = {
      id: 'p1',
      name: 'Testy',
      model: 'old/model',
      provider: 'zai-coding',
    } as unknown as LoadedPersonality;

    const result = applyConfigToPersonality(personality, {
      model: 'new/model',
      provider: 'openrouter',
    });

    expect(result.provider).toBe('openrouter');
  });

  it('keeps the preset context window when the floor config does not set one', () => {
    // The floor/retarget configs are synthesized with only {model, provider}.
    // Clearing contextWindowTokens here left it undefined, which the later clamp
    // turned into NaN and zeroed the memory budget. Sampling params on the same
    // preset are still cleared in this call (clearAbsent), so the window is the
    // only key that survives.
    const personality = {
      id: 'p1',
      name: 'Testy',
      model: 'expensive/primary',
      contextWindowTokens: 131072,
      temperature: 0.9,
      topP: 0.5,
    } as unknown as LoadedPersonality;

    const result = applyConfigToPersonality(personality, { model: 'floor/model:free' });

    expect(result.model).toBe('floor/model:free');
    expect(result.contextWindowTokens).toBe(131072);
    expect(result.temperature).toBeUndefined();
    expect(result.topP).toBeUndefined();
  });

  it.each([
    ['0', 0],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-5', -5],
  ])(
    'keeps the preset context window when the target config sets an unusable window (%s)',
    (_label, value) => {
      const personality = {
        id: 'p1',
        name: 'Testy',
        model: 'expensive/primary',
        contextWindowTokens: 131072,
      } as unknown as LoadedPersonality;

      const result = applyConfigToPersonality(personality, {
        model: 'floor/model:free',
        contextWindowTokens: value,
      });

      expect(result.contextWindowTokens).toBe(131072);
    }
  );

  it('overrides the preset context window when the target config sets one', () => {
    const personality = {
      id: 'p1',
      name: 'Testy',
      model: 'expensive/primary',
      contextWindowTokens: 131072,
    } as unknown as LoadedPersonality;

    const result = applyConfigToPersonality(personality, {
      model: 'floor/model:free',
      contextWindowTokens: 8192,
    });

    expect(result.contextWindowTokens).toBe(8192);
  });

  describe('retarget window cap when the target has no usable window', () => {
    const retarget = (contextWindowTokens: unknown) =>
      applyConfigToPersonality(
        {
          id: 'p1',
          name: 'Testy',
          model: 'expensive/primary',
          contextWindowTokens,
        } as unknown as LoadedPersonality,
        { model: 'floor/model:free' }
      );

    it('caps a preset window above the schema default at the default', () => {
      expect(retarget(200000).contextWindowTokens).toBe(AI_DEFAULTS.CONTEXT_WINDOW_TOKENS);
    });

    it('keeps a preset window at or below the schema default', () => {
      expect(retarget(65536).contextWindowTokens).toBe(65536);
    });

    it('falls back to the schema default when the preset window is unusable', () => {
      expect(retarget(Number.NaN).contextWindowTokens).toBe(AI_DEFAULTS.CONTEXT_WINDOW_TOKENS);
    });

    it('uses the target window when it is usable', () => {
      const result = applyConfigToPersonality(
        {
          id: 'p1',
          name: 'Testy',
          model: 'expensive/primary',
          contextWindowTokens: 131072,
        } as unknown as LoadedPersonality,
        { model: 'floor/model:free', contextWindowTokens: 32768 }
      );
      expect(result.contextWindowTokens).toBe(32768);
    });
  });
});

describe('classifyQuotaFailure', () => {
  it("honors an ApiError's own authoritative category (cache short-circuit synthetics)", () => {
    const error = new ApiError('synthetic short-circuit', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: false,
    });
    expect(classifyQuotaFailure(error)).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
  });

  it('unwraps RetryError before classifying', () => {
    const inner = new ApiError('quota', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: false,
    });
    const wrapped = new RetryError('LLM invocation failed', 3, inner);
    expect(classifyQuotaFailure(wrapped)).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
  });

  it('classifies plain errors by message and rejects non-quota categories', () => {
    expect(classifyQuotaFailure(new Error('You have hit your free tier daily limit'))).toBe(
      ApiErrorCategory.QUOTA_EXCEEDED
    );
    expect(classifyQuotaFailure(new Error('connection reset by peer'))).toBeNull();
  });

  it('retargets a real-shaped OpenRouter 400 whose upstream body is an Alibaba input-filter refusal', async () => {
    // Runs the REAL classifier (no mocked category): the SDK message is only
    // the generic envelope; the refusal code lives in error.error.metadata.raw.
    const providerError = Object.assign(new Error('400 Provider returned error'), {
      status: 400,
      error: {
        message: 'Provider returned error',
        code: 400,
        metadata: {
          raw: 'data: {"error":{"code":"data_inspection_failed","param":null,"message":"Input text data may contain inappropriate content.","type":"data_inspection_failed"},"id":"chatcmpl-504609cb-81e7-9934-b24e-a40716306b6d"}\n\n',
          provider_name: 'Alibaba',
          is_byok: false,
        },
      },
    });
    const category = classifyQuotaFailure(
      new RetryError('LLM invocation failed', 3, providerError)
    );
    expect(category).toBe(ApiErrorCategory.PROVIDER_CONTENT_REFUSED);

    // TASK-1570 ruling: selectQuotaFallbackTarget now takes tier: EffectiveTier
    const target = await selectQuotaFallbackTarget({
      failingModel: 'qwen/qwen3.8-omni-flash',
      cacheKeyId: 'user:123',
      category: category as NonNullable<typeof category>,
      tier: 'paid',
      keyProvenance: 'user',
      configResolver: buildResolver({ global: { model: 'paid/default' } }) as never,
      caches: buildCaches(),
    });
    expect(target?.config.model).toBe('paid/default');
  });

  it('treats a RATE_LIMIT (live 429) as retargetable — the failing turn gets rescued', () => {
    const rateLimit = new ApiError('429', {
      type: ApiErrorType.TRANSIENT,
      category: ApiErrorCategory.RATE_LIMIT,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: true,
    });
    expect(classifyQuotaFailure(rateLimit)).toBe(ApiErrorCategory.RATE_LIMIT);
  });
});

describe('D12 category membership', () => {
  const err = (category: ApiErrorCategory): ApiError =>
    new ApiError('synthetic', {
      type: ApiErrorType.TRANSIENT,
      category,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: true,
    });

  it.each([
    ApiErrorCategory.MODEL_NOT_FOUND,
    ApiErrorCategory.ROUTING_EXHAUSTED,
    ApiErrorCategory.SERVER_ERROR,
    ApiErrorCategory.TIMEOUT,
    ApiErrorCategory.NETWORK,
    ApiErrorCategory.EMPTY_RESPONSE,
    ApiErrorCategory.CENSORED,
    ApiErrorCategory.CONTENT_POLICY,
    ApiErrorCategory.PROVIDER_CONTENT_REFUSED,
  ])('%s is now retargetable (availability/censorship class)', category => {
    expect(classifyQuotaFailure(err(category))).toBe(category);
  });

  it.each([
    ApiErrorCategory.AUTHENTICATION,
    ApiErrorCategory.BAD_REQUEST,
    ApiErrorCategory.FREE_TIER_QUOTA,
  ])('%s NEVER retargets (actionable problems surface)', category => {
    expect(classifyQuotaFailure(err(category))).toBeNull();
  });

  it('the billing classifier stays narrow (auto-promotion announce policy)', () => {
    expect(classifyBillingQuotaFailure(err(ApiErrorCategory.RATE_LIMIT))).toBe(
      ApiErrorCategory.RATE_LIMIT
    );
    expect(classifyBillingQuotaFailure(err(ApiErrorCategory.MODEL_NOT_FOUND))).toBeNull();
    expect(classifyBillingQuotaFailure(err(ApiErrorCategory.SERVER_ERROR))).toBeNull();
  });

  it('cause-precedence stays narrow: a TIMEOUT symptom must not displace a 429 cause', () => {
    expect(isCausePrecedenceFailure(err(ApiErrorCategory.RATE_LIMIT))).toBe(true);
    expect(isCausePrecedenceFailure(err(ApiErrorCategory.MODEL_NOT_FOUND))).toBe(true);
    expect(isCausePrecedenceFailure(err(ApiErrorCategory.TIMEOUT))).toBe(false);
    expect(isCausePrecedenceFailure(err(ApiErrorCategory.SERVER_ERROR))).toBe(false);
    // ROUTING_EXHAUSTED is availability-class: a trailing routing miss must not
    // displace a preserved billing cause any more than a SERVER_ERROR would.
    expect(isCausePrecedenceFailure(err(ApiErrorCategory.ROUTING_EXHAUSTED))).toBe(false);
  });
});

describe('selectFloorTarget (the D12 second hop)', () => {
  function caches(vetoModel?: string): QuotaFallbackCaches {
    return {
      creditExhaustion: {
        isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
      } as unknown as QuotaFallbackCaches['creditExhaustion'],
      keyInvalid: {
        isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
      } as unknown as QuotaFallbackCaches['keyInvalid'],
      rateLimit: {
        isRateLimited: vi
          .fn()
          .mockImplementation(({ model }: { model: string }) =>
            Promise.resolve({ rateLimited: model === vetoModel })
          ),
      } as unknown as QuotaFallbackCaches['rateLimit'],
    } satisfies QuotaFallbackCaches;
  }

  afterEach(() => resetSystemSettingsRegistration());

  function registerFloors(paid: string, free: string): void {
    registerSystemSettings({
      get: (key: string) =>
        key === 'fallbackTextModel' ? paid : key === 'fallbackTextModelFree' ? free : undefined,
    } as unknown as SystemSettingsService);
  }

  // TASK-1570 ruling: selectFloorTarget and selectQuotaFallbackTarget now take tier: EffectiveTier
  it('paid users get the LIVE fallbackTextModel (divergent-from-fallback value)', async () => {
    registerFloors('divergent/paid-floor', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: ['a/b', 'c/d'],
      cacheKeyId: 'user:1',
      caches: caches(),
    });
    expect(target?.config.model).toBe('divergent/paid-floor');
    expect(target?.forceSystemKey).toBe(false);
  });

  it('guests get the FREE floor; a non-free bag value degrades to the static router (billing firewall)', async () => {
    registerFloors('divergent/paid-floor', 'paid/sneaky');
    const target = await selectFloorTarget({
      tier: 'free',
      excludeModels: [],
      cacheKeyId: 'system',
      caches: caches(),
    });
    expect(target?.config.model).toBe('openrouter/free');
  });

  it('returns null when the floor is already among the failed models (dedup)', async () => {
    registerFloors('divergent/paid-floor', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: ['divergent/paid-floor'],
      cacheKeyId: 'user:1',
      caches: caches(),
    });
    expect(target).toBeNull();
  });

  it('returns null on an empty-string floor (belt-and-braces over the write validator)', async () => {
    registerFloors('', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      cacheKeyId: 'user:1',
      caches: caches(),
    });
    expect(target).toBeNull();
  });

  it('returns null when the doom cache vetoes the floor', async () => {
    registerFloors('divergent/paid-floor', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      cacheKeyId: 'user:1',
      caches: caches('divergent/paid-floor'),
    });
    expect(target).toBeNull();
  });

  it('returns null when the floor model is catalog-absent', async () => {
    registerFloors('divergent/paid-floor', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      cacheKeyId: 'user:1',
      caches: { ...caches(), catalogPresence: vi.fn().mockResolvedValue(false) },
    });
    expect(target).toBeNull();
  });

  it('returns the floor target when the catalog is unavailable (null) — fail-open', async () => {
    registerFloors('divergent/paid-floor', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      cacheKeyId: 'user:1',
      caches: { ...caches(), catalogPresence: vi.fn().mockResolvedValue(null) },
    });
    expect(target?.config.model).toBe('divergent/paid-floor');
  });

  it('returns null when the floor is an OpenRouter route this job already attempted', async () => {
    registerFloors('z-ai/glm-5.3-flash', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      excludeRoutes: [
        { provider: 'openrouter', model: 'z-ai/glm-5.3-flash' },
      ] satisfies AttemptedRoute[],
      cacheKeyId: 'user:1',
      caches: caches(),
    });
    expect(target).toBeNull();
  });

  it('still returns the floor when only a different provider ran the same model', async () => {
    registerFloors('z-ai/glm-5.3-flash', 'divergent/free:free');
    const target = await selectFloorTarget({
      tier: 'paid',
      excludeModels: [],
      excludeRoutes: [
        { provider: 'zai-coding', model: 'glm-5.3-flash' },
      ] satisfies AttemptedRoute[],
      cacheKeyId: 'user:1',
      caches: caches(),
    });
    expect(target?.config.model).toBe('z-ai/glm-5.3-flash');
  });
});

describe('isRouteAttempted', () => {
  it('matches an exact provider + model entry', () => {
    expect(
      isRouteAttempted({ provider: 'openrouter', model: 'z-ai/glm-5.3-flash' }, [
        { provider: 'openrouter', model: 'z-ai/glm-5.3-flash' },
      ])
    ).toBe(true);
  });

  it('tolerates case and the z-ai/ prefix on the model', () => {
    expect(stripZaiPrefix('Z-AI/GLM-5.3-Flash')).toBe('glm-5.3-flash');
    expect(
      isRouteAttempted({ provider: 'openrouter', model: 'Z-AI/GLM-5.3-Flash' }, [
        { provider: 'openrouter', model: 'z-ai/glm-5.3-flash' },
      ])
    ).toBe(true);
  });

  it('treats the same canonical model on a different provider as a different route', () => {
    expect(
      isRouteAttempted({ provider: 'zai-coding', model: 'glm-5.3-flash' }, [
        { provider: 'openrouter', model: 'z-ai/glm-5.3-flash' },
      ])
    ).toBe(false);
  });

  it('is false when no routes were attempted', () => {
    expect(isRouteAttempted({ provider: 'openrouter', model: 'a/b' }, undefined)).toBe(false);
  });
});

describe('selectQuotaFallbackTarget — routes already attempted this job', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.restoreAllMocks());

  const base = {
    category: ApiErrorCategory.TIMEOUT as const,
    tier: 'paid' as const,
    keyProvenance: 'user' as const,
    failingModel: 'glm-5.3-flash',
    cacheKeyId: 'user:123',
  };
  const zaiRoute = { provider: 'zai-coding', model: 'glm-5.3-flash' };
  const openRouterTwin = { provider: 'openrouter', model: 'z-ai/glm-5.3-flash' };

  it('returns null when the global default is the OpenRouter twin the job already ran', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      configResolver: buildResolver({ global: { model: 'z-ai/glm-5.3-flash' } }) as never,
      caches: buildCaches(),
      excludeRoutes: [zaiRoute, openRouterTwin] satisfies AttemptedRoute[],
    });
    expect(target).toBeNull();
  });

  it('matches the attempted route case-insensitively and across the z-ai/ prefix', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      configResolver: buildResolver({ global: { model: 'Z-AI/GLM-5.3-Flash' } }) as never,
      caches: buildCaches(),
      excludeRoutes: [openRouterTwin] satisfies AttemptedRoute[],
    });
    expect(target).toBeNull();
  });

  it('does not over-reach: a z.ai-direct attempt alone leaves the OpenRouter twin selectable', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      configResolver: buildResolver({ global: { model: 'z-ai/glm-5.3-flash' } }) as never,
      caches: buildCaches(),
      excludeRoutes: [zaiRoute] satisfies AttemptedRoute[],
    });
    expect(target?.config.model).toBe('z-ai/glm-5.3-flash');
  });

  it('forced system-key swap to the SAME model is a reactive dead end: excludeRoutes keyed by (provider, model) blocks it', async () => {
    // attemptedRoutes carries no billing identity, so the route the user key
    // just failed on also covers the system-key twin; only the proactive
    // caller (no excludeRoutes) can do a same-model forced swap.
    const target = await selectQuotaFallbackTarget({
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      tier: 'paid',
      keyProvenance: 'user',
      failingModel: 'freebie/model:free',
      cacheKeyId: 'user:123',
      configResolver: buildResolver({ free: { model: 'freebie/model:free' } }) as never,
      caches: buildCaches(),
      excludeRoutes: [
        { provider: 'openrouter', model: 'freebie/model:free' },
      ] satisfies AttemptedRoute[],
    });
    expect(target).toBeNull();
  });

  it('honours an explicit provider on the target config (a zai-coding default is excluded by a zai-coding attempt)', async () => {
    const target = await selectQuotaFallbackTarget({
      ...base,
      failingModel: 'other/model',
      configResolver: {
        getFreeDefaultConfig: vi.fn().mockResolvedValue(null),
        getGlobalDefaultConfig: vi
          .fn()
          .mockResolvedValue({ model: 'glm-5.3-flash', provider: 'zai-coding' }),
      } as never,
      caches: buildCaches(),
      excludeRoutes: [zaiRoute] satisfies AttemptedRoute[],
    });
    expect(target).toBeNull();
  });
});

describe('warnRoutingExhaustedForError', () => {
  const ROUTING_TEXT = '404 No allowed providers are available for this model';
  const ROUTING_WARN = 'OpenRouter routing exhausted: no eligible host for model';

  beforeEach(() => {
    mockLoggerWarn.mockClear();
  });

  it('warns once for a RetryError whose lastError classifies ROUTING_EXHAUSTED', () => {
    warnRoutingExhaustedForError(
      new RetryError('retries exhausted', 3, new Error(ROUTING_TEXT)),
      'vendor/model-a'
    );
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { category: ApiErrorCategory.ROUTING_EXHAUSTED, model: 'vendor/model-a' },
      ROUTING_WARN
    );
  });

  it('warns once for an ApiError whose info.category is ROUTING_EXHAUSTED', () => {
    // Message text deliberately carries no routing wording: the category must
    // come from the instance's own info, not a re-parse.
    const error = new ApiError('synthetic', {
      type: ApiErrorType.TRANSIENT,
      category: ApiErrorCategory.ROUTING_EXHAUSTED,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: true,
    });
    warnRoutingExhaustedForError(error, 'vendor/model-a');
    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { category: ApiErrorCategory.ROUTING_EXHAUSTED, model: 'vendor/model-a' },
      ROUTING_WARN
    );
  });

  it('does not warn for a RetryError wrapping a non-routing error', () => {
    warnRoutingExhaustedForError(
      new RetryError('retries exhausted', 3, new Error('500 Internal Server Error')),
      'vendor/model-a'
    );
    expect(mockLoggerWarn).not.toHaveBeenCalled();
  });
});
