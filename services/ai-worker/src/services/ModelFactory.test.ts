/**
 * Tests for Model Factory
 *
 * These tests verify that all LLM sampling parameters are correctly passed
 * to the ChatOpenAI constructor when creating models.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';

// Mock @langchain/openai - use vi.hoisted for top-level mock reference
const { mockChatOpenAI, mockConfigData, mockLogger } = vi.hoisted(() => ({
  mockChatOpenAI: vi.fn(),
  mockConfigData: {
    AI_PROVIDER: 'openrouter' as string,
    OPENROUTER_API_KEY: 'test-openrouter-key',
    OPENROUTER_APP_TITLE: undefined as string | undefined,
    OPENROUTER_APP_URL: undefined as string | undefined,
  },
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: mockChatOpenAI,
}));

// Mock @tzurot/common-types
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () => mockConfigData,
  };
});

vi.mock('@tzurot/common-types/constants/ai', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/ai')>(
    '@tzurot/common-types/constants/ai'
  );
  return {
    ...actual,
    AI_DEFAULTS: {
      MAX_TOKENS: 4096,
      MINIMAL_REPLY_MAX_TOKENS: 1024,
      REASONING_MODEL_MAX_TOKENS: {
        max: 65536,
        xhigh: 49152,
        high: 32768,
        medium: 16384,
        low: 8192,
        minimal: 6144,
        off: 4096,
      },
    },
    AI_ENDPOINTS: {
      OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
      ZAI_CODING_BASE_URL: 'https://api.z.ai/api/coding/paas/v4',
    },
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

// Mock reasoningModelUtils - control isReasoningModel per test
const mockIsReasoningModel = vi.fn().mockReturnValue(false);
vi.mock('../utils/reasoningModelUtils.js', () => ({
  isReasoningModel: (modelName: string) => mockIsReasoningModel(modelName),
}));

import { AIProvider, FREE_ROUTER_MODEL } from '@tzurot/common-types/constants/ai';
import { OPENROUTER_ROUTING } from '@tzurot/common-types/constants/openrouterRouting';
import {
  AdvancedParamsSchema,
  THINKING_LEVELS,
  type AdvancedParams,
} from '@tzurot/common-types/schemas/llmAdvancedParams';
import {
  createChatModel,
  getEffectiveMaxTokens,
  resolvesAsReasoningModel,
  isZaiSupportedParam,
  ZAI_PARAM_DISPOSITIONS,
  type ModelConfig,
} from './ModelFactory.js';

describe('ModelFactory', () => {
  beforeEach(() => {
    mockChatOpenAI.mockClear();
    mockIsReasoningModel.mockClear();
    mockIsReasoningModel.mockReturnValue(false); // Default: not a reasoning model
    mockConfigData.AI_PROVIDER = 'openrouter'; // Reset per test
    mockConfigData.OPENROUTER_APP_TITLE = undefined; // Reset per test
    mockConfigData.OPENROUTER_APP_URL = undefined; // Reset per test
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createChatModel', () => {
    it('should pass basic parameters to ChatOpenAI', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        temperature: 0.8,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'test-model',
          apiKey: 'test-api-key',
          temperature: 0.8,
        })
      );
    });

    it('an absent modelName falls back to the LIVE fallbackTextModel setting (divergent-from-fallback value)', () => {
      registerSystemSettings({
        get: (key: string) => (key === 'fallbackTextModel' ? 'divergent/text-model' : undefined),
      } as unknown as SystemSettingsService);
      try {
        createChatModel({ apiKey: 'k' } as ModelConfig);
        expect(mockChatOpenAI).toHaveBeenCalledWith(
          expect.objectContaining({ modelName: 'divergent/text-model' })
        );
      } finally {
        resetSystemSettingsRegistration();
      }
    });

    it('disables SDK-internal retries so 429s surface to the LLMInvoker ladder immediately', () => {
      // During a free-pool 429 storm the SDK's own retry loop absorbed 429s
      // inside the per-attempt budget until OUR abort fired — the failure then
      // classified TIMEOUT and bypassed the quota retarget.
      createChatModel({ modelName: 'test-model', apiKey: 'k' });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ maxRetries: 0 }));
    });

    it('should always set __includeRawResponse:true so the OpenRouter reasoning extractor has access to the raw API response', () => {
      // Required for extractAndPopulateOpenRouterReasoning() in LLMInvoker to read
      // additional_kwargs.__raw_response. If this assertion ever fails, also check
      // the canary test extractOpenRouterReasoning.canary.test.ts which exercises
      // the LangChain end of the same contract.
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({ __includeRawResponse: true })
      );
    });

    it('returns expectsRawResponse: true for the OpenRouter route (mirrors __includeRawResponse)', () => {
      const result = createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      expect(result.expectsRawResponse).toBe(true);
    });

    it('should pass topP to ChatOpenAI', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        topP: 0.95,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          topP: 0.95,
        })
      );
    });

    it('should pass frequencyPenalty to ChatOpenAI', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        frequencyPenalty: 0.5,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          frequencyPenalty: 0.5,
        })
      );
    });

    it('should pass presencePenalty to ChatOpenAI', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        presencePenalty: 0.3,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          presencePenalty: 0.3,
        })
      );
    });

    it('should pass maxTokens to ChatOpenAI', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        maxTokens: 4096,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          maxTokens: 4096,
        })
      );
    });

    it('should pass topK via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        topK: 40,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            top_k: 40,
          }),
        })
      );
    });

    it('should pass repetitionPenalty via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        repetitionPenalty: 1.1,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            repetition_penalty: 1.1,
          }),
        })
      );
    });

    it('should pass all sampling parameters together', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-key',
        temperature: 0.8,
        topP: 0.95,
        topK: 40,
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        repetitionPenalty: 1.1,
        maxTokens: 4096,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'test-model',
          apiKey: 'test-key',
          temperature: 0.8,
          topP: 0.95,
          frequencyPenalty: 0.5,
          presencePenalty: 0.3,
          maxTokens: 4096,
          modelKwargs: expect.objectContaining({
            top_k: 40,
            repetition_penalty: 1.1,
          }),
        })
      );
    });

    it('should pass undefined temperature when not provided (let model decide)', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
      };

      createChatModel(config);

      // Temperature should be undefined, not defaulted
      // Different models have different optimal defaults (reasoning models need specific temps)
      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.temperature).toBeUndefined();
    });

    it('should not include modelKwargs when topK and repetitionPenalty are undefined', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        temperature: 0.8,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0];
      expect(callArgs.modelKwargs).toBeUndefined();
    });

    it('should include OpenRouter base URL configuration', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { baseURL?: string; fetch?: unknown };
      };
      expect(callArgs?.configuration?.baseURL).toBe('https://openrouter.ai/api/v1');
      // The custom fetch is always attached — its response-side recovery
      // must run even for a config with no extras or reasoning.
      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    // ===================================
    // Advanced sampling parameters
    // ===================================

    it('should pass minP via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        minP: 0.1,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            min_p: 0.1,
          }),
        })
      );
    });

    it('should pass topA via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        topA: 0.5,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            top_a: 0.5,
          }),
        })
      );
    });

    it('should pass seed via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        seed: 12345,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            seed: 12345,
          }),
        })
      );
    });

    // ===================================
    // Output control parameters
    // ===================================

    it('should pass logitBias via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        logitBias: { '1234': 50, '5678': -50 },
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            logit_bias: { '1234': 50, '5678': -50 },
          }),
        })
      );
    });

    it('should pass responseFormat via modelKwargs', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        responseFormat: { type: 'json_object' },
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelKwargs: expect.objectContaining({
            response_format: { type: 'json_object' },
          }),
        })
      );
    });

    // ===================================
    // Thinking level → OpenRouter reasoning translation
    // ===================================

    it.each([
      ['minimal', 'minimal'],
      ['low', 'low'],
      ['medium', 'medium'],
      ['high', 'high'],
      ['xhigh', 'xhigh'],
      ['max', 'max'],
    ] as const)('translates thinking=%s to reasoning.effort=%s', (thinking, effort) => {
      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key', thinking });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
        configuration?: { fetch?: unknown };
      };

      expect(callArgs?.modelKwargs?.reasoning).toEqual({ effort });

      // Custom fetch needed for response interception (LangChain drops reasoning from responses)
      expect(callArgs?.configuration?.fetch).toBeDefined();
    });

    it("translates thinking=off to OpenRouter's effort=none", () => {
      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key', thinking: 'off' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
      };

      expect(callArgs?.modelKwargs?.reasoning).toEqual({ effort: 'none' });
    });

    it('sends no reasoning object at all when the level is absent (provider default)', () => {
      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key', temperature: 0.7 });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
        configuration?: { fetch?: unknown };
      };

      expect(callArgs?.modelKwargs?.reasoning).toBeUndefined();
      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    it('never sends exclude — both providers default to returning the trace', () => {
      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key', thinking: 'high' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
      };

      expect(callArgs?.modelKwargs?.reasoning).not.toHaveProperty('exclude');
      expect(callArgs?.modelKwargs?.reasoning).not.toHaveProperty('enabled');
    });

    // ===================================
    // OpenRouter-specific parameters (via custom fetch)
    // ===================================

    it('should use custom fetch for a thinking config (needed for response interception)', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        thinking: 'medium',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
        configuration?: { fetch?: unknown };
      };

      // reasoning goes in modelKwargs AND custom fetch intercepts responses
      expect(callArgs?.modelKwargs?.reasoning).toEqual({ effort: 'medium' });
      expect(callArgs?.configuration?.fetch).toBeDefined();
    });

    it('should use custom fetch for transforms', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        transforms: ['middle-out'],
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { fetch?: unknown };
      };

      // transforms injected via custom fetch
      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    it('should use custom fetch for route', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        route: 'fallback',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { fetch?: unknown };
      };

      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    it('should use custom fetch for verbosity', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        verbosity: 'low',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { fetch?: unknown };
      };

      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    it('installs the custom fetch for a config with no extras or reasoning (the vision shape)', () => {
      // Vision calls (VisionProcessor.invokeVisionModel) carry only sampling knobs
      // (VisionTierParams), never routing extras or a reasoning config — the custom
      // fetch's response-side recovery must still run on this path.
      const config: ModelConfig = { modelName: 'test-model', apiKey: 'test-api-key' };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { fetch?: unknown };
      };

      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });

    // Prompt-caching gate: build the model, run its custom fetch against a
    // mocked transport, and read the body the fetch would send — the same
    // seam the production request takes.
    async function captureInjectedBody(config: ModelConfig): Promise<Record<string, unknown>> {
      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { fetch?: (url: string, init?: RequestInit) => Promise<Response> };
      };
      const fetchFn = callArgs?.configuration?.fetch;
      expect(fetchFn).toBeInstanceOf(Function);

      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ choices: [] }), { status: 200 }));

      await fetchFn!('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        body: JSON.stringify({
          model: config.modelName,
          messages: [
            { role: 'system', content: 'You are a helpful character.' },
            { role: 'user', content: 'Hello' },
          ],
        }),
      });

      const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
      return JSON.parse(init.body as string) as Record<string, unknown>;
    }

    // Conversation opt-in: injection needs the `promptCaching` flag AND the
    // anthropic-family id. A flagged config here is the shape
    // modelInvocation.ts builds for conversation turns; the no-flag configs
    // are the shape vision/system one-shot callers (VisionProcessor,
    // systemModelCall) build when they call createChatModel directly.
    it('marks the system message with a per-block cache_control (no root directive) for an anthropic id with the conversation opt-in flag', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-sonnet-4',
        apiKey: 'test-api-key',
        promptCaching: true,
      });
      const messages = parsed.messages as { content: { cache_control?: unknown }[] | string }[];
      expect((messages[0]?.content as { cache_control?: unknown }[])[0]?.cache_control).toEqual({
        type: 'ephemeral',
        ttl: '1h',
      });
      expect(parsed).not.toHaveProperty('cache_control');
      // Model id is sent verbatim
      expect(parsed.model).toBe('anthropic/claude-sonnet-4');
    });

    it('injects no cache_control for an anthropic id WITHOUT the flag (vision/system one-shot shape)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-sonnet-4',
        apiKey: 'test-api-key',
      });
      expect(JSON.stringify(parsed)).not.toContain('cache_control');
    });

    it('injects no cache_control for a non-anthropic id even with the flag (family gate still binds)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'openai/gpt-5.1',
        apiKey: 'test-api-key',
        promptCaching: true,
      });
      expect(JSON.stringify(parsed)).not.toContain('cache_control');
    });

    it('marks the system message for a mixed-case anthropic prefix with the flag (family check tolerates case, id sent verbatim)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'ANTHROPIC/claude-sonnet-4',
        apiKey: 'test-api-key',
        promptCaching: true,
      });
      const messages = parsed.messages as { content: { cache_control?: unknown }[] }[];
      expect(messages[0]?.content[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
      expect(parsed).not.toHaveProperty('cache_control');
      expect(parsed.model).toBe('ANTHROPIC/claude-sonnet-4');
    });

    it('threads a config sessionId through to the request-root session_id when the gate fires', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-sonnet-4',
        apiKey: 'test-api-key',
        promptCaching: true,
        sessionId: 'channel-123',
      });
      expect(parsed.session_id).toBe('channel-123');
    });

    it('injects no session_id when the config carries none even with the flag', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-sonnet-4',
        apiKey: 'test-api-key',
        promptCaching: true,
      });
      expect(parsed).not.toHaveProperty('session_id');
    });

    it('injects no session_id for a non-anthropic id even with flag + sessionId (gate binds both)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'openai/gpt-5.1',
        apiKey: 'test-api-key',
        promptCaching: true,
        sessionId: 'channel-123',
      });
      expect(parsed).not.toHaveProperty('session_id');
      expect(JSON.stringify(parsed)).not.toContain('cache_control');
    });

    it('injects no cache_control for a google family id even with the flag (family gate still binds)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'google/gemini-2.5-pro',
        apiKey: 'test-api-key',
        promptCaching: true,
      });
      expect(JSON.stringify(parsed)).not.toContain('cache_control');
    });

    // Provider routing: every OpenRouter chat call must carry a `provider`
    // object on the wire. These tests run the REAL createOpenRouterFetch with
    // only the global fetch mocked — the body read here is the body that
    // would reach OpenRouter.
    it('pins z-ai/glm-5.3-flash to the measured only-list on the wire (real fetch chain)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'z-ai/glm-5.3-flash',
        apiKey: 'test-api-key',
      });
      const provider = parsed.provider as Record<string, unknown>;
      expect(provider).toBeDefined();
      expect(provider.only).toEqual(
        expect.arrayContaining(['z-ai', 'fireworks', 'together', 'deepinfra'])
      );
      expect(provider.only).toEqual([...OPENROUTER_ROUTING.PINNED_MODELS['z-ai/glm-5.3-flash']]);
      expect(provider.allow_fallbacks).toBe(false);
      expect(provider.data_collection).toBe('deny');
      expect(provider.ignore).toBeUndefined();
    });

    it('omits the provider block entirely when skipProviderRouting is set, for a pinned id (real fetch chain)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'z-ai/glm-5.3-flash',
        apiKey: 'test-api-key',
        skipProviderRouting: true,
      });
      expect(parsed).not.toHaveProperty('provider');
    });

    it('omits provider but still injects the other tuning params when skipProviderRouting is set', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-haiku-4.5',
        apiKey: 'test-api-key',
        skipProviderRouting: true,
        transforms: ['middle-out'],
      });
      expect(parsed).not.toHaveProperty('provider');
      expect(parsed.transforms).toEqual(['middle-out']);
    });

    it('keeps the provider block when skipProviderRouting is explicitly false', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'z-ai/glm-5.3-flash',
        apiKey: 'test-api-key',
        skipProviderRouting: false,
      });
      expect(parsed.provider).toBeDefined();
    });

    it('sends the ignore shape (data_collection deny, no only-list) for an unpinned id (real fetch chain)', async () => {
      const parsed = await captureInjectedBody({
        modelName: 'anthropic/claude-haiku-4.5',
        apiKey: 'test-api-key',
      });
      const provider = parsed.provider as Record<string, unknown>;
      expect(provider).toBeDefined();
      expect(provider.ignore).toEqual(
        expect.arrayContaining(['minimax', 'atlas-cloud', 'novita', 'streamlake'])
      );
      expect(provider.ignore).toHaveLength(4);
      expect(provider.data_collection).toBe('deny');
      expect(provider.only).toBeUndefined();
      expect(provider.allow_fallbacks).toBeUndefined();
    });

    it('routes an absent config modelName by the RESOLVED fallback id, not the raw undefined', async () => {
      // The wire id for an absent modelName is the fallbackTextModel setting;
      // the routing must be a function of the id that ships. Registered here
      // so the assertion does not depend on the ambient default.
      registerSystemSettings({
        get: (key: string) => (key === 'fallbackTextModel' ? 'z-ai/glm-5.3-flash' : undefined),
      } as unknown as SystemSettingsService);
      try {
        const parsed = await captureInjectedBody({ apiKey: 'test-api-key' });
        const provider = parsed.provider as Record<string, unknown>;
        // The probe body cannot carry the resolved id (the harness stringifies
        // the raw config), so the pin firing on `{}` IS the assertion: routing
        // saw the fallback-resolved id, not the absent raw one.
        expect(provider.only).toBeDefined();
        expect(provider.allow_fallbacks).toBe(false);
        expect(provider.ignore).toBeUndefined();
      } finally {
        resetSystemSettingsRegistration();
      }
    });

    it('logs the routing SUMMARY for a pinned model, never the full only-list', () => {
      // The 'Creating model' debug line fires on every model build; a pinned
      // call's `provider.only` is ~30 entries, so the log summarizes it
      // (summarizeExtraParamsForLog) instead of repeating the list verbatim.
      createChatModel({ modelName: 'z-ai/glm-5.3-flash', apiKey: 'test-api-key' });

      const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>, string][];
      const last = debugCalls.filter(([, message]) => message === 'Creating model').at(-1);
      expect(last).toBeDefined();
      const fields = last?.[0];
      expect(fields).toBeDefined();
      const loggedProvider = (
        fields?.extraParams as { provider?: Record<string, unknown> } | undefined
      )?.provider;
      expect(loggedProvider).toBeDefined();
      expect(loggedProvider?.shape).toBe('only');
      expect(loggedProvider?.allowedHostCount).toBe(
        OPENROUTER_ROUTING.PINNED_MODELS['z-ai/glm-5.3-flash'].length
      );
      expect(loggedProvider?.allowFallbacks).toBe(false);
      expect(loggedProvider?.dataCollection).toBe('deny');
      // The full host list never reaches the log line.
      expect(loggedProvider).not.toHaveProperty('only');
    });

    it('the z.ai builder carries no provider routing anywhere (timing-only fetch, no routing key)', () => {
      const config: ModelConfig = {
        provider: AIProvider.ZaiCoding,
        modelName: 'z-ai/glm-5.3-flash',
        apiKey: 'zai-key',
      };
      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: Record<string, unknown>;
        modelName?: string;
      };
      // The z.ai route never gets the OpenRouter custom fetch — the only
      // injection path for a `provider` key on this codebase. It carries only
      // the base URL plus the timing-only fetch wrapper, which does not touch
      // the request.
      expect(callArgs?.configuration).toEqual({
        baseURL: 'https://api.z.ai/api/coding/paas/v4',
        fetch: expect.any(Function),
      });
      // Belt and suspenders: no routing shape anywhere in the constructor args.
      expect(JSON.stringify(callArgs)).not.toContain('data_collection');
      expect(JSON.stringify(callArgs)).not.toContain('"only"');
    });

    it('should pass all advanced parameters together', () => {
      const config: ModelConfig = {
        modelName: 'test-model',
        apiKey: 'test-api-key',
        // Advanced sampling
        minP: 0.1,
        topA: 0.5,
        seed: 42,
        // Output
        responseFormat: { type: 'text' },
        // Thinking level
        thinking: 'high',
        // OpenRouter
        transforms: ['middle-out'],
        route: 'fallback',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
        configuration?: { fetch?: unknown };
      };

      // Standard params in modelKwargs
      expect(callArgs?.modelKwargs).toEqual({
        min_p: 0.1,
        top_a: 0.5,
        seed: 42,
        response_format: { type: 'text' },
        reasoning: { effort: 'high' },
      });

      // OpenRouter-specific params (transforms, route) injected via custom fetch
      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });
  });

  // ===================================
  // Param filtering by route
  // ===================================

  describe('OpenRouter key selection (botPays)', () => {
    // The system key is mockConfigData.OPENROUTER_API_KEY. A paid model may use
    // it only when the caller states the bot pays (botPays), never by default.
    const SYSTEM_KEY = 'test-openrouter-key';
    const PAID_REFUSAL =
      'An API key is required for a paid OpenRouter model (the system key serves free models and bot-paid calls only)';

    beforeEach(() => {
      mockConfigData.OPENROUTER_API_KEY = SYSTEM_KEY;
    });

    it('a free model with no key takes the system key', () => {
      createChatModel({ modelName: 'gemma/other-model:free' });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: SYSTEM_KEY }));
    });

    it('the free router with no key takes the system key', () => {
      createChatModel({ modelName: FREE_ROUTER_MODEL });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: SYSTEM_KEY }));
    });

    it('a paid model with botPays and no key takes the system key', () => {
      createChatModel({ modelName: 'openai/gpt-4o', botPays: true });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: SYSTEM_KEY }));
    });

    it('a paid model with no key throws, and never builds a client on the system key', () => {
      expect(() => createChatModel({ modelName: 'openai/gpt-4o' })).toThrow(PAID_REFUSAL);
      expect(mockChatOpenAI).not.toHaveBeenCalled();
    });

    it('a paid model with an EMPTY key throws rather than taking the system key', () => {
      expect(() => createChatModel({ modelName: 'openai/gpt-4o', apiKey: '' })).toThrow(
        PAID_REFUSAL
      );
      expect(mockChatOpenAI).not.toHaveBeenCalled();
    });

    it('a paid model with its own key uses that key, never the system key', () => {
      createChatModel({ modelName: 'openai/gpt-4o', apiKey: 'user-key' });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'user-key' }));
      expect(mockChatOpenAI).not.toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: SYSTEM_KEY })
      );
    });

    it('a paid model with its own key ignores botPays and never uses the system key', () => {
      createChatModel({ modelName: 'openai/gpt-4o', apiKey: 'user-key', botPays: true });

      expect(mockChatOpenAI).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'user-key' }));
      expect(mockChatOpenAI).not.toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: SYSTEM_KEY })
      );
    });

    it('an allowed call with no system key still throws the existing missing-key error', () => {
      mockConfigData.OPENROUTER_API_KEY = undefined as unknown as string;
      try {
        expect(() => createChatModel({ modelName: 'gemma/other-model:free' })).toThrow(
          'OPENROUTER_API_KEY is required for AI generation'
        );
      } finally {
        mockConfigData.OPENROUTER_API_KEY = SYSTEM_KEY;
      }
    });
  });

  describe('param filtering by route', () => {
    it('passes every sampling param through on the OpenRouter route', () => {
      const config: ModelConfig = {
        modelName: 'anthropic/claude-sonnet-4.5',
        apiKey: 'test-api-key',
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        seed: 42,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.frequencyPenalty).toBe(0.5);
      expect(callArgs.presencePenalty).toBe(0.3);
      const kwargs = callArgs.modelKwargs as Record<string, unknown>;
      expect(kwargs.seed).toBe(42);
    });

    it('passes frequency/presence/seed/top_k through for glm-4.5-air on the OpenRouter route', () => {
      // A recorded OpenRouter probe showed the upstream accepts every one of
      // these params for glm-4.5-air; the retired per-model denylist would
      // have stripped all four.
      const config: ModelConfig = {
        modelName: 'z-ai/glm-4.5-air:free',
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        seed: 42,
        topK: 40,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.frequencyPenalty).toBe(0.5);
      expect(callArgs.presencePenalty).toBe(0.3);
      const kwargs = callArgs.modelKwargs as Record<string, unknown>;
      expect(kwargs.seed).toBe(42);
      expect(kwargs.top_k).toBe(40);
    });

    it('should apply provider-tier z.ai-direct filter to ALL models', () => {
      // Critical: when routing direct to z.ai, the strict supported-params list
      // applies regardless of which GLM variant. glm-4.7 via OpenRouter would
      // pass these params; glm-4.7 direct-to-z.ai would 400. The filter keys
      // on the provider, never on the model name.
      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        seed: 42,
        topK: 40,
        topP: 0.95,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.frequencyPenalty).toBeUndefined();
      expect(callArgs.presencePenalty).toBeUndefined();
      expect(callArgs.topP).toBe(0.95); // top_p is supported by z.ai
      const kwargs = callArgs.modelKwargs as Record<string, unknown> | undefined;
      expect(kwargs?.seed).toBeUndefined();
      expect(kwargs?.top_k).toBeUndefined();
    });

    it('should NOT apply z.ai-direct filter when route is OpenRouter (even for glm-4.7)', () => {
      // Inverse of the previous test: same model name routed via OpenRouter
      // does NOT get the strict z.ai-tier filter — OpenRouter normalizes
      // params, and the OpenRouter route gets no param filter at all.
      const config: ModelConfig = {
        modelName: 'z-ai/glm-4.7',
        apiKey: 'test-api-key',
        // provider not set → uses env-level default (openrouter in this test)
        seed: 42,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      const kwargs = callArgs.modelKwargs as Record<string, unknown>;
      expect(kwargs.seed).toBe(42); // Preserved through OpenRouter
    });
  });

  // ===================================
  // maxTokens Scaling for Reasoning Models
  // ===================================

  describe('maxTokens scaling for reasoning models', () => {
    it('should use user-configured maxTokens when explicitly set (user override wins)', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        maxTokens: 8000,
        thinking: 'high',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(8000); // User override, not scaled
    });

    it('should scale maxTokens for reasoning models with medium effort', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        thinking: 'medium',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(16384); // Scaled for medium
    });

    it('should scale maxTokens for reasoning models with high effort', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'kimi/kimi-k2-thinking',
        apiKey: 'test-api-key',
        thinking: 'high',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(32768); // Scaled for high effort
    });

    it('should scale maxTokens for reasoning models with xhigh effort', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'kimi/kimi-k2-thinking',
        apiKey: 'test-api-key',
        thinking: 'xhigh',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(49152); // Between high (32768) and max (65536)
    });

    it('should scale maxTokens for reasoning models with low effort', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'openai/o1-preview',
        apiKey: 'test-api-key',
        thinking: 'low',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(8192); // Scaled for low effort
    });

    it('should fall back to AI_DEFAULTS.MAX_TOKENS for standard models even with reasoning config', () => {
      mockIsReasoningModel.mockReturnValue(false); // Standard model

      const config: ModelConfig = {
        modelName: 'anthropic/claude-sonnet-4.5',
        apiKey: 'test-api-key',
        thinking: 'high',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(4096); // Capped to AI_DEFAULTS.MAX_TOKENS
    });

    it('should apply default reasoning maxTokens cap (16384) for reasoning models without effort config', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        // No thinking level set
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(16384); // Default reasoning cap (medium)
    });

    it('should pass maxTokens: 4096 when maxTokens and thinking are both omitted', () => {
      mockIsReasoningModel.mockReturnValue(false);

      const config: ModelConfig = {
        modelName: 'openrouter/auto',
        apiKey: 'test-api-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(4096);
    });

    it('should scale maxTokens when supportsReasoning is true even if isReasoningModel returns false', () => {
      mockIsReasoningModel.mockReturnValue(false);
      const modelName = 'z-ai/glm-5.3-flash';

      expect(getEffectiveMaxTokens(modelName, undefined, 'medium', true)).toBe(16384);

      createChatModel({
        modelName,
        apiKey: 'test-api-key',
        thinking: 'medium',
        supportsReasoning: true,
      });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(16384);
    });

    it('should apply the default reasoning cap (16384) when thinking is unset, the name regex misses, and supportsReasoning is true', () => {
      mockIsReasoningModel.mockReturnValue(false);
      const modelName = 'z-ai/glm-5.3-flash';

      expect(getEffectiveMaxTokens(modelName, undefined, undefined, true)).toBe(16384);
      // Same model without the capability answer stays on the non-reasoning cap.
      expect(getEffectiveMaxTokens(modelName, undefined, undefined, undefined)).toBe(4096);
    });

    it('should fall back to AI_DEFAULTS.MAX_TOKENS when supportsReasoning is false even if isReasoningModel returns true', () => {
      mockIsReasoningModel.mockReturnValue(true);
      const modelName = 'deepseek/deepseek-r1';

      expect(getEffectiveMaxTokens(modelName, undefined, 'high', false)).toBe(4096);
      expect(getEffectiveMaxTokens(modelName, undefined, undefined, false)).toBe(4096);

      createChatModel({
        modelName,
        apiKey: 'test-api-key',
        thinking: 'high',
        supportsReasoning: false,
      });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(4096);
    });

    it('lets the catalog explicit supportsReasoning=false beat a name-regex match (precedence pin)', () => {
      // The regex says reasoning; the catalog says it cannot. The catalog's explicit
      // `false` wins — the same precedence as the reasoning-param strip
      // (`supportsReasoning === false` branch in buildModelKwargs).
      mockIsReasoningModel.mockReturnValue(true);
      const modelName = 'deepseek/deepseek-r1';

      expect(resolvesAsReasoningModel(modelName, false)).toBe(false);
      expect(getEffectiveMaxTokens(modelName, undefined, 'high', false)).toBe(4096);
      // Control: with no catalog answer the same name resolves as reasoning and scales.
      expect(resolvesAsReasoningModel(modelName, undefined)).toBe(true);
      expect(getEffectiveMaxTokens(modelName, undefined, 'high', undefined)).toBe(32768);
    });

    it('should use the standard limit when thinking is off', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        thinking: 'off',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(4096); // Standard limit for 'off'
    });

    it('should scale maxTokens for the max level', () => {
      mockIsReasoningModel.mockReturnValue(true);

      const config: ModelConfig = {
        modelName: 'openai/o1',
        apiKey: 'test-api-key',
        thinking: 'max',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as { maxTokens?: number };
      expect(callArgs?.maxTokens).toBe(65536); // Maximum for the max level
    });
  });

  // ===================================
  // Reasoning capability gate
  // ===================================

  describe('reasoning capability gate', () => {
    it('should skip reasoning params when supportsReasoning is false', () => {
      const config: ModelConfig = {
        modelName: 'meta-llama/llama-3-70b',
        apiKey: 'test-api-key',
        thinking: 'high',
        supportsReasoning: false,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
      };
      // reasoning should NOT be in modelKwargs
      expect(callArgs?.modelKwargs?.reasoning).toBeUndefined();
    });

    it('should pass reasoning params when supportsReasoning is true', () => {
      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        thinking: 'high',
        supportsReasoning: true,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
      };
      expect(callArgs?.modelKwargs?.reasoning).toEqual({ effort: 'high' });
    });

    it('should pass reasoning params when supportsReasoning is undefined (backward compat)', () => {
      const config: ModelConfig = {
        modelName: 'deepseek/deepseek-r1',
        apiKey: 'test-api-key',
        thinking: 'medium',
        // supportsReasoning not set
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
      };
      expect(callArgs?.modelKwargs?.reasoning).toEqual({ effort: 'medium' });
    });

    it('still installs the custom fetch when reasoning is gated out', () => {
      const config: ModelConfig = {
        modelName: 'meta-llama/llama-3-70b',
        apiKey: 'test-api-key',
        thinking: 'high',
        supportsReasoning: false,
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        modelKwargs?: Record<string, unknown>;
        configuration?: { fetch?: unknown };
      };
      // Reasoning is gated out of modelKwargs, but the fetch is installed
      // regardless — its response-side recovery is unconditional.
      expect(callArgs?.modelKwargs?.reasoning).toBeUndefined();
      expect(callArgs?.configuration?.fetch).toBeInstanceOf(Function);
    });
  });

  // ===================================
  // App attribution headers
  // ===================================

  describe('app attribution headers', () => {
    it('should pass ASCII app title as X-Title header', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'MyBot';

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toEqual({ 'X-Title': 'MyBot' });
    });

    it('appends appTitleSuffix so background workloads attribute as a distinct app', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'MyBot';

      createChatModel({
        modelName: 'test-model',
        apiKey: 'test-api-key',
        appTitleSuffix: 'Extraction',
      });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toEqual({ 'X-Title': 'MyBot Extraction' });
    });

    it('should strip non-Latin characters from X-Title header', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'צורות Bot';

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toEqual({ 'X-Title': 'Bot' });
    });

    it('should omit headers when title is entirely non-ASCII and no URL', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'צורות';

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toBeUndefined();
    });

    it('should not set headers when both config values are undefined', () => {
      mockConfigData.OPENROUTER_APP_TITLE = undefined;
      mockConfigData.OPENROUTER_APP_URL = undefined;

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toBeUndefined();
    });

    it('should set HTTP-Referer header when OPENROUTER_APP_URL is set', () => {
      mockConfigData.OPENROUTER_APP_URL = 'https://myapp.example.com';

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toEqual({
        'HTTP-Referer': 'https://myapp.example.com',
      });
    });

    it('should set both headers when both config values are set', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'MyBot';
      mockConfigData.OPENROUTER_APP_URL = 'https://myapp.example.com';

      createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' });

      const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
        configuration?: { defaultHeaders?: Record<string, string> };
      };
      expect(callArgs?.configuration?.defaultHeaders).toEqual({
        'HTTP-Referer': 'https://myapp.example.com',
        'X-Title': 'MyBot',
      });
    });
  });

  // ===================================
  // Unsupported provider guard
  // ===================================

  describe('unsupported provider guard', () => {
    it('should throw when AI_PROVIDER is set to ElevenLabs (voice-only provider)', () => {
      mockConfigData.AI_PROVIDER = 'elevenlabs';

      expect(() => createChatModel({ modelName: 'test-model', apiKey: 'test-api-key' })).toThrow(
        'ElevenLabs is a voice provider, not an LLM provider'
      );
    });
  });

  // ===================================
  // ZaiCoding provider branch
  // ===================================

  describe('ZaiCoding provider', () => {
    it('should use the z.ai coding-plan baseURL when provider is zai-coding', () => {
      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-user-key',
        temperature: 0.7,
      };

      createChatModel(config);

      expect(mockChatOpenAI).toHaveBeenCalledWith(
        expect.objectContaining({
          modelName: 'glm-4.7',
          apiKey: 'zai-user-key',
          temperature: 0.7,
          // SDK-internal retries off here too — retries belong to the ladder.
          maxRetries: 0,
          configuration: expect.objectContaining({
            baseURL: 'https://api.z.ai/api/coding/paas/v4',
          }),
        })
      );
    });

    it('should override env-level AI_PROVIDER with per-request provider field', () => {
      // Env-level AI_PROVIDER is openrouter (default), but ModelConfig.provider
      // overrides it for this request. Required so a single-process worker can
      // route different requests to different providers.
      mockConfigData.AI_PROVIDER = 'openrouter';

      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      const configuration = callArgs.configuration as Record<string, unknown>;
      expect(configuration.baseURL).toBe('https://api.z.ai/api/coding/paas/v4');
    });

    it('should throw when zai-coding has no apiKey (no system fallback)', () => {
      // Critical: z.ai has no system-level fallback key. Callers wanting
      // OpenRouter fallthrough on missing z.ai key must do that resolution
      // BEFORE createChatModel (PR 2: ProviderRouter).
      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        // No apiKey
      };

      expect(() => createChatModel(config)).toThrow(/z\.ai coding plan API key is required/);
    });

    it('strips the OpenRouter z-ai/ prefix before constructing the z.ai client', () => {
      // z.ai-direct takes bare model ids; a `z-ai/`-prefixed slug (the form a
      // stamped config or an OpenRouter-shaped id carries) 400s upstream with
      // code 1214 "modelCode: does not exist".
      const config: ModelConfig = {
        modelName: 'z-ai/glm-5.3-flash',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.modelName).toBe('glm-5.3-flash');
    });

    it('gives z.ai-direct models only the timing fetch (no cache_control path at all)', () => {
      // The z.ai-direct client builds its own ChatOpenAI with the body-timing
      // fetch only, which never rewrites the request, so param injection —
      // cache_control included — never runs on that route regardless of model id.
      const config: ModelConfig = {
        modelName: 'z-ai/glm-5.3-flash',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as {
        configuration?: { baseURL?: string; fetch?: unknown };
      };
      expect(callArgs.configuration?.baseURL).toBe('https://api.z.ai/api/coding/paas/v4');
      expect(callArgs.configuration?.fetch).toBeInstanceOf(Function);
    });

    it('strips a mixed-case prefix and preserves the casing of the id tail', () => {
      // Pins the "slice comes off the ORIGINAL" claim in buildZaiCodingModel's
      // comment: detection is case-insensitive, the surviving tail is not.
      const config: ModelConfig = {
        modelName: 'Z-AI/GLM-5.3-Flash',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.modelName).toBe('GLM-5.3-Flash');
    });

    it('passes a bare z.ai model id through unchanged', () => {
      const config: ModelConfig = {
        modelName: 'glm-5.3-flash',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.modelName).toBe('glm-5.3-flash');
    });

    it('should not include OpenRouter app-attribution headers on z.ai routes', () => {
      mockConfigData.OPENROUTER_APP_TITLE = 'TzurotBot';
      mockConfigData.OPENROUTER_APP_URL = 'https://tzurot.example.com';

      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      const configuration = callArgs.configuration as Record<string, unknown>;
      expect(configuration.defaultHeaders).toBeUndefined();
    });

    it('returns expectsRawResponse: false for the ZaiCoding route (suppresses the OpenRouter raw-response warning)', () => {
      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      const result = createChatModel(config);

      expect(result.expectsRawResponse).toBe(false);
    });

    it('does NOT set __includeRawResponse on the ZaiCoding client, so expectsRawResponse: false is not a lie', () => {
      // The two assertions here are the pair that must stay in sync: the flag
      // above claims this builder never asks for a raw response, and several
      // comments (on ChatModelResult and in the extractor) repeat that claim.
      // Nothing else pins the absence — adding __includeRawResponse here
      // without flipping the flag would leave every one of those comments
      // false while the suite stayed green. The OpenRouter arm has the mirror
      // assertion above.
      const config: ModelConfig = {
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
      };

      const result = createChatModel(config);

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.__includeRawResponse).toBeUndefined();
      expect(result.expectsRawResponse).toBe(false);
    });
  });

  // ===================================
  // z.ai thinking translation
  // ===================================

  describe('z.ai thinking translation', () => {
    const zaiConfig = (overrides: Partial<ModelConfig> = {}): ModelConfig => ({
      modelName: 'glm-4.7',
      provider: AIProvider.ZaiCoding,
      apiKey: 'zai-key',
      ...overrides,
    });

    const kwargsFromLastCall = (): Record<string, unknown> | undefined => {
      const callArgs = mockChatOpenAI.mock.calls.at(-1)?.[0] as
        { modelKwargs?: Record<string, unknown> } | undefined;
      return callArgs?.modelKwargs;
    };

    it.each(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)(
      'sends z.ai enabled thinking + reasoning_effort=%s',
      thinking => {
        createChatModel(zaiConfig({ thinking }));

        expect(kwargsFromLastCall()).toEqual({
          thinking: { type: 'enabled' },
          reasoning_effort: thinking,
        });
      }
    );

    it('sends z.ai disabled thinking for off, with no effort', () => {
      createChatModel(zaiConfig({ thinking: 'off' }));

      expect(kwargsFromLastCall()).toEqual({ thinking: { type: 'disabled' } });
    });

    it('sends no thinking params at all when the level is absent', () => {
      createChatModel(zaiConfig());

      expect(kwargsFromLastCall()).toBeUndefined();
    });

    it('honors the supportsReasoning=false gate on the z.ai route too', () => {
      createChatModel(zaiConfig({ thinking: 'high', supportsReasoning: false }));

      expect(kwargsFromLastCall()).toBeUndefined();
    });

    // Regression pin for the false-advertising bug: the z.ai route used to be
    // handed OpenRouter's `reasoning` object, which z.ai accepts and silently
    // ignores — so a configured level ran at the provider default with no error.
    it.each([...THINKING_LEVELS, undefined])(
      'never sends a reasoning key to z.ai (level=%s)',
      thinking => {
        createChatModel(zaiConfig({ thinking }));

        expect(kwargsFromLastCall() ?? {}).not.toHaveProperty('reasoning');
      }
    );

    it('still sends OpenRouter the reasoning object for the same level', () => {
      // The inverse half: translation is provider-aware, not a blanket rename.
      createChatModel({ modelName: 'glm-4.7', apiKey: 'test-api-key', thinking: 'high' });

      expect(kwargsFromLastCall()?.reasoning).toEqual({ effort: 'high' });
    });
  });

  // ===================================
  // z.ai param allowlist
  // ===================================

  describe('z.ai param allowlist', () => {
    it('drops a modelKwargs param that is absent from the allowlist', () => {
      // logit_bias is outside z.ai's supported set, so the allowlist strips it
      // — the allow-mode arm of the filter, exercised via a real schema param.
      createChatModel({
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
        logitBias: { '123': 50 },
      });

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.modelKwargs).toBeUndefined();
    });

    it('keeps allowlisted modelKwargs params', () => {
      createChatModel({
        modelName: 'glm-4.7',
        provider: AIProvider.ZaiCoding,
        apiKey: 'zai-key',
        responseFormat: { type: 'text' },
      });

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      expect(callArgs.modelKwargs).toEqual({ response_format: { type: 'text' } });
    });

    it('lets the OpenRouter route keep reasoning', () => {
      // An allowlist applied to the OpenRouter route would strip the
      // reasoning object entirely; this pins that the route gets no filter.
      createChatModel({
        modelName: 'z-ai/glm-4.7',
        apiKey: 'test-api-key',
        thinking: 'high',
      });

      const callArgs = mockChatOpenAI.mock.calls[0][0] as Record<string, unknown>;
      const kwargs = callArgs.modelKwargs as Record<string, unknown>;
      expect(kwargs.reasoning).toEqual({ effort: 'high' });
    });
  });

  // ===================================
  // Schema ↔ z.ai disposition parity
  // ===================================

  describe('z.ai param disposition parity', () => {
    // Object.keys erases the map's `keyof AdvancedParams` key type; restore it
    // so the disposition lookups below stay index-safe under noImplicitAny.
    const dispositionKeys = Object.keys(ZAI_PARAM_DISPOSITIONS) as (keyof AdvancedParams)[];

    it('declares a z.ai disposition for exactly the schema keys', () => {
      // Both directions: a new AdvancedParamsSchema key fails here until its
      // z.ai disposition is declared, and a stale declaration fails too.
      expect(Object.keys(ZAI_PARAM_DISPOSITIONS).sort()).toEqual(
        Object.keys(AdvancedParamsSchema.shape).sort()
      );
    });

    it('keeps every sent param in the allowlist', () => {
      const sent = dispositionKeys.filter(key => ZAI_PARAM_DISPOSITIONS[key] === 'sent');
      expect(sent.length).toBeGreaterThan(0);
      for (const key of sent) {
        expect(isZaiSupportedParam(key)).toBe(true);
      }
    });

    it('keeps every dropped param out of the allowlist', () => {
      const dropped = dispositionKeys.filter(key => ZAI_PARAM_DISPOSITIONS[key] === 'dropped');
      expect(dropped.length).toBeGreaterThan(0);
      for (const key of dropped) {
        expect(isZaiSupportedParam(key)).toBe(false);
      }
    });

    it('translates exactly the thinking level', () => {
      // `thinking` is the only translated key. Note the schema key and z.ai's
      // wire `thinking` object are different things that share a spelling —
      // this map is keyed by SCHEMA key.
      const translated = dispositionKeys.filter(
        key => ZAI_PARAM_DISPOSITIONS[key] === 'translated'
      );
      expect(translated).toEqual(['thinking']);
    });
  });
});
