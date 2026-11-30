/**
 * Provider-routing opt-out — WIRING / seam test.
 *
 * The unit suites around the opt-out each mock the next seam (`getModel`,
 * `createChatModel`), so none proves that the flag actually changes what goes
 * on the wire. This file runs the REAL chain and mocks only the network and the
 * Redis-ish boundary:
 *
 *   invokeModelAndClean -> LLMInvoker.getModel -> createChatModel ->
 *     OpenRouterFetch -> (stubbed global fetch: the captured request BODY)
 *
 *   describeImage -> invokeVisionModelForDescribe -> createChatModel ->
 *     OpenRouterFetch -> (stubbed global fetch)
 *
 * External stubs ONLY: `globalThis.fetch`, `../redis.js`, the image byte
 * download, and the logger (to read the injection log line).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { CONTENT_TYPES } from '@tzurot/common-types/constants/media';
import { resolveOpenRouterProviderRouting } from '@tzurot/common-types/utils/openrouterRoutingResolver';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { LLMInvoker } from './LLMInvoker.js';
import { invokeModelAndClean, type ModelInvocationDeps } from './modelInvocation.js';
import { describeImage } from './multimodal/VisionProcessor.js';
import type { PromptBuilder } from './PromptBuilder.js';
import type { ResponsePostProcessor } from './ResponsePostProcessor.js';
import type { ConversationInputProcessor } from './ConversationInputProcessor.js';
import type { ConversationContext, ModelInvocationOptions } from './ConversationalRAGTypes.js';

const { mockLoggerInfo } = vi.hoisted(() => ({ mockLoggerInfo: vi.fn() }));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: mockLoggerInfo,
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// EXTERNAL BOUNDARY: redis (caches, capability probes, vision caches).
vi.mock('../redis.js', () => ({
  checkModelReasoningSupport: vi.fn().mockResolvedValue(false),
  checkModelVisionSupport: vi.fn().mockResolvedValue(false),
  rateLimitCache: {
    isRateLimited: vi.fn().mockResolvedValue({ limited: false }),
    markRateLimited: vi.fn().mockResolvedValue(undefined),
  },
  creditExhaustionCache: {
    isCreditExhausted: vi.fn().mockResolvedValue(false),
    markCreditExhausted: vi.fn().mockResolvedValue(undefined),
  },
  keyInvalidCache: {
    isKeyInvalid: vi.fn().mockResolvedValue(false),
    markKeyInvalid: vi.fn().mockResolvedValue(undefined),
  },
  zaiFreeTierFailureReactor: vi.fn().mockResolvedValue(undefined),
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
}));

// EXTERNAL BOUNDARY: image bytes. Failing it makes describeImage hand the
// provider the original URL, which keeps the test hermetic.
vi.mock('../utils/imageToDataUrl.js', () => ({
  downloadImageToDataUrl: vi.fn().mockRejectedValue(new Error('no network in test')),
}));

const CHAT_MODEL = 'anthropic/claude-sonnet-4.5';
const VISION_MODEL = 'qwen/qwen3.5-397b-a17b';

const personality: LoadedPersonality = {
  id: 'personality-1',
  slug: 'test-bot',
  ownerId: 'owner-uuid',
  name: 'TestBot',
  displayName: 'Test Bot',
  systemPrompt: 'You are a test bot',
  characterInfo: 'Test character',
  personalityTraits: 'Helpful',
  model: CHAT_MODEL,
  provider: 'openrouter',
  temperature: 0.7,
  maxTokens: 2000,
  contextWindowTokens: 8000,
  voiceEnabled: false,
};

const context: ConversationContext = {
  userId: 'user-1',
  channelId: 'channel-1',
  serverId: 'server-1',
  requestId: 'req-1',
};

const attachment: AttachmentMetadata = {
  id: 'attach-seam-1',
  url: 'https://cdn.discordapp.com/seam-image.png',
  name: 'seam-image.png',
  contentType: CONTENT_TYPES.IMAGE_PNG,
  size: 1024,
};

/** A minimal valid OpenAI-style chat completion body. */
function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'cmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'stub-model',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'A perfectly adequate stubbed reply.' },
        },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('provider routing opt-out (wiring / seam test)', () => {
  let originalFetch: typeof globalThis.fetch;
  let capturedBodies: Record<string, unknown>[];
  let deps: ModelInvocationDeps;

  beforeEach(() => {
    vi.clearAllMocks();
    originalFetch = globalThis.fetch;
    capturedBodies = [];
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return completionResponse();
    }) as unknown as typeof globalThis.fetch;

    registerSystemSettings({
      getAll: () => ({ ...SYSTEM_SETTINGS_FALLBACKS }),
    } as unknown as SystemSettingsService);

    deps = {
      promptBuilder: { countTokens: vi.fn().mockReturnValue(10) } as unknown as PromptBuilder,
      llmInvoker: new LLMInvoker(),
      responsePostProcessor: {
        processResponse: vi.fn().mockReturnValue({
          cleanedContent: 'cleaned output',
          thinkingContent: null,
          wasDeduplicated: false,
          onlyThinkingProduced: false,
        }),
      } as unknown as ResponsePostProcessor,
      inputProcessor: {
        resolveUserName: vi.fn().mockReturnValue('Some User'),
      } as unknown as ConversationInputProcessor,
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    resetSystemSettingsRegistration();
  });

  function conversationOpts(
    overrides: Partial<ModelInvocationOptions> & { model?: string }
  ): ModelInvocationOptions {
    const { model, ...rest } = overrides;
    return {
      personality: { ...personality, model: model ?? personality.model },
      systemPrompt: new SystemMessage('system prompt text'),
      currentMessage: new HumanMessage('the current turn'),
      historyMessages: [new HumanMessage('older turn')],
      userMessage: 'the current turn',
      realMessagesEnabled: false,
      context,
      userApiKey: 'sk-or-user-key',
      providerRoutingOptOut: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
      ...rest,
    };
  }

  describe('conversation path (invokeModelAndClean)', () => {
    it('(a) user key + opt-out + OpenRouter: the request body carries NO provider block', async () => {
      await invokeModelAndClean(deps, conversationOpts({ providerRoutingOptOut: true }));

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).not.toHaveProperty('provider');
    });

    it('(b) user key + opt-out OFF: provider deep-equals the resolved routing', async () => {
      await invokeModelAndClean(deps, conversationOpts({ providerRoutingOptOut: false }));

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.provider).toEqual(resolveOpenRouterProviderRouting(CHAT_MODEL));
    });

    it('(c) system key + opt-out flag ON: provider is still present and equal', async () => {
      await invokeModelAndClean(
        deps,
        conversationOpts({
          providerRoutingOptOut: true,
          keyProvenance: 'system',
          effectiveTier: 'free',
        })
      );

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.provider).toEqual(resolveOpenRouterProviderRouting(CHAT_MODEL));
    });
  });

  describe('vision path (describeImage)', () => {
    const visionPersonality: LoadedPersonality = { ...personality, visionModel: VISION_MODEL };

    it('(d) user key + opt-out + OpenRouter: the request body carries NO provider block', async () => {
      await describeImage(attachment, visionPersonality, false, 'sk-or-user-key', {
        model: VISION_MODEL,
        provider: AIProvider.OpenRouter,
        keyProvenance: 'user',
        providerRoutingOptOut: true,
        skipCache: true,
        skipNegativeCache: true,
        throwOnFailure: true,
      });

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).not.toHaveProperty('provider');
    });

    it('(e) system key + opt-out flag ON: provider is still present and equal', async () => {
      await describeImage(attachment, visionPersonality, false, 'sk-or-system-key', {
        model: VISION_MODEL,
        provider: AIProvider.OpenRouter,
        keyProvenance: 'system',
        providerRoutingOptOut: true,
        skipCache: true,
        skipNegativeCache: true,
        throwOnFailure: true,
      });

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]?.provider).toEqual(resolveOpenRouterProviderRouting(VISION_MODEL));
    });
  });

  describe('injection log line with the routing block absent', () => {
    it('still injects tuning params and summarizes the missing provider as shape none', async () => {
      const invoker = new LLMInvoker();
      const { model, modelName } = invoker.getModel({
        modelName: CHAT_MODEL,
        apiKey: 'sk-or-user-key',
        provider: AIProvider.OpenRouter,
        skipProviderRouting: true,
        verbosity: 'low',
      });
      await invoker.invokeWithRetry({
        model,
        messages: [new HumanMessage('hello')],
        modelName,
        cacheKeyId: 'user:user-1',
        provider: AIProvider.OpenRouter,
      });

      expect(capturedBodies).toHaveLength(1);
      expect(capturedBodies[0]).not.toHaveProperty('provider');
      expect(capturedBodies[0]?.verbosity).toBe('low');

      const injectionCall = mockLoggerInfo.mock.calls.find(
        ([, message]) => message === 'Custom fetch injecting OpenRouter params'
      );
      expect(injectionCall).toBeDefined();
      const fields = injectionCall?.[0] as {
        injectedParams: {
          verbosity?: string;
          provider: { shape: string; allowedHostCount: number };
        };
      };
      expect(fields.injectedParams.verbosity).toBe('low');
      expect(fields.injectedParams.provider).toMatchObject({ shape: 'none', allowedHostCount: 0 });
    });
  });
});
