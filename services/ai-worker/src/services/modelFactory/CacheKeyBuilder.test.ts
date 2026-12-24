/**
 * Tests for CacheKeyBuilder
 *
 * Verifies that model cache keys correctly differentiate configs
 * so different reasoning/sampling settings produce different cached instances.
 *
 * Moved from ModelFactory.test.ts to colocate with the extracted module.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock @tzurot/common-types
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => ({
      AI_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'test-openrouter-key',
    }),
  };
});

vi.mock('@tzurot/common-types/constants/ai', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/ai')>(
    '@tzurot/common-types/constants/ai'
  );
  return {
    ...actual,
    AIProvider: {
      OpenRouter: 'openrouter',
      ElevenLabs: 'elevenlabs',
      ZaiCoding: 'zai-coding',
    },
  };
});

import { AIProvider } from '@tzurot/common-types/constants/ai';
import { getModelCacheKey } from './CacheKeyBuilder.js';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { ModelConfig } from '../ModelFactory.js';

describe('getModelCacheKey', () => {
  it('an absent modelName keys on the LIVE fallbackTextModel setting (divergent-from-fallback value)', () => {
    registerSystemSettings({
      get: (key: string) => (key === 'fallbackTextModel' ? 'divergent/text-model' : undefined),
    } as unknown as SystemSettingsService);
    try {
      const key = getModelCacheKey({ apiKey: 'k' } as never);
      expect(key).toContain('divergent/text-model');
    } finally {
      resetSystemSettingsRegistration();
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
  });

  it('should include all parameters in cache key', () => {
    const config1: ModelConfig = {
      modelName: 'model-1',
      temperature: 0.7,
      topP: 0.9,
    };
    const config2: ModelConfig = {
      modelName: 'model-1',
      temperature: 0.7,
      topP: 0.8,
    };

    const key1 = getModelCacheKey(config1);
    const key2 = getModelCacheKey(config2);

    expect(key1).not.toBe(key2);
  });

  it('configs differing only in modelName (pinned vs unpinned) get different keys — routing is a function of the id', () => {
    // The provider routing is resolved per model id inside the factory, so a
    // pinned id and an unpinned one MUST never share a cached instance: the
    // key already separates them through the resolved modelName.
    const pinned: ModelConfig = { modelName: 'z-ai/glm-5.3-flash' };
    const unpinned: ModelConfig = { modelName: 'anthropic/claude-haiku-4.5' };

    expect(getModelCacheKey(pinned)).not.toBe(getModelCacheKey(unpinned));
  });

  it('should generate same key for same configs', () => {
    const config: ModelConfig = {
      modelName: 'model-1',
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
    };

    const key1 = getModelCacheKey(config);
    const key2 = getModelCacheKey(config);

    expect(key1).toBe(key2);
  });

  it('should differentiate by repetitionPenalty', () => {
    const config1: ModelConfig = {
      modelName: 'model-1',
      repetitionPenalty: 1.0,
    };
    const config2: ModelConfig = {
      modelName: 'model-1',
      repetitionPenalty: 1.1,
    };

    const key1 = getModelCacheKey(config1);
    const key2 = getModelCacheKey(config2);

    expect(key1).not.toBe(key2);
  });

  it('should differentiate by maxTokens', () => {
    const config1: ModelConfig = {
      modelName: 'model-1',
      maxTokens: 2048,
    };
    const config2: ModelConfig = {
      modelName: 'model-1',
      maxTokens: 4096,
    };

    const key1 = getModelCacheKey(config1);
    const key2 = getModelCacheKey(config2);

    expect(key1).not.toBe(key2);
  });

  it('should differentiate by minP', () => {
    const config1: ModelConfig = { modelName: 'model-1', minP: 0.1 };
    const config2: ModelConfig = { modelName: 'model-1', minP: 0.2 };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('should differentiate by thinking level', () => {
    const config1: ModelConfig = { modelName: 'model-1', thinking: 'high' };
    const config2: ModelConfig = { modelName: 'model-1', thinking: 'low' };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('should differentiate an explicit off level from an absent one', () => {
    const config1: ModelConfig = { modelName: 'model-1', thinking: 'off' };
    const config2: ModelConfig = { modelName: 'model-1' };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('should differentiate by transforms', () => {
    const config1: ModelConfig = { modelName: 'model-1', transforms: ['middle-out'] };
    const config2: ModelConfig = { modelName: 'model-1', transforms: [] };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('should differentiate by route', () => {
    const config1: ModelConfig = { modelName: 'model-1', route: 'fallback' };
    const config2: ModelConfig = { modelName: 'model-1' };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('should differentiate by promptCaching when the caching gate fires', () => {
    // Two configs differing ONLY in the caching flag must not share a cached
    // model instance: on an anthropic OpenRouter model the flag drives
    // cache_control injection, so the shared instance would silently attach
    // (or drop) it for the other caller.
    const config1: ModelConfig = { modelName: 'anthropic/claude-sonnet-4' };
    const config2: ModelConfig = { modelName: 'anthropic/claude-sonnet-4', promptCaching: true };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  it('keys a non-anthropic model identically whatever its promptCaching flag', () => {
    // The factory reads promptCaching only through the gate, so off-gate the
    // flag changes nothing: a GLM conversation call and a one-shot GLM call
    // with the same params share one cached instance.
    const base: ModelConfig = { modelName: 'z-ai/glm-5.3' };

    expect(getModelCacheKey({ ...base, promptCaching: true })).toBe(getModelCacheKey(base));
  });

  it('should generate the same key for configs whose promptCaching flag matches', () => {
    // Control for the flag test above: same-flag configs (the shape every
    // conversation caller builds) still share one cached instance. Uses an
    // anthropic id on OpenRouter with no sessionId, so the gate fires and the
    // key is the same-key twin of the gate-fired sessionId differ case.
    const config1: ModelConfig = { modelName: 'anthropic/claude-sonnet-4', promptCaching: true };
    const config2: ModelConfig = { modelName: 'anthropic/claude-sonnet-4', promptCaching: true };

    expect(getModelCacheKey(config1)).toBe(getModelCacheKey(config2));
  });

  it('should differentiate by sessionId when the caching gate fires', () => {
    // The stickiness id is baked into the instance's fetch closure at
    // construction (ModelFactory → extraParams.sessionId → createOpenRouterFetch),
    // so two conversations differing only in sessionId must not share a cached
    // instance — the second would send the first conversation's id upstream.
    const base: ModelConfig = { modelName: 'anthropic/claude-sonnet-4', promptCaching: true };

    expect(getModelCacheKey({ ...base, sessionId: 'a' })).not.toBe(
      getModelCacheKey({ ...base, sessionId: 'b' })
    );
  });

  it('keys a non-anthropic model identically whatever its sessionId', () => {
    const base: ModelConfig = { modelName: 'z-ai/glm-5.3', promptCaching: true };
    const key = getModelCacheKey(base);

    expect(getModelCacheKey({ ...base, sessionId: 'a' })).toBe(key);
    expect(getModelCacheKey({ ...base, sessionId: 'b' })).toBe(key);
  });

  it('keys an anthropic model identically across sessionIds when promptCaching is unset', () => {
    const base: ModelConfig = { modelName: 'anthropic/claude-sonnet-4' };
    const key = getModelCacheKey(base);

    expect(getModelCacheKey({ ...base, sessionId: 'a' })).toBe(key);
    expect(getModelCacheKey({ ...base, sessionId: 'b' })).toBe(key);
  });

  it('keys an anthropic model identically across sessionIds on a non-OpenRouter provider', () => {
    // The caching gate requires the OpenRouter provider (promptCacheGateFires),
    // so an anthropic id with promptCaching on zai-coding does not split by sessionId.
    const base: ModelConfig = {
      modelName: 'anthropic/claude-sonnet-4',
      promptCaching: true,
      provider: AIProvider.ZaiCoding,
    };
    const key = getModelCacheKey(base);

    expect(getModelCacheKey({ ...base, sessionId: 'a' })).toBe(key);
    expect(getModelCacheKey({ ...base, sessionId: 'b' })).toBe(key);
  });

  it('gates an empty modelName on the fallback setting, so sessionId still splits the key', () => {
    // The factory resolves '' to fallbackTextModel; the key must gate on that
    // same id, or an anthropic fallback would share one instance across channels.
    registerSystemSettings({
      get: (key: string) => (key === 'fallbackTextModel' ? 'anthropic/claude-sonnet-4' : undefined),
    } as unknown as SystemSettingsService);
    const base: ModelConfig = { modelName: '', promptCaching: true };

    expect(getModelCacheKey({ ...base, sessionId: 'a' })).not.toBe(
      getModelCacheKey({ ...base, sessionId: 'b' })
    );
  });

  it('should generate the same key for an undefined sessionId and an absent one', () => {
    // Non-caching configs (one-shot paths) carry no sessionId in any form —
    // explicit-undefined and absent must key identically so their key shape
    // stays what it was before the sessionId row existed.
    const config1: ModelConfig = { modelName: 'model-1', sessionId: undefined };
    const config2: ModelConfig = { modelName: 'model-1' };

    expect(getModelCacheKey(config1)).toBe(getModelCacheKey(config2));
  });

  it('should differentiate by per-request provider override', () => {
    // Same model name, different provider override — must NOT share a cached
    // ChatOpenAI instance because the configured baseURL differs (OpenRouter
    // vs z.ai-coding endpoints). Without provider in the cache key, the second
    // request would silently reuse the first's wrong-baseURL client.
    const config1: ModelConfig = { modelName: 'glm-4.7' };
    const config2: ModelConfig = { modelName: 'glm-4.7', provider: AIProvider.ZaiCoding };

    expect(getModelCacheKey(config1)).not.toBe(getModelCacheKey(config2));
  });

  describe('skipProviderRouting', () => {
    const base: ModelConfig = {
      modelName: 'model-1',
      temperature: 0.7,
      transforms: ['middle-out'],
    };

    it('leaves an existing key byte-identical when the flag is absent or false', () => {
      const expected = 'openrouter-model-1-env-0.7:-:-:-:-:-:-:-:-:-:-:-:-:false:-:middle-out:-';

      expect(getModelCacheKey(base)).toBe(expected);
      expect(getModelCacheKey({ ...base, skipProviderRouting: false })).toBe(expected);
    });

    it('keys a routing-skipped config apart from the pinned one, with a -noroute suffix', () => {
      const pinned = getModelCacheKey(base);
      const skipped = getModelCacheKey({ ...base, skipProviderRouting: true });

      expect(skipped).not.toBe(pinned);
      expect(skipped).toBe(`${pinned}-noroute`);
    });
  });

  it('should fall back to env-level AI_PROVIDER when no override is set', () => {
    // When modelConfig.provider is undefined, env-level config.AI_PROVIDER
    // (mocked as 'openrouter') is used. Two configs that both omit provider
    // produce the same cache key.
    const config1: ModelConfig = { modelName: 'glm-4.7' };
    const config2: ModelConfig = { modelName: 'glm-4.7' };

    expect(getModelCacheKey(config1)).toBe(getModelCacheKey(config2));
  });
});

describe('getModelCacheKey API-key isolation', () => {
  // Fixture keys share a long common prefix, as real vendor keys do, without
  // carrying any vendor's actual prefix.
  const SHARED_PREFIX = 'fixture-key-shared-prefix-';
  const keyA = `${SHARED_PREFIX}aaaa1111`;
  const keyB = `${SHARED_PREFIX}bbbb2222`;
  const base: ModelConfig = { modelName: 'model-1' };

  it('gives two keys sharing a long prefix different cache keys', () => {
    // A cached client has its apiKey baked in, so a shared cache key would
    // serve one caller the other caller's client (and bill the wrong key).
    expect(getModelCacheKey({ ...base, apiKey: keyA })).not.toBe(
      getModelCacheKey({ ...base, apiKey: keyB })
    );
  });

  it('puts no key material in the cache key', () => {
    const key = getModelCacheKey({ ...base, apiKey: keyA });

    expect(key).not.toContain(keyA);
    expect(key).not.toContain(keyA.substring(0, 10));
  });

  it('gives the same key the same cache key', () => {
    expect(getModelCacheKey({ ...base, apiKey: keyA })).toBe(
      getModelCacheKey({ ...base, apiKey: keyA })
    );
  });

  it('keys an empty apiKey like an absent one, as the factory treats both as the env key', () => {
    expect(getModelCacheKey({ ...base, apiKey: '' })).toBe(getModelCacheKey(base));
  });

  it('separates a short apiKey from the env key', () => {
    expect(getModelCacheKey({ ...base, apiKey: 'short' })).not.toBe(getModelCacheKey(base));
  });
});

describe('getModelCacheKey botPays isolation', () => {
  // A keyless marked call must not seed the instance an unmarked paid call
  // reuses: the factory reads botPays only when the key is missing.
  const base: ModelConfig = { modelName: 'model-1' };

  it('keys a marked and an unmarked keyless config apart', () => {
    expect(getModelCacheKey({ ...base, botPays: true })).not.toBe(getModelCacheKey(base));
  });

  it('keys a marked keyless config with the env-botpays segment', () => {
    expect(getModelCacheKey({ ...base, botPays: true })).toContain('-env-botpays-');
  });

  it('keys a marked and an unmarked config identically when a key is present', () => {
    expect(getModelCacheKey({ ...base, apiKey: 'user-key', botPays: true })).toBe(
      getModelCacheKey({ ...base, apiKey: 'user-key' })
    );
  });
});
