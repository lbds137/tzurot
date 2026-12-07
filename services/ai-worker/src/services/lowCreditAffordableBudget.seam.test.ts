/**
 * Seam test: low-credit OpenRouter 402 → affordable-budget retry / credit-exhaustion
 * demotion → Turn-1 free-default rescue via `runWithQuotaFallback`.
 *
 * Runs the REAL chain end-to-end:
 *   runWithQuotaFallback → invokeModelAndClean → LLMInvoker → createChatModel →
 *   parseApiError / resolveApiErrorInfo → selectQuotaFallbackTarget
 *
 * Only external boundaries are mocked:
 * - `@langchain/openai` `ChatOpenAI` (records constructor `maxTokens` + controls `.invoke`)
 * - `../redis.js` (spies on `creditExhaustionCache.markCreditExhausted`)
 * - logger + system settings registration
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AIMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { SYSTEM_SETTINGS_FALLBACKS } from '@tzurot/common-types/schemas/api/systemSettingsRegistry';
import {
  registerSystemSettings,
  resetSystemSettingsRegistration,
  type SystemSettingsService,
} from '@tzurot/common-types/services/SystemSettingsService';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type {
  GenerateAttemptOpts,
  GenerateAttemptResult,
} from '../jobs/handlers/pipeline/steps/autoPromotionFallback.js';
import {
  runWithQuotaFallback,
  type QuotaFallbackDeps,
} from '../jobs/handlers/pipeline/steps/quotaFallbackRunner.js';
import { LLMInvoker } from './LLMInvoker.js';
import { invokeModelAndClean, type ModelInvocationDeps } from './modelInvocation.js';
import type { PromptBuilder } from './PromptBuilder.js';
import type { ResponsePostProcessor } from './ResponsePostProcessor.js';
import type { ConversationInputProcessor } from './ConversationInputProcessor.js';
import type { ConversationContext } from './ConversationalRAGTypes.js';

const { mockModelInvoke, constructedChatOpenAIArgs, mockMarkCreditExhausted } = vi.hoisted(() => ({
  mockModelInvoke: vi.fn(),
  constructedChatOpenAIArgs: [] as Record<string, unknown>[],
  mockMarkCreditExhausted: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@langchain/openai', () => ({
  ChatOpenAI: class MockChatOpenAI {
    constructor(fields: Record<string, unknown>) {
      constructedChatOpenAIArgs.push(fields);
    }
    invoke = mockModelInvoke;
    generate = async (messageSets: unknown[], options?: unknown) => {
      const message = await mockModelInvoke(messageSets[0], options);
      return { generations: [[{ message }]] };
    };
  },
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  const noopLogger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  };
  return { ...actual, createLogger: () => noopLogger };
});

vi.mock('../redis.js', () => ({
  checkModelReasoningSupport: vi.fn().mockResolvedValue(false),
  rateLimitCache: {
    isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
    markRateLimited: vi.fn().mockResolvedValue(undefined),
  },
  creditExhaustionCache: {
    isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
    markCreditExhausted: mockMarkCreditExhausted,
  },
  keyInvalidCache: {
    isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
    markKeyInvalid: vi.fn().mockResolvedValue(undefined),
  },
}));

const PRIMARY_MODEL = 'anthropic/claude-sonnet-4.5';
const FREE_DEFAULT_MODEL = 'openrouter/free';

function makePersonality(overrides?: Partial<LoadedPersonality>): LoadedPersonality {
  return {
    id: 'personality-1',
    slug: 'test-bot',
    ownerId: 'owner-uuid',
    name: 'TestBot',
    displayName: 'Test Bot',
    systemPrompt: 'You are a test bot',
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    model: PRIMARY_MODEL,
    provider: AIProvider.OpenRouter,
    temperature: 0.7,
    maxTokens: undefined,
    contextWindowTokens: 131072,
    voiceEnabled: false,
    ...overrides,
  };
}

function makeInvocationDeps(llmInvoker: LLMInvoker): ModelInvocationDeps {
  return {
    promptBuilder: {
      countTokens: vi.fn().mockReturnValue(10),
    } as unknown as PromptBuilder,
    llmInvoker,
    responsePostProcessor: {
      processResponse: vi.fn((raw: string) => ({
        cleanedContent: raw,
        thinkingContent: null,
        wasDeduplicated: false,
        onlyThinkingProduced: false,
      })),
    } as unknown as ResponsePostProcessor,
    inputProcessor: {
      resolveUserName: vi.fn().mockReturnValue('Lila'),
    } as unknown as ConversationInputProcessor,
  };
}

function makeQuotaFallbackDeps(): QuotaFallbackDeps {
  return {
    configResolver: {
      getFreeDefaultConfig: vi.fn().mockResolvedValue({
        model: FREE_DEFAULT_MODEL,
        provider: AIProvider.OpenRouter,
      }),
      getGlobalDefaultConfig: vi.fn().mockResolvedValue({
        model: 'openai/gpt-5',
        provider: AIProvider.OpenRouter,
      }),
    } as unknown as QuotaFallbackDeps['configResolver'],
    caches: {
      creditExhaustion: {
        isCreditExhausted: vi.fn().mockResolvedValue({ exhausted: false }),
      } as unknown as QuotaFallbackDeps['caches']['creditExhaustion'],
      keyInvalid: {
        isKeyInvalid: vi.fn().mockResolvedValue({ invalid: false }),
      } as unknown as QuotaFallbackDeps['caches']['keyInvalid'],
      rateLimit: {
        isRateLimited: vi.fn().mockResolvedValue({ rateLimited: false }),
      } as unknown as QuotaFallbackDeps['caches']['rateLimit'],
    },
    resolveSystemKey: vi.fn().mockResolvedValue('test-system-openrouter-key'),
    resolveUserOpenRouterKey: vi.fn().mockResolvedValue('test-user-byok-key'),
  };
}

function makeAttemptRunner(invocationDeps: ModelInvocationDeps) {
  return async (attemptOpts: GenerateAttemptOpts): Promise<GenerateAttemptResult> => {
    const context: ConversationContext = {
      userId: attemptOpts.conversationContext.userId,
      channelId: 'channel-1',
      serverId: 'server-1',
      requestId: 'req-1',
    };
    const result = await invokeModelAndClean(invocationDeps, {
      personality: attemptOpts.personality,
      systemPrompt: new SystemMessage('You are TestBot'),
      currentMessage: new HumanMessage('hello'),
      historyMessages: [],
      userMessage: 'hello',
      realMessagesEnabled: false,
      context,
      userApiKey: attemptOpts.apiKey,
      keyProvenance: attemptOpts.keyProvenance,
      effectiveTier: attemptOpts.effectiveTier,
      providerRoutingOptOut: attemptOpts.providerRoutingOptOut,
    });
    return {
      response: { content: result.cleanedContent, modelUsed: result.modelName },
      duplicateRetries: 0,
      emptyRetries: 0,
      echoRetries: 0,
      leakedThinkingRetries: 0,
      effectiveProviderUsed: AIProvider.OpenRouter,
      effectiveIsGuestMode: attemptOpts.isGuestMode,
    };
  };
}

describe('low-credit OpenRouter 402 end-to-end seam', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    constructedChatOpenAIArgs.length = 0;
    registerSystemSettings({
      get: (key: keyof typeof SYSTEM_SETTINGS_FALLBACKS) => SYSTEM_SETTINGS_FALLBACKS[key],
    } as unknown as SystemSettingsService);
  });

  afterEach(() => {
    resetSystemSettingsRegistration();
  });

  it('classifies real prod 402 ("can only afford 937") as CREDIT_EXHAUSTION, caches it, and rescues Turn 1 onto the free default on the system key', async () => {
    const llmInvoker = new LLMInvoker();
    const runAttempt = makeAttemptRunner(makeInvocationDeps(llmInvoker));
    const retrySpy = vi.fn(runAttempt);

    const prod402 = Object.assign(
      new Error(
        'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
      ),
      { status: 402 }
    );
    mockModelInvoke
      .mockRejectedValueOnce(prod402)
      .mockResolvedValueOnce(new AIMessage('rescued free reply'));

    const opts: GenerateAttemptOpts = {
      providerRoutingOptOut: false,
      personality: makePersonality(),
      message: 'hello',
      conversationContext: { userId: 'user-1' } as GenerateAttemptOpts['conversationContext'],
      recentAssistantMessages: [],
      apiKey: 'test-user-byok-key',
      sttDispatch: undefined,
      isGuestMode: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
      jobId: 'job-low-credit-1',
    };

    const result = await runWithQuotaFallback({
      primary: () => runAttempt(opts),
      retry: retrySpy,
      opts,
      userId: 'user-1',
      deps: makeQuotaFallbackDeps(),
      requestId: 'req-1',
    });

    // Primary called once with default maxTokens=4096 (no affordable retry since 937 < 1024),
    // then quotaFallbackRunner rescued onto the free default with the system key.
    expect(mockModelInvoke).toHaveBeenCalledTimes(2);
    expect(constructedChatOpenAIArgs[0]).toMatchObject({
      modelName: PRIMARY_MODEL,
      apiKey: 'test-user-byok-key',
      maxTokens: 4096,
    });
    expect(mockMarkCreditExhausted).toHaveBeenCalledTimes(1);
    expect(mockMarkCreditExhausted).toHaveBeenCalledWith({ cacheKeyId: 'user:user-1' });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'test-system-openrouter-key',
        isGuestMode: true,
        keyProvenance: 'system',
        effectiveTier: 'free',
        personality: expect.objectContaining({ model: FREE_DEFAULT_MODEL }),
      })
    );
    expect(result.response.content).toBe('rescued free reply');
    expect(result.effectiveIsGuestMode).toBe(true);
    expect(result.quotaFallback).toEqual({
      fromModel: PRIMARY_MODEL,
      toModel: FREE_DEFAULT_MODEL,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      mode: 'reactive',
    });
  });

  it('retries once with maxTokens=2000 on 402 ("can only afford 2000"), and when retry also 402s marks creditExhaustionCache and rescues Turn 1 onto the free default', async () => {
    const llmInvoker = new LLMInvoker();
    const runAttempt = makeAttemptRunner(makeInvocationDeps(llmInvoker));
    const retrySpy = vi.fn(runAttempt);

    const first402 = Object.assign(
      new Error(
        'This request requires more credits, or fewer max_tokens. You requested up to 4096 tokens, but can only afford 2000'
      ),
      { status: 402 }
    );
    const second402 = Object.assign(
      new Error(
        'This request requires more credits, or fewer max_tokens. You requested up to 2000 tokens, but can only afford 1500'
      ),
      { status: 402 }
    );
    mockModelInvoke
      .mockRejectedValueOnce(first402)
      .mockRejectedValueOnce(second402)
      .mockResolvedValueOnce(new AIMessage('rescued after capped retry'));

    const opts: GenerateAttemptOpts = {
      providerRoutingOptOut: false,
      personality: makePersonality(),
      message: 'hello',
      conversationContext: { userId: 'user-1' } as GenerateAttemptOpts['conversationContext'],
      recentAssistantMessages: [],
      apiKey: 'test-user-byok-key',
      sttDispatch: undefined,
      isGuestMode: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
      jobId: 'job-low-credit-2',
    };

    const result = await runWithQuotaFallback({
      primary: () => runAttempt(opts),
      retry: retrySpy,
      opts,
      userId: 'user-1',
      deps: makeQuotaFallbackDeps(),
      requestId: 'req-2',
    });

    // 3 invocations total: primary (4096) → affordable retry (2000) → free default on system key.
    expect(mockModelInvoke).toHaveBeenCalledTimes(3);
    expect(constructedChatOpenAIArgs[0]).toMatchObject({
      modelName: PRIMARY_MODEL,
      apiKey: 'test-user-byok-key',
      maxTokens: 4096,
    });
    expect(constructedChatOpenAIArgs[1]).toMatchObject({
      modelName: PRIMARY_MODEL,
      apiKey: 'test-user-byok-key',
      maxTokens: 2000,
    });
    expect(constructedChatOpenAIArgs[2]).toMatchObject({
      modelName: FREE_DEFAULT_MODEL,
      apiKey: 'test-system-openrouter-key',
      maxTokens: 4096,
    });
    expect(mockMarkCreditExhausted).toHaveBeenCalledTimes(1);
    expect(mockMarkCreditExhausted).toHaveBeenCalledWith({ cacheKeyId: 'user:user-1' });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'test-system-openrouter-key',
        isGuestMode: true,
        keyProvenance: 'system',
        effectiveTier: 'free',
        personality: expect.objectContaining({ model: FREE_DEFAULT_MODEL }),
      })
    );
    expect(result.response.content).toBe('rescued after capped retry');
    expect(result.effectiveIsGuestMode).toBe(true);
    expect(result.quotaFallback).toEqual({
      fromModel: PRIMARY_MODEL,
      toModel: FREE_DEFAULT_MODEL,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      mode: 'reactive',
    });
  });
});
