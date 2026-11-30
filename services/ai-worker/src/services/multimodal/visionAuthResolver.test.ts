/**
 * Tests for visionAuthResolver
 *
 * Covers the unified `resolveVisionConfig` decision tree:
 * - Same-provider fast path → reuse main key, no resolver call
 * - Genuine guest → system key + free model
 * - Authenticated user with a vision-provider key → user key + natural model
 * - Authenticated user with NO vision-provider key and NO OpenRouter key, but a
 *   z.ai coding-plan key → own-plan z.ai vision (`glm-5.3-flash`, source 'user',
 *   isGuestMode false, once per tracker)
 * - Authenticated user with NO vision-provider key and no own-plan claim →
 *   BROAD FREE FALLBACK (free gemma model on the system key, source 'system',
 *   isGuestMode false)
 * - Authenticated user, no vision key AND no system key → failFast
 *   (fallback-of-fallback)
 * - Transient resolver throw → graceful failFast degrade
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import {
  AIProvider,
  FREE_ROUTER_MODEL,
  MODEL_DEFAULTS,
  ZAI_FREE_TIER_MODEL,
} from '@tzurot/common-types/constants/ai';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import {
  resolveVisionConfig,
  resolveVisionAuth,
  createVisionQuotaTracker,
  visionAuthFailFastDescription,
  type VisionConfigResult,
} from './visionAuthResolver.js';
import { selectVisionModel } from './VisionProcessor.js';
import { buildFailureFallback } from './visionDescribeGates.js';
import {
  ApiKeyLookupError,
  EncryptionMisconfiguredError,
  UndecryptableApiKeyError,
  type ApiKeyResolver,
  type ApiKeyResolutionResult,
} from '../ApiKeyResolver.js';

const { mockLoggerWarn, mockLoggerError } = vi.hoisted(() => ({
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
}));

// Logger mock — visionAuthResolver imports createLogger from common-types
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mockLoggerWarn,
      error: mockLoggerError,
    }),
  };
});

// selectVisionModel is now called internally by resolveVisionConfig. Mock it so
// each test controls the "natural" model the resolver derives the provider from,
// without reaching into Redis (hasVisionSupport).
vi.mock('./VisionProcessor.js', () => ({
  selectVisionModel: vi.fn(),
}));

vi.mock('./visionDescribeGates.js', () => ({
  // visionAuthFailFastDescription delegates to this at call time. vi.fn so the
  // delegation test can assert the args that cross the seam (incl. the filename).
  buildFailureFallback: vi.fn(
    (category: string, source?: string) =>
      `[Image unavailable: mock ${String(category)}/${source ?? 'none'}]`
  ),
}));

// VisionDescriptionCache singleton mock — stubbed for module-load safety; we just
// verify the call shape where relevant.
const mockStoreFailure = vi.fn();
// Default: quota allows (under cap). Over-cap tests override per-case.
const mockTryConsume = vi.fn().mockResolvedValue(true);
const mockZaiAdmit = vi.fn();
const mockZaiSystemKey = vi.fn();
vi.mock('../../redis.js', () => ({
  visionDescriptionCache: {
    tryAcquireInflight: vi.fn().mockResolvedValue(true),
    isInflight: vi.fn().mockResolvedValue(false),
    releaseInflight: vi.fn().mockResolvedValue(undefined),
    storeFailure: (...args: unknown[]) => mockStoreFailure(...args),
  },
  visionFallbackQuota: {
    tryConsume: (...args: unknown[]) => mockTryConsume(...args),
  },
  zaiFreeTierAdmission: {
    admit: (...args: unknown[]) => mockZaiAdmit(...args),
    systemKey: () => mockZaiSystemKey(),
  },
}));

const mockSelectVisionModel = vi.mocked(selectVisionModel);

const personality: LoadedPersonality = {
  id: 'pers-1',
  ownerId: 'owner-1',
  name: 'TestPersona',
  slug: 'test',
  model: 'glm-5.1',
  visionModel: 'qwen/qwen3.5-397b-a17b',
  systemPrompt: '',
  temperature: 0.7,
  topP: 1,
} as unknown as LoadedPersonality;

const mockResolveApiKey = vi.fn();
const mockTryResolveUserKey = vi.fn();
const mockResolveRoutingOptOut = vi.fn();

const mockResolver: ApiKeyResolver = {
  resolveApiKey: mockResolveApiKey,
  tryResolveUserKey: mockTryResolveUserKey,
  resolveProviderRoutingOptOut: mockResolveRoutingOptOut,
} as unknown as ApiKeyResolver;

beforeEach(() => {
  vi.clearAllMocks();
  // Default: under the daily fallback cap. Over-cap tests override per-case.
  mockTryConsume.mockResolvedValue(true);
  // Default: the user's key carries no routing opt-out (pinned routing).
  mockResolveRoutingOptOut.mockResolvedValue(false);
  // Default: piggyback admission denied, no system key — existing (non-piggyback)
  // tests must be unaffected by the new tier's presence.
  mockZaiAdmit.mockResolvedValue({ admitted: false, reason: 'disabled' });
  mockZaiSystemKey.mockReturnValue(undefined);
});

describe('resolveVisionConfig', () => {
  describe('same-provider fast path', () => {
    it('reuses main key + natural model when vision and main share provider', async () => {
      // Natural model is on OpenRouter; mainProvider is OpenRouter → fast path.
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'main-or-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'main-or-key',
          provider: AIProvider.OpenRouter,
          model: 'qwen/qwen3.5-397b-a17b',
          source: 'user',
          isGuestMode: false,
        },
      });
      expect(mockResolveApiKey).not.toHaveBeenCalled();
      expect(mockTryResolveUserKey).not.toHaveBeenCalled();
    });

    it('marks source as "system" on the fast path when main was guest-mode', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'system-or-key',
        isGuestMode: true,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.source).toBe('system');
        expect(result.config.isGuestMode).toBe(true);
      }
    });

    it('skips fast path when mainApiKey is empty (AuthStep degraded path)', async () => {
      // main+vision both OpenRouter, but mainApiKey empty → per-provider resolution.
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3-72b');
      mockTryResolveUserKey.mockResolvedValue('user-or-key');

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: '',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.apiKey).toBe('user-or-key');
      }
    });

    it('skips fast path when mainProvider is undefined (upload-time job)', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue('user-or-key');

      const result = await resolveVisionConfig({
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      // No fast path → per-provider authenticated lookup runs.
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      expect(result.kind).toBe('resolved');
    });
  });

  describe('genuine guest', () => {
    it('resolves system key + free model via resolveApiKey when isGuestMode=true', async () => {
      // selectVisionModel returns the free model for guests.
      mockSelectVisionModel.mockResolvedValue(FREE_ROUTER_MODEL);
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: undefined,
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'system-zai-key',
        isGuestMode: true,
        userId: undefined,
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: true,
        },
      });
      expect(mockResolveApiKey).toHaveBeenCalledWith(undefined, AIProvider.OpenRouter);
      expect(mockTryResolveUserKey).not.toHaveBeenCalled();
    });
  });

  describe('live free-floor read (fallbackVisionModelFree)', () => {
    it('a divergent-from-fallback registered value flows into the guest floor resolution', async () => {
      // The registry fallback coincidentally equals the retired constant, so
      // only a divergent value proves the resolver reads the live setting.
      registerSystemSettings({
        get: (key: string) =>
          key === 'fallbackVisionModelFree' ? 'divergent/guest-vision:free' : undefined,
      } as unknown as SystemSettingsService);
      try {
        mockSelectVisionModel.mockResolvedValue('divergent/guest-vision:free');
        mockResolveApiKey.mockResolvedValue({
          apiKey: 'system-or-key',
          source: 'system',
          provider: AIProvider.OpenRouter,
          isGuestMode: true,
          userId: undefined,
        });

        const result = await resolveVisionConfig({
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false, // zai BYOK cross-provider path — hits the free-floor branch
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        });

        expect(result.kind).toBe('resolved');
        if (result.kind === 'resolved') {
          expect(result.config.model).toBe('divergent/guest-vision:free');
        }
      } finally {
        resetSystemSettingsRegistration();
      }
    });
  });

  describe('provider routing opt-out propagation', () => {
    it('carries the opt-out for a vision tier served on the user own OpenRouter key', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue('user-or-key');
      mockResolveRoutingOptOut.mockResolvedValue(true);

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.source).toBe('user');
        expect(result.config.providerRoutingOptOut).toBe(true);
      }
      expect(mockResolveRoutingOptOut).toHaveBeenCalledWith('user-1');
    });

    it('stays false on the guest/system path whatever the resolver would say', async () => {
      mockResolveRoutingOptOut.mockResolvedValue(true);
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.source).toBe('system');
        expect(result.config.providerRoutingOptOut).toBe(false);
      }
    });

    it('stays false for the user own z.ai coding-plan vision arm', async () => {
      mockResolveRoutingOptOut.mockResolvedValue(true);
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_userId: string, provider: AIProvider) =>
        provider === AIProvider.ZaiCoding ? 'user-zai-key' : null
      );

      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        createVisionQuotaTracker('user-1'),
        false
      );

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.provider).toBe(AIProvider.ZaiCoding);
        expect(result.config.providerRoutingOptOut).toBe(false);
      }
    });
  });

  describe('authenticated user with vision-provider key', () => {
    it('returns user key + natural model when the user has the vision-provider key', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b'); // OpenRouter
      mockTryResolveUserKey.mockResolvedValue('user-or-key');

      const result = await resolveVisionConfig({
        personality, // main=glm-5.1 (z.ai), vision=qwen/... (OpenRouter)
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'user-or-key',
          provider: AIProvider.OpenRouter,
          model: 'qwen/qwen3.5-397b-a17b',
          source: 'user',
          isGuestMode: false,
        },
      });
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      // No system fallback was consulted for the natural provider.
      expect(mockResolveApiKey).not.toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
    });
  });

  describe('own z.ai coding-plan vision — authenticated user lacking vision-provider key', () => {
    it('A, own plan: serves glm-5.3-flash on the user own z.ai key when they hold a z.ai key and no OpenRouter key', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) =>
        provider === AIProvider.ZaiCoding ? 'user-zai-key' : null
      );

      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        createVisionQuotaTracker('user-1'),
        false
      );

      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      expect(mockResolveApiKey).not.toHaveBeenCalled();
      expect(mockTryConsume).not.toHaveBeenCalled();
      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'user-zai-key',
          provider: AIProvider.ZaiCoding,
          model: 'glm-5.3-flash',
          source: 'user',
          isGuestMode: false,
        },
      });
    });

    it('B, both keys: served on the OpenRouter key and never reaches the own-plan arm', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.OpenRouter) return 'user-or-key';
        if (provider === AIProvider.ZaiCoding) return 'user-zai-key';
        return null;
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'user-or-key',
          provider: AIProvider.OpenRouter,
          model: 'qwen/qwen3.5-397b-a17b',
          source: 'user',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      expect(mockTryResolveUserKey).not.toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
      expect(mockResolveApiKey).not.toHaveBeenCalled();
    });

    it('C, no z.ai key: falls back to the broad free fallback when the user holds neither key', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null);
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      });
    });

    it('D, claim spent: falls through to the broad free fallback when the tracker own-plan claim was already used', async () => {
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) =>
        provider === AIProvider.ZaiCoding ? 'user-zai-key' : null
      );
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const tracker = createVisionQuotaTracker('user-1');
      expect(tracker.tryClaimOwnZaiVision()).toBe(true);

      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        tracker,
        false
      );

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      });
    });

    it('E, the claim survives a ZaiCoding-routed tier and resolves to the broad free fallback', async () => {
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) =>
        provider === AIProvider.OpenRouter ? 'user-or-key' : null
      );
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const tracker = createVisionQuotaTracker('user-1');
      const result = await resolveVisionAuth(
        'glm-4.6v',
        {
          personality,
          mainProvider: AIProvider.OpenRouter,
          mainApiKey: 'user-or-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        tracker,
        false
      );

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
      expect(tracker.tryClaimOwnZaiVision()).toBe(true);
    });

    it('F, once per walk: queries ZaiCoding at most once across two OpenRouter-routed non-primary tiers on the same tracker', async () => {
      mockTryResolveUserKey.mockResolvedValue(null);
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const tracker = createVisionQuotaTracker('user-1');
      // `tryConsume` on a real tracker latches after one call (second call returns false →
      // failFast); stubbing it isolates the `ownZaiPlanKey` memoization so both tiers reach
      // the broad-free-fallback resolved config.
      vi.spyOn(tracker, 'tryConsume').mockResolvedValue(true);

      const options = {
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      };
      const first = await resolveVisionAuth('qwen/qwen3.5-397b-a17b', options, tracker, false);
      const second = await resolveVisionAuth('fallback/tier-model', options, tracker, false);

      const zaiCalls = mockTryResolveUserKey.mock.calls.filter(
        call => call[0] === 'user-1' && call[1] === AIProvider.ZaiCoding
      );
      expect(zaiCalls).toEqual([['user-1', AIProvider.ZaiCoding]]);
      const expectedBroadFree = {
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult;
      expect(first).toEqual(expectedBroadFree);
      expect(second).toEqual(expectedBroadFree);
    });

    it('G, fail soft: degrades to the broad free fallback (not failFast) when tryResolveUserKey throws for ZaiCoding', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.ZaiCoding) {
          throw new Error('Redis blip on ZaiCoding');
        }
        return null;
      });
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
    });

    it('logs at warn when tryResolveUserKey throws for ZaiCoding', async () => {
      const lookupError = new Error('Redis blip on ZaiCoding');
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.ZaiCoding) {
          throw lookupError;
        }
        return null;
      });
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        createVisionQuotaTracker('user-1'),
        false
      );

      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { err: lookupError, userId: 'user-1' },
        'Own-plan key lookup failed — keeping the broad free fallback'
      );
    });

    it('logs at error when the own-plan key lookup hits an encryption misconfiguration, and still falls back', async () => {
      const misconfigured = new EncryptionMisconfiguredError();
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.ZaiCoding) {
          throw misconfigured;
        }
        return null;
      });
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        createVisionQuotaTracker('user-1'),
        false
      );

      expect(mockLoggerError).toHaveBeenCalledWith(
        expect.objectContaining({ err: misconfigured, userId: 'user-1' }),
        expect.stringContaining('encryption misconfiguration')
      );
      // Fail-soft: a null key makes the own-plan arm yield to the broad free fallback.
      expect(result.kind).toBe('resolved');
      expect(result.kind === 'resolved' && result.config.provider).not.toBe(AIProvider.ZaiCoding);
    });

    it('history images keep the free pool: resolveVisionConfig for a z.ai-only user resolves to the broad free fallback on the system key without looking up ZaiCoding', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) =>
        provider === AIProvider.ZaiCoding ? 'user-zai-key' : null
      );
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockTryResolveUserKey).not.toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
    });

    it('skips the ZaiCoding wallet lookup in resolveVisionAuth when the tracker claim was already spent', async () => {
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) =>
        provider === AIProvider.ZaiCoding ? 'user-zai-key' : null
      );
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      } satisfies ApiKeyResolutionResult);

      const tracker = createVisionQuotaTracker('user-1');
      expect(tracker.tryClaimOwnZaiVision()).toBe(true);

      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        {
          personality,
          mainProvider: AIProvider.ZaiCoding,
          mainApiKey: 'user-zai-key',
          isGuestMode: false,
          userId: 'user-1',
          apiKeyResolver: mockResolver,
        },
        tracker,
        false
      );

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockTryResolveUserKey).not.toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
    });
  });

  describe('BROAD FREE FALLBACK — authenticated user, no vision-provider key and no z.ai key', () => {
    it('downgrades to the free gemma model on the system key (source system, isGuestMode false)', async () => {
      // Natural model is on OpenRouter; user has NO OpenRouter key.
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null);
      // resolveApiKey for the FREE provider returns the system key.
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        // Headline assertions: free model forced, system key, NOT guest.
        expect(result.config.model).toBe(FREE_ROUTER_MODEL);
        expect(result.config.apiKey).toBe('system-or-key');
        expect(result.config.source).toBe('system');
        expect(result.config.isGuestMode).toBe(false);
        expect(result.config.provider).toBe(AIProvider.OpenRouter);
      }
      // The free model lives on OpenRouter — resolveApiKey was asked for that provider.
      expect(mockResolveApiKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      // The system-key downgrade is counted against the per-user daily cap.
      expect(mockTryConsume).toHaveBeenCalledWith('user-1');
    });

    // Pins that the concrete terminal vision tier (MODEL_DEFAULTS.VISION_FALLBACK,
    // a PAID model) is never billed to the system key for a keyless authenticated user.
    it('downgrades the concrete vision fallback to the free model on the system key for a keyless user', async () => {
      // Natural model is the concrete paid fallback; user has NO OpenRouter key.
      mockSelectVisionModel.mockResolvedValue(MODEL_DEFAULTS.VISION_FALLBACK);
      mockTryResolveUserKey.mockResolvedValue(null);
      // resolveApiKey for the FREE provider returns the system key.
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.model).toBe(FREE_ROUTER_MODEL);
        expect(result.config.model).not.toBe(MODEL_DEFAULTS.VISION_FALLBACK);
        expect(result.config.source).toBe('system');
        expect(result.config.isGuestMode).toBe(false);
      }
    });

    it('fails fast when the user is over the daily system-fallback cap', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null);
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'system-or-key',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      });
      mockTryConsume.mockResolvedValue(false); // over the cap

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
    });

    it('does NOT consume the cap when the user falls back onto their OWN OpenRouter key', async () => {
      // User has no key for the vision provider but DOES have an OpenRouter key,
      // so resolveApiKey returns source 'user' — their own key, not the owner's
      // system key, so the freeloading cap must not apply.
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null);
      mockResolveApiKey.mockResolvedValue({
        apiKey: 'user-or-key',
        source: 'user',
        provider: AIProvider.OpenRouter,
        isGuestMode: false,
        userId: 'user-1',
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result.kind).toBe('resolved');
      if (result.kind === 'resolved') {
        expect(result.config.source).toBe('user');
        expect(result.config.model).toBe(FREE_ROUTER_MODEL);
      }
      expect(mockTryConsume).not.toHaveBeenCalled();
    });
  });

  describe('fallback-of-fallback — no system key for the free provider', () => {
    it('fails fast against the ORIGINAL vision provider when resolveApiKey throws', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b'); // OpenRouter
      mockTryResolveUserKey.mockResolvedValue(null);
      // No system OpenRouter key configured → resolveApiKey throws.
      mockResolveApiKey.mockRejectedValue(
        new Error('No API key available for provider openrouter')
      );

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
    });

    it('fails fast when resolveApiKey returns an empty key (defense in depth)', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null);
      mockResolveApiKey.mockResolvedValue({
        apiKey: '',
        source: 'system',
        provider: AIProvider.OpenRouter,
        isGuestMode: true,
        userId: 'user-1',
      });

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
    });
  });

  describe('undecryptable vision-provider key (authenticated user)', () => {
    const visionOptions = {
      personality,
      mainProvider: AIProvider.ZaiCoding,
      mainApiKey: 'user-zai-key',
      isGuestMode: false,
      userId: 'user-1',
      apiKeyResolver: mockResolver,
    };

    it('treats the row as absent: own-plan z.ai fallback runs, warning logged, no failFast', async () => {
      const probeError = new UndecryptableApiKeyError(AIProvider.OpenRouter);
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.OpenRouter) {
          throw probeError;
        }
        return 'user-zai-key';
      });

      // resolveVisionAuth with a fresh tracker: the own-plan claim is still
      // available (resolveVisionConfig pre-spends it for history images).
      const result = await resolveVisionAuth(
        'qwen/qwen3.5-397b-a17b',
        visionOptions,
        createVisionQuotaTracker('user-1'),
        false
      );

      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
      expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.ZaiCoding);
      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'user-zai-key',
          provider: AIProvider.ZaiCoding,
          model: 'glm-5.3-flash',
          source: 'user',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-1', err: probeError }),
        expect.stringContaining('will not decrypt')
      );
    });

    it('falls to the broad free fallback when no own z.ai key exists either', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockImplementation(async (_uid: string, provider: AIProvider) => {
        if (provider === AIProvider.OpenRouter) {
          throw new UndecryptableApiKeyError(AIProvider.OpenRouter);
        }
        return null;
      });
      // The real resolver re-throws for a user with an undecryptable row (never
      // cached); only the system lookup (no userId) resolves.
      mockResolveApiKey.mockImplementation(async (uid: string | undefined) => {
        if (uid !== undefined) {
          throw new UndecryptableApiKeyError(AIProvider.OpenRouter);
        }
        return {
          apiKey: 'system-or-key',
          source: 'system',
          provider: AIProvider.OpenRouter,
          isGuestMode: true,
          userId: undefined,
        } satisfies ApiKeyResolutionResult;
      });

      const result = await resolveVisionConfig(visionOptions);

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: false,
        },
      } satisfies VisionConfigResult);
      expect(mockResolveApiKey).toHaveBeenCalledWith(undefined, AIProvider.OpenRouter);
      expect(mockTryConsume).toHaveBeenCalledWith('user-1');
    });

    it('fails fast on EncryptionMisconfiguredError and names the server misconfiguration', async () => {
      const misconfigured = new EncryptionMisconfiguredError();
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockRejectedValue(misconfigured);

      const result = await resolveVisionConfig(visionOptions);

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { err: misconfigured, userId: 'user-1', visionProvider: AIProvider.OpenRouter },
        expect.stringContaining('encryption misconfiguration')
      );
    });
  });

  describe('failed stored-key lookup (ApiKeyLookupError) degrades to the system key', () => {
    const visionOptions = {
      personality,
      mainProvider: AIProvider.ZaiCoding,
      mainApiKey: 'user-zai-key',
      isGuestMode: false,
      userId: 'user-1',
      apiKeyResolver: mockResolver,
    };
    const lookupError = new ApiKeyLookupError(AIProvider.OpenRouter, {
      cause: new Error('connection reset'),
    });
    const systemOpenRouterKey = {
      apiKey: 'system-or-key',
      source: 'system',
      provider: AIProvider.OpenRouter,
      isGuestMode: true,
      userId: undefined,
    } satisfies ApiKeyResolutionResult;
    const freeOnSystemKey = {
      kind: 'resolved',
      config: {
        providerRoutingOptOut: false,
        apiKey: 'system-or-key',
        provider: AIProvider.OpenRouter,
        model: FREE_ROUTER_MODEL,
        source: 'system',
        isGuestMode: false,
      },
    } satisfies VisionConfigResult;

    it('a failed authenticated probe resolves the free model on the system key and warns about the read', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockRejectedValue(lookupError);
      // The user-scoped read fails again (the real resolver never caches a throw);
      // only the system read (no userId) resolves.
      mockResolveApiKey.mockImplementation(async (uid: string | undefined) => {
        if (uid !== undefined) {
          throw lookupError;
        }
        return systemOpenRouterKey;
      });

      const result = await resolveVisionConfig(visionOptions);

      expect(result).toEqual(freeOnSystemKey);
      expect(mockResolveApiKey).toHaveBeenCalledWith(undefined, AIProvider.OpenRouter);
      expect(mockTryConsume).toHaveBeenCalledWith('user-1');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ err: lookupError, userId: 'user-1' }),
        expect.stringContaining('read failed')
      );
    });

    it('a failed user read in the broad free fallback takes the system key and still consumes the quota', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockResolvedValue(null); // probe confirms no vision key; no own z.ai key
      mockResolveApiKey.mockImplementation(async (uid: string | undefined) => {
        if (uid !== undefined) {
          throw lookupError;
        }
        return systemOpenRouterKey;
      });

      const result = await resolveVisionConfig(visionOptions);

      expect(result).toEqual(freeOnSystemKey);
      expect(mockResolveApiKey).toHaveBeenNthCalledWith(1, 'user-1', AIProvider.OpenRouter);
      expect(mockResolveApiKey).toHaveBeenNthCalledWith(2, undefined, AIProvider.OpenRouter);
      expect(mockTryConsume).toHaveBeenCalledWith('user-1');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ err: lookupError, userId: 'user-1' }),
        expect.stringContaining('read failed')
      );
    });

    it('the guest branch retries on the system key when the user-scoped read fails', async () => {
      mockSelectVisionModel.mockResolvedValue(FREE_ROUTER_MODEL);
      mockResolveApiKey.mockImplementation(async (uid: string | undefined) => {
        if (uid !== undefined) {
          throw lookupError;
        }
        return systemOpenRouterKey;
      });

      const result = await resolveVisionConfig({
        ...visionOptions,
        mainApiKey: 'system-zai-key',
        isGuestMode: true,
      });

      expect(result).toEqual({
        kind: 'resolved',
        config: {
          providerRoutingOptOut: false,
          apiKey: 'system-or-key',
          provider: AIProvider.OpenRouter,
          model: FREE_ROUTER_MODEL,
          source: 'system',
          isGuestMode: true,
        },
      } satisfies VisionConfigResult);
      expect(mockResolveApiKey).toHaveBeenNthCalledWith(1, 'user-1', AIProvider.OpenRouter);
      expect(mockResolveApiKey).toHaveBeenNthCalledWith(2, undefined, AIProvider.OpenRouter);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({ err: lookupError, userId: 'user-1' }),
        expect.stringContaining('read failed')
      );
    });

    it('a non-lookup throw in the guest branch still propagates to the fail-fast catch', async () => {
      mockSelectVisionModel.mockResolvedValue(FREE_ROUTER_MODEL);
      mockResolveApiKey.mockRejectedValue(new Error('Redis blip'));

      const result = await resolveVisionConfig({
        ...visionOptions,
        mainApiKey: 'system-zai-key',
        isGuestMode: true,
      });

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
      expect(mockResolveApiKey).toHaveBeenCalledTimes(1);
    });
  });

  describe('transient resolver throw', () => {
    it('degrades to failFast when tryResolveUserKey throws (authenticated path)', async () => {
      mockSelectVisionModel.mockResolvedValue('qwen/qwen3.5-397b-a17b');
      mockTryResolveUserKey.mockRejectedValue(new Error('Redis blip'));

      const result = await resolveVisionConfig({
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'user-zai-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      });

      expect(result).toEqual({ kind: 'failFast', provider: AIProvider.OpenRouter });
    });
  });
});

describe('resolveVisionAuth (direct, model-parameterized)', () => {
  // resolveVisionConfig delegates to resolveVisionAuth after computing the natural
  // model; these lock the parameterization the Phase-4 fallback loop relies on —
  // the caller supplies the tier model, and resolveVisionAuth honors it verbatim
  // WITHOUT consulting selectVisionModel.
  it('honors the caller-supplied targetModel (does not call selectVisionModel)', async () => {
    mockTryResolveUserKey.mockResolvedValue('user-or-key');

    const result = await resolveVisionAuth(
      'fallback/tier-model',
      {
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: '', // empty → skip fast path → per-provider resolution
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-1'),
      false
    );

    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.model).toBe('fallback/tier-model');
      // Provider is self-derived from the target model (detectVisionProvider) → OpenRouter.
      expect(result.config.provider).toBe(AIProvider.OpenRouter);
    }
    // The tier model is provided by the caller — resolveVisionAuth must not re-derive it.
    expect(mockSelectVisionModel).not.toHaveBeenCalled();
  });

  it('reuses the main key on the same-provider fast path for the PRIMARY tier', async () => {
    const result = await resolveVisionAuth(
      'fallback/tier-model',
      {
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'main-or-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-1'),
      true
    );

    expect(result).toEqual({
      kind: 'resolved',
      config: {
        providerRoutingOptOut: false,
        apiKey: 'main-or-key',
        provider: AIProvider.OpenRouter,
        model: 'fallback/tier-model',
        source: 'user',
        isGuestMode: false,
      },
    });
    expect(mockSelectVisionModel).not.toHaveBeenCalled();
  });

  it('skips the fast path on a FALLBACK tier even when providers match', async () => {
    // The dead-key resilience seam: after a tier-1 failure, a same-provider tier-2
    // must NOT re-hand back the identical upstream key — per-provider resolution
    // picks up the user's wallet key instead.
    mockTryResolveUserKey.mockResolvedValue('wallet-key');

    const result = await resolveVisionAuth(
      'fallback/tier-model',
      {
        personality,
        mainProvider: AIProvider.OpenRouter,
        mainApiKey: 'main-or-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-1'),
      false
    );

    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      // The wallet key, NOT the reused main key.
      expect(result.config.apiKey).toBe('wallet-key');
    }
    expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-1', AIProvider.OpenRouter);
  });

  it('forces the free model for a GUEST on a fallback tier (no system key on paid tiers)', async () => {
    // A stamped fallback can be the admin's PAID global default; a guest walking
    // onto it must not put the system key on a paid model.
    mockResolveApiKey.mockResolvedValue({
      apiKey: 'system-key',
      source: 'system',
      isGuestMode: true,
    });

    const result = await resolveVisionAuth(
      'paid/global-default-vision',
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-1'),
      false
    );

    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.model).toBe(FREE_ROUTER_MODEL);
      expect(result.config.apiKey).toBe('system-key');
    }
  });

  // Pins that the concrete terminal vision tier (MODEL_DEFAULTS.VISION_FALLBACK,
  // a PAID model) is never billed to the system key for a guest.
  it('forces the free model for a GUEST on the concrete vision fallback tier', async () => {
    mockResolveApiKey.mockResolvedValue({
      apiKey: 'system-key',
      source: 'system',
      isGuestMode: true,
    });

    const result = await resolveVisionAuth(
      MODEL_DEFAULTS.VISION_FALLBACK,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-1',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-1'),
      false
    );

    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.model).toBe(FREE_ROUTER_MODEL);
      expect(result.config.model).not.toBe(MODEL_DEFAULTS.VISION_FALLBACK);
      expect(result.config.apiKey).toBe('system-key');
    }
  });
});

describe('z.ai piggyback vision tier', () => {
  it('admitted → resolved config, all four fields asserted', async () => {
    mockZaiAdmit.mockResolvedValue({ admitted: true, reason: 'ok' });
    mockZaiSystemKey.mockReturnValue('zai-system-key-sentinel');

    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.model).toBe(ZAI_FREE_TIER_MODEL);
      expect(result.config.provider).toBe(AIProvider.ZaiCoding);
      expect(result.config.apiKey).toBe('zai-system-key-sentinel');
      expect(result.config.source).toBe('system');
      expect(result.config.isGuestMode).toBe(true);
    }
  });

  it('denied → failFast, and apiKeyResolver.resolveApiKey is NOT called', async () => {
    mockZaiAdmit.mockResolvedValue({ admitted: false, reason: 'quota' });

    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(result.kind).toBe('failFast');
    expect(mockResolveApiKey).not.toHaveBeenCalled();
  });

  it('missing requestId → failFast AND admit never called', async () => {
    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(result.kind).toBe('failFast');
    expect(mockZaiAdmit).not.toHaveBeenCalled();
  });

  it('missing userId → failFast AND admit never called', async () => {
    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: undefined,
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker(undefined),
      false
    );

    expect(result.kind).toBe('failFast');
    expect(mockZaiAdmit).not.toHaveBeenCalled();
  });

  it('admitted but systemKey() returns undefined → failFast', async () => {
    mockZaiAdmit.mockResolvedValue({ admitted: true, reason: 'ok' });
    mockZaiSystemKey.mockReturnValue(undefined);

    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(result.kind).toBe('failFast');
    expect(mockResolveApiKey).not.toHaveBeenCalled();
  });

  it('admit is called with exactly (userId, requestId)', async () => {
    mockZaiAdmit.mockResolvedValue({ admitted: true, reason: 'ok' });
    mockZaiSystemKey.mockReturnValue('zai-system-key-sentinel');

    await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(mockZaiAdmit).toHaveBeenCalledWith('user-123', 'req-abc');
  });

  it('piggyback model is excluded from the same-provider fast path: a GUEST still goes through admission', async () => {
    // A guest whose TEXT slot was admitted onto the piggyback arrives at the
    // PRIMARY vision tier with mainProvider=ZaiCoding and the system coding-plan
    // key in hand — exactly the shape the fast path would short-circuit.
    mockZaiAdmit.mockResolvedValue({ admitted: true, reason: 'ok' });
    mockZaiSystemKey.mockReturnValue('admission-key-sentinel');

    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'main-zai-key-must-not-be-reused',
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      true
    );

    expect(mockZaiAdmit).toHaveBeenCalledWith('user-123', 'req-abc');
    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      // The admission-issued key, NOT the upstream main key, reaches the config.
      expect(result.config.apiKey).toBe('admission-key-sentinel');
    }
  });

  it('piggyback model is excluded from the same-provider fast path: an AUTHENTICATED user uses their own z.ai key', async () => {
    mockTryResolveUserKey.mockResolvedValue('user-zai-key');

    const result = await resolveVisionAuth(
      ZAI_FREE_TIER_MODEL,
      {
        personality,
        mainProvider: AIProvider.ZaiCoding,
        mainApiKey: 'main-zai-key-must-not-be-reused',
        isGuestMode: false,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      true
    );

    expect(mockTryResolveUserKey).toHaveBeenCalledWith('user-123', AIProvider.ZaiCoding);
    expect(mockZaiAdmit).not.toHaveBeenCalled();
    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.apiKey).toBe('user-zai-key');
      expect(result.config.source).toBe('user');
    }
  });

  it('non-piggyback guest tier is unchanged: admit is not called', async () => {
    mockResolveApiKey.mockResolvedValue({
      apiKey: 'system-or-key',
      source: 'system',
      provider: AIProvider.OpenRouter,
      isGuestMode: true,
      userId: undefined,
    });

    const result = await resolveVisionAuth(
      'qwen/qwen3.5-397b-a17b',
      {
        personality,
        mainProvider: undefined,
        mainApiKey: undefined,
        isGuestMode: true,
        userId: 'user-123',
        requestId: 'req-abc',
        apiKeyResolver: mockResolver,
      },
      createVisionQuotaTracker('user-123'),
      false
    );

    expect(mockZaiAdmit).not.toHaveBeenCalled();
    expect(result.kind).toBe('resolved');
    if (result.kind === 'resolved') {
      expect(result.config.apiKey).toBe('system-or-key');
    }
  });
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

  it('hasOwnZaiClaim returns true before and false after tryClaimOwnZaiVision', () => {
    const tracker = createVisionQuotaTracker('user-1');

    expect(tracker.hasOwnZaiClaim()).toBe(true);
    expect(tracker.tryClaimOwnZaiVision()).toBe(true);
    expect(tracker.hasOwnZaiClaim()).toBe(false);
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

  it('visionAuthFailFastDescription renders the AUTH+user placeholder with the filename', () => {
    // Delegates to buildFailureFallback (mocked above as
    // `[Image unavailable: mock <category>/<source>]`) with the AUTH+user branch;
    // the filename is forwarded as the third arg for the per-request render.
    const rendered = visionAuthFailFastDescription('photo.png');
    expect(rendered).toBe('[Image unavailable: mock authentication/user]');
    // The seam: category, source, AND the filename must all cross to the renderer.
    expect(vi.mocked(buildFailureFallback)).toHaveBeenCalledWith(
      'authentication',
      'user',
      'photo.png'
    );
  });
});
