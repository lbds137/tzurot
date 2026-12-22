/**
 * Tests for modelInvocation
 *
 * Covers the seam the extraction created: `invokeModelAndClean` forwards the
 * assembled message array to `deps.llmInvoker.invokeWithRetry` and returns the
 * post-processor's cleaned content. Full behavioral coverage of this path
 * (reasoning gating, diagnostics, byte-parity of the message array) lives in
 * `ConversationalRAGService.test.ts` and is not duplicated here.
 */

import { createHash } from 'node:crypto';
import { AIProvider, AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { HumanMessage, SystemMessage, AIMessage } from '@langchain/core/messages';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { LLMInvoker } from './LLMInvoker.js';
import type { PromptBuilder } from './PromptBuilder.js';
import type { ResponsePostProcessor } from './ResponsePostProcessor.js';
import type { ConversationInputProcessor } from './ConversationInputProcessor.js';
import type { ConversationContext, ModelInvocationOptions } from './ConversationalRAGTypes.js';
import { invokeModelAndClean, type ModelInvocationDeps } from './modelInvocation.js';
import { ApiError } from '../utils/apiErrorParser.js';
import { RetryError } from '../utils/retry.js';
import { isReasoningModel } from '../utils/reasoningModelUtils.js';
import { checkModelReasoningSupport } from '../redis.js';
import { contentDigest } from '@tzurot/common-types/utils/logContentPreview';

/** Independent reference digest — not the implementation's own helper. */
function expectedHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
}

const { mockLoggerInfo, mockLoggerDebug, mockLogGeneratedResponse, mockMarkCreditExhausted } =
  vi.hoisted(() => ({
    mockLoggerInfo: vi.fn(),
    mockLoggerDebug: vi.fn(),
    mockLogGeneratedResponse: vi.fn(),
    mockMarkCreditExhausted: vi.fn().mockResolvedValue(undefined),
  }));

// Capture the observability-log call args while DELEGATING to the real
// implementation, so the existing 'Generated response' log-field tests keep
// running against the real emitters.
vi.mock('./cacheObservability.js', async () => {
  const actual =
    await vi.importActual<typeof import('./cacheObservability.js')>('./cacheObservability.js');
  return {
    ...actual,
    logGeneratedResponse: (...args: Parameters<typeof actual.logGeneratedResponse>) => {
      mockLogGeneratedResponse(...args);
      return actual.logGeneratedResponse(...args);
    },
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: mockLoggerInfo,
      debug: mockLoggerDebug,
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

vi.mock('../redis.js', () => ({
  checkModelReasoningSupport: vi.fn().mockResolvedValue(true),
  creditExhaustionCache: {
    markCreditExhausted: mockMarkCreditExhausted,
  },
}));

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: { NODE_ENV: 'test' as string, LOG_CONTENT_PREVIEWS: false },
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return { ...actual, getConfig: () => mockConfig };
});

const personality: LoadedPersonality = {
  id: 'personality-1',
  slug: 'test-bot',
  ownerId: 'owner-uuid',
  name: 'TestBot',
  displayName: 'Test Bot',
  systemPrompt: 'You are a test bot',
  characterInfo: 'Test character',
  personalityTraits: 'Helpful',
  model: 'gpt-4',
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

function generatedResponseFields(): Record<string, unknown> {
  const call = mockLoggerInfo.mock.calls.find(([, message]) => message === 'Generated response');
  expect(call).toBeDefined();
  return call?.[0] as Record<string, unknown>;
}

describe('invokeModelAndClean', () => {
  let mockGetModel: ReturnType<typeof vi.fn>;
  let mockInvokeWithRetry: ReturnType<typeof vi.fn>;
  let mockCountTokens: ReturnType<typeof vi.fn>;
  let mockProcessResponse: ReturnType<typeof vi.fn>;
  let mockResolveUserName: ReturnType<typeof vi.fn>;
  let deps: ModelInvocationDeps;
  let baseOpts: ModelInvocationOptions;

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.NODE_ENV = 'test';
    mockConfig.LOG_CONTENT_PREVIEWS = false;

    mockGetModel = vi.fn().mockReturnValue({
      model: { fakeModel: true },
      modelName: 'gpt-4',
      expectsRawResponse: true,
    });
    mockInvokeWithRetry = vi.fn().mockResolvedValue(new AIMessage('raw model output'));
    mockCountTokens = vi.fn().mockReturnValue(10);
    mockProcessResponse = vi.fn().mockReturnValue({
      cleanedContent: 'cleaned output',
      thinkingContent: null,
      wasDeduplicated: false,
      onlyThinkingProduced: false,
    });
    mockResolveUserName = vi.fn().mockReturnValue('Some User');

    deps = {
      promptBuilder: { countTokens: mockCountTokens } as unknown as PromptBuilder,
      llmInvoker: {
        getModel: mockGetModel,
        invokeWithRetry: mockInvokeWithRetry,
      } as unknown as LLMInvoker,
      responsePostProcessor: {
        processResponse: mockProcessResponse,
      } as unknown as ResponsePostProcessor,
      inputProcessor: {
        resolveUserName: mockResolveUserName,
      } as unknown as ConversationInputProcessor,
    };

    baseOpts = {
      personality,
      systemPrompt: new SystemMessage('system prompt text'),
      currentMessage: new HumanMessage('the current turn'),
      historyMessages: [new HumanMessage('older turn')],
      userMessage: 'the current turn',
      realMessagesEnabled: false,
      context,
      providerRoutingOptOut: false,
      keyProvenance: 'user',
      effectiveTier: 'paid',
    };
  });

  it('forwards the assembled message array to llmInvoker.invokeWithRetry', async () => {
    await invokeModelAndClean(deps, baseOpts);

    expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
    const call = mockInvokeWithRetry.mock.calls[0]?.[0] as { messages: unknown[] };
    expect(call.messages).toEqual([
      baseOpts.systemPrompt,
      ...(baseOpts.historyMessages ?? []),
      baseOpts.currentMessage,
    ]);
  });

  it("scopes a reroll's doom-cache bucket to the payer", async () => {
    await invokeModelAndClean(deps, {
      ...baseOpts,
      userApiKey: 'test-user-key',
      context: {
        ...context,
        reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'operator-999' },
      },
    });

    expect(mockInvokeWithRetry).toHaveBeenCalledWith(
      expect.objectContaining({ cacheKeyId: 'user:operator-999' })
    );
  });

  it('forwards expectsRawResponse from getModel to invokeWithRetry', async () => {
    mockGetModel.mockReturnValue({
      model: { fakeModel: true },
      modelName: 'z-ai/glm-5',
      expectsRawResponse: false,
    });

    await invokeModelAndClean(deps, baseOpts);

    const call = mockInvokeWithRetry.mock.calls[0]?.[0] as { expectsRawResponse: boolean };
    expect(call.expectsRawResponse).toBe(false);
  });

  it('forwards llmDeadline from opts to invokeWithRetry', async () => {
    await invokeModelAndClean(deps, { ...baseOpts, llmDeadline: 1_234_567 });

    expect(mockInvokeWithRetry).toHaveBeenCalledWith(
      expect.objectContaining({ llmDeadline: 1_234_567 })
    );
  });

  it('forwards the ROUTED provider to invokeWithRetry (gates the OpenRouter-scoped invalid-key mark)', async () => {
    await invokeModelAndClean(deps, baseOpts);
    expect(mockInvokeWithRetry).toHaveBeenCalledWith(
      expect.objectContaining({ provider: AIProvider.OpenRouter })
    );

    // A non-default provider proves the value is the routed one, not the
    // OpenRouter fallback.
    mockInvokeWithRetry.mockClear();
    await invokeModelAndClean(deps, {
      ...baseOpts,
      personality: { ...personality, provider: AIProvider.ZaiCoding },
    });
    expect(mockInvokeWithRetry).toHaveBeenCalledWith(
      expect.objectContaining({ provider: AIProvider.ZaiCoding })
    );
  });

  it('opts the conversation path into prompt caching at the getModel seam', async () => {
    await invokeModelAndClean(deps, baseOpts);

    // The enabling line: this config spread is the ONLY production setter of
    // the caching flag, so dropping it silently disables prompt caching in
    // prod while every mock-return-value test stays green.
    expect(mockGetModel).toHaveBeenCalledWith(expect.objectContaining({ promptCaching: true }));
  });

  describe('reasoning capability lookup at the getModel seam', () => {
    it('looks up capability and threads supportsReasoning when thinking is unset on a model the name regex misses', async () => {
      const modelName = 'z-ai/glm-5.3-flash';
      // Guard the premise: only the capability lookup can mark this model as reasoning.
      expect(isReasoningModel(modelName)).toBe(false);

      await invokeModelAndClean(deps, {
        ...baseOpts,
        personality: { ...personality, model: modelName, maxTokens: undefined },
      });

      expect(checkModelReasoningSupport).toHaveBeenCalledWith(modelName);
      expect(mockGetModel).toHaveBeenCalledWith(
        expect.objectContaining({ modelName, supportsReasoning: true, thinking: undefined })
      );
    });
  });

  describe('provider routing opt-out at the getModel seam', () => {
    it('sets skipProviderRouting for a user key with the opt-out on an OpenRouter personality', async () => {
      await invokeModelAndClean(deps, {
        ...baseOpts,
        personality: { ...baseOpts.personality, provider: 'openrouter' },
        providerRoutingOptOut: true,
        keyProvenance: 'user',
      });

      expect(mockGetModel).toHaveBeenCalledWith(
        expect.objectContaining({ skipProviderRouting: true })
      );
    });

    it('leaves skipProviderRouting off when the opt-out is off', async () => {
      await invokeModelAndClean(deps, {
        ...baseOpts,
        personality: { ...baseOpts.personality, provider: 'openrouter' },
        providerRoutingOptOut: false,
      });

      const config = mockGetModel.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('skipProviderRouting');
    });

    it('leaves skipProviderRouting off on a system key even with the opt-out on', async () => {
      await invokeModelAndClean(deps, {
        ...baseOpts,
        personality: { ...baseOpts.personality, provider: 'openrouter' },
        providerRoutingOptOut: true,
        keyProvenance: 'system',
      });

      const config = mockGetModel.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('skipProviderRouting');
    });

    it('leaves skipProviderRouting off on a z.ai route even with the opt-out and a user key', async () => {
      await invokeModelAndClean(deps, {
        ...baseOpts,
        personality: { ...baseOpts.personality, provider: 'zai-coding' },
        providerRoutingOptOut: true,
        keyProvenance: 'user',
      });

      const config = mockGetModel.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(config).not.toHaveProperty('skipProviderRouting');
    });
  });

  it('threads the conversation-scoped sessionId (contentDigest of the channel id) into the getModel config', async () => {
    await invokeModelAndClean(deps, baseOpts);

    // OpenRouter's provider stickiness otherwise hashes the first two messages,
    // which churn per turn; this id pins the conversation to one endpoint. The
    // fixture context carries channelId 'channel-1', shipped HASHED — the raw
    // Discord snowflake never reaches OpenRouter.
    expect(mockGetModel).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: contentDigest('channel-1') })
    );
    expect(mockGetModel).not.toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'channel-1' })
    );
  });

  it('forwards cache_creation from usage_metadata into the cache-observability log', async () => {
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({
        content: 'raw model output',
        usage_metadata: {
          input_tokens: 100,
          output_tokens: 57,
          total_tokens: 157,
          input_token_details: { cache_read: 12, cache_creation: 4217 },
        },
      })
    );

    await invokeModelAndClean(deps, baseOpts);

    expect(mockLogGeneratedResponse).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cacheReadTokens: 12, cacheWriteTokens: 4217 })
    );
  });

  it('returns cacheReadTokens and cacheWriteTokens from usage_metadata.input_token_details', async () => {
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({
        content: 'raw model output',
        usage_metadata: {
          input_tokens: 100,
          output_tokens: 57,
          total_tokens: 157,
          input_token_details: { cache_read: 12, cache_creation: 4217 },
        },
      })
    );

    const result = await invokeModelAndClean(deps, baseOpts);

    expect(result).toMatchObject({ cacheReadTokens: 12, cacheWriteTokens: 4217 });
  });

  it('returns the post-processor cleaned content and model metadata', async () => {
    const result = await invokeModelAndClean(deps, baseOpts);

    expect(mockProcessResponse).toHaveBeenCalledTimes(1);
    expect(result.cleanedContent).toBe('cleaned output');
    expect(result.modelName).toBe('gpt-4');
    expect(result.onlyThinkingProduced).toBe(false);
  });

  it('returns routedModel when the invoke response carries response_metadata.model_name', async () => {
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({
        content: 'raw model output',
        response_metadata: { model_name: 'anthropic/claude-x' },
      })
    );

    const result = await invokeModelAndClean(deps, baseOpts);

    expect(result.routedModel).toBe('anthropic/claude-x');
  });

  it('returns undefined routedModel when response_metadata carries no model_name', async () => {
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({ content: 'raw model output', response_metadata: {} })
    );

    const result = await invokeModelAndClean(deps, baseOpts);

    expect(result.routedModel).toBeUndefined();
  });

  it('records the same routedModel on the diagnostic collector that it returns on the result', async () => {
    // Anti-divergence pin: the diagnostic surface (`/inspect`) and the
    // invocation result (the Discord footer) must extract routedModel from
    // the SAME source. `openrouter.model` is deliberately absent here — that
    // is the exact condition under which a recorder reading it independently
    // would diverge from the value the result carries.
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({
        content: 'raw model output',
        response_metadata: { model_name: 'anthropic/claude-x' },
      })
    );
    const mockDiagnosticCollector = {
      recordAssembledPrompt: vi.fn(),
      recordLlmConfig: vi.fn(),
      markLlmInvocationStart: vi.fn(),
      recordLlmResponse: vi.fn(),
      recordPostProcessing: vi.fn(),
    };

    const result = await invokeModelAndClean(deps, {
      ...baseOpts,
      diagnosticCollector: mockDiagnosticCollector as never,
    });

    expect(result.routedModel).toBe('anthropic/claude-x');
    expect(mockDiagnosticCollector.recordLlmResponse).toHaveBeenCalledWith(
      expect.objectContaining({ routedModel: 'anthropic/claude-x' })
    );
  });

  it('threads realMessagesEnabled and telemetry into the post-processor context', async () => {
    await invokeModelAndClean(deps, { ...baseOpts, realMessagesEnabled: true });

    const ctx = mockProcessResponse.mock.calls[0]?.[3] as {
      realMessagesEnabled: boolean;
      telemetry?: { channelId?: string; requestId?: string };
    };
    expect(ctx.realMessagesEnabled).toBe(true);
    expect(ctx.telemetry).toEqual({ channelId: 'channel-1', requestId: 'req-1' });
  });

  it('omits crossChannelMessage from the assembled array when absent', async () => {
    await invokeModelAndClean(deps, { ...baseOpts, crossChannelMessage: undefined });

    const call = mockInvokeWithRetry.mock.calls[0]?.[0] as { messages: unknown[] };
    expect(call.messages).toHaveLength(3);
  });

  it('includes crossChannelMessage between the system prompt and history when present', async () => {
    const crossChannelMessage = new HumanMessage('<prior_conversations>');
    await invokeModelAndClean(deps, { ...baseOpts, crossChannelMessage });

    const call = mockInvokeWithRetry.mock.calls[0]?.[0] as { messages: unknown[] };
    expect(call.messages).toEqual([
      baseOpts.systemPrompt,
      crossChannelMessage,
      ...(baseOpts.historyMessages ?? []),
      baseOpts.currentMessage,
    ]);
  });

  it('forwards the shipped history count into the stable-prefix derivation', async () => {
    const crossChannelMessage = new HumanMessage('<prior_conversations>');
    await invokeModelAndClean(deps, {
      ...baseOpts,
      crossChannelMessage,
      historyMessages: [new HumanMessage('older turn')],
      // Flag-on ships an EMPTY serialized history (ContentBudgetManager), not
      // an absent one — this is the real flag-on shape.
      serializedHistory: '',
    });

    // Intervening array is ['<prior_conversations>', 'older turn'] with count
    // 1, so the stable prefix is just the cross-channel message — this can
    // only pass if shippedHistoryCount was forwarded to buildCacheObservability.
    expect(generatedResponseFields().promptHashHistoryStable).toBe(
      expectedHash('<prior_conversations>')
    );
  });

  it('emits no stable hash on a cross-channel-only turn', async () => {
    const crossChannelMessage = new HumanMessage('<prior_conversations>');
    await invokeModelAndClean(deps, {
      ...baseOpts,
      crossChannelMessage,
      historyMessages: [],
      // Flag-on ships an EMPTY serialized history (ContentBudgetManager), not
      // an absent one — this is the real flag-on shape.
      serializedHistory: '',
    });

    expect(generatedResponseFields()).not.toHaveProperty('promptHashHistoryStable');
  });

  it('does not leak the raw shippedHistoryCount onto the log object', async () => {
    await invokeModelAndClean(deps, baseOpts);

    expect(generatedResponseFields()).not.toHaveProperty('shippedHistoryCount');
  });

  it('sources exclamationsPer1kChars from the CLEANED text, not the raw response', async () => {
    mockInvokeWithRetry.mockResolvedValue(
      new AIMessage({
        content: 'raw!!! model output!!!',
        usage_metadata: { input_tokens: 100, output_tokens: 57, total_tokens: 157 },
      })
    );
    mockProcessResponse.mockReturnValue({
      cleanedContent: 'Oh, that is lovely! Tell me more.',
      thinkingContent: null,
      wasDeduplicated: false,
      onlyThinkingProduced: false,
    });

    const result = await invokeModelAndClean(deps, baseOpts);

    // "Oh, that is lovely! Tell me more." is 33 chars with 1 `!` —
    // 1 * 1000 / 33 = 30.303030... -> rounds to 30.3. The raw text ("raw!!!
    // model output!!!") carries 6 `!` characters, so sourcing the metric from
    // it instead would produce a different value entirely.
    expect(generatedResponseFields().exclamationsPer1kChars).toBe(30.3);
    expect(generatedResponseFields().completionTokens).toBe(57);
    // The log field and the returned `tokensOut` read the SAME binding, so
    // both consumers are pinned here: a change to that one source must not
    // silently reach only one of them.
    expect(result.tokensOut).toBe(57);
  });

  describe('content cleanup debug log', () => {
    function cleanupDebugFields(): Record<string, unknown> {
      const call = mockLoggerDebug.mock.calls.find(
        ([, message]) => typeof message === 'string' && message.includes('Content cleanup check')
      );
      expect(call).toBeDefined();
      return call?.[0] as Record<string, unknown>;
    }

    it('omits the raw and cleaned content previews by default', async () => {
      await invokeModelAndClean(deps, baseOpts);

      const fields = cleanupDebugFields();
      expect(fields.rawContentPreview).toBeUndefined();
      expect(fields.cleanedContentPreview).toBeUndefined();
      expect(fields).toHaveProperty('rawContentLength', 'raw model output'.length);
      expect(fields).toHaveProperty('cleanedContentLength', 'cleaned output'.length);
      expect(JSON.stringify(fields)).not.toContain('raw model output');
      expect(JSON.stringify(fields)).not.toContain('cleaned output');
    });

    it('includes the raw and cleaned content previews when content previews are enabled', async () => {
      mockConfig.NODE_ENV = 'development';
      mockConfig.LOG_CONTENT_PREVIEWS = true;

      await invokeModelAndClean(deps, baseOpts);

      const fields = cleanupDebugFields();
      expect(fields.rawContentPreview).toBe('raw model output');
      expect(fields.cleanedContentPreview).toBe('cleaned output');
    });
  });

  describe('OpenRouter 402 affordable-budget retry and demotion', () => {
    function makeOpenRouter402(affordable: number, requested = 65536): RetryError {
      const err = Object.assign(
        new Error(
          `This request requires more credits, or fewer max_tokens. You requested up to ${requested} tokens, but can only afford ${affordable}`
        ),
        { status: 402 }
      );
      return new RetryError('LLM invocation failed', 1, err);
    }

    /** A 402 carrying no "can only afford" count (classified QUOTA_EXCEEDED, not CREDIT_EXHAUSTION). */
    function makeGeneric402(): RetryError {
      return new RetryError(
        'LLM invocation failed',
        1,
        Object.assign(new Error('402 Payment Required'), { status: 402 })
      );
    }

    it('retries once with maxTokens: N on OpenRouter 402 when 1024 <= N < requestedMaxTokens', async () => {
      // Non-reasoning premise: thinking unset on a model that cannot reason.
      vi.mocked(checkModelReasoningSupport).mockResolvedValueOnce(false);
      const retryModel = { fakeRetryModel: true };
      mockGetModel
        .mockReturnValueOnce({
          model: { fakeInitialModel: true },
          modelName: 'gpt-4',
          expectsRawResponse: true,
        })
        .mockReturnValueOnce({
          model: retryModel,
          modelName: 'gpt-4',
          expectsRawResponse: true,
        });
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockResolvedValueOnce(new AIMessage('retry output'));

      const result = await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: { ...personality, maxTokens: undefined },
      });

      expect(result.cleanedContent).toBe('cleaned output');
      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 2000, thinking: undefined })
      );
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockInvokeWithRetry).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ model: retryModel })
      );
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('clamps unset thinking to "off" on a reasoning-capable model when affordable budget (2000) is below the minimal reasoning cap', async () => {
      mockGetModel.mockReturnValue({
        model: { fakeModel: true },
        modelName: 'z-ai/glm-5.3-flash',
        expectsRawResponse: true,
      });
      mockInvokeWithRetry
        .mockRejectedValueOnce(
          makeOpenRouter402(2000, AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.medium)
        )
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: {
          ...personality,
          model: 'z-ai/glm-5.3-flash',
          maxTokens: undefined,
          thinking: undefined,
        },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 2000, thinking: 'off' })
      );
    });

    it('clamps unset thinking to "low" on a reasoning-capable model when the budget fits low but not medium', async () => {
      const lowCap = AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.low;
      expect(lowCap).toBeLessThan(AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.medium);
      mockGetModel.mockReturnValue({
        model: { fakeModel: true },
        modelName: 'z-ai/glm-5.3-flash',
        expectsRawResponse: true,
      });
      mockInvokeWithRetry
        .mockRejectedValueOnce(
          makeOpenRouter402(lowCap, AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.medium)
        )
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: {
          ...personality,
          model: 'z-ai/glm-5.3-flash',
          maxTokens: undefined,
          thinking: undefined,
        },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: lowCap, thinking: 'low' })
      );
    });

    it('keeps unset thinking unset on a non-reasoning model when the retry clamps', async () => {
      vi.mocked(checkModelReasoningSupport).mockResolvedValueOnce(false);
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, AI_DEFAULTS.MAX_TOKENS))
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: { ...personality, maxTokens: undefined, thinking: undefined },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 2000, thinking: undefined })
      );
    });

    it('clamps thinking to "off" when affordable budget (2000) is below minimal reasoning cap', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 32768))
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: { ...personality, maxTokens: undefined, thinking: 'high' },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 2000, thinking: 'off' })
      );
    });

    it('clamps thinking from "high" down to "low" when affordable budget is 10000', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(10000, 32768))
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: { ...personality, maxTokens: undefined, thinking: 'high' },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 10000, thinking: 'low' })
      );
    });

    it('keeps configured thinking: "low" (never raises) when affordable budget is 10000', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(10000, 16384))
        .mockResolvedValueOnce(new AIMessage('retry output'));

      await invokeModelAndClean(deps, {
        ...baseOpts,
        userApiKey: 'test-user-key',
        personality: { ...personality, maxTokens: 16384, thinking: 'low' },
      });

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 10000, thinking: 'low' })
      );
    });

    it('does NOT retry on OpenRouter 402 with affordable < 1024 (already CREDIT_EXHAUSTION)', async () => {
      const err = makeOpenRouter402(937, 65536);
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('does NOT retry or mark creditExhaustionCache on a generic OpenRouter 402 without an affordable token count', async () => {
      const err = new RetryError(
        'LLM invocation failed',
        1,
        Object.assign(new Error('402 Payment Required'), { status: 402 })
      );
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('demotes to CREDIT_EXHAUSTION and marks creditExhaustionCache when the single retry also fails with 402', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockRejectedValueOnce(makeGeneric402());

      let caught: unknown;
      try {
        await invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.info.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
      expect(apiErr.info.type).toBe(ApiErrorType.PERMANENT);
      expect(apiErr.info.shouldRetry).toBe(false);
      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).toHaveBeenCalledWith({ cacheKeyId: 'user:user-1' });
    });

    it('demotes only this turn, without marking creditExhaustionCache, when the retry 402 still reports a usable affordable count', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockRejectedValueOnce(makeOpenRouter402(1500, 2000));

      let caught: unknown;
      try {
        await invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.info.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
      expect(apiErr.info.type).toBe(ApiErrorType.PERMANENT);
      expect(apiErr.info.shouldRetry).toBe(false);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        { modelName: 'gpt-4', affordableTokens: 2000, retryAffordableTokens: 1500 },
        expect.stringContaining('usable balance')
      );
    });

    it('propagates a retry 402 already classified as CREDIT_EXHAUSTION unchanged without double-marking', async () => {
      const creditExhaustedRetryErr = makeOpenRouter402(937, 2000);
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockRejectedValueOnce(creditExhaustedRetryErr);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        })
      ).rejects.toBe(creditExhaustedRetryErr);

      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('rethrows unchanged without retrying or marking creditExhaustionCache when affordableTokens >= requestedMaxTokens', async () => {
      // Non-reasoning premise: thinking unset on a model that cannot reason (4096 cap).
      vi.mocked(checkModelReasoningSupport).mockResolvedValueOnce(false);
      const err = makeOpenRouter402(5000, 8096);
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('rethrows unchanged when affordableTokens equals requestedMaxTokens exactly (>= boundary)', async () => {
      // Non-reasoning premise: thinking unset on a model that cannot reason (AI_DEFAULTS.MAX_TOKENS = 4096).
      vi.mocked(checkModelReasoningSupport).mockResolvedValueOnce(false);
      const err = makeOpenRouter402(4096, 4096);
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('demotes a non-402 retry failure to CREDIT_EXHAUSTION without marking creditExhaustionCache', async () => {
      const serverError = new RetryError(
        'Server failed',
        1,
        Object.assign(new Error('500 Internal Server Error'), { status: 500 })
      );
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockRejectedValueOnce(serverError);

      let caught: unknown;
      try {
        await invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.info.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
      expect(apiErr.info.type).toBe(ApiErrorType.PERMANENT);
      expect(apiErr.info.shouldRetry).toBe(false);
      expect(apiErr.info.statusCode).toBe(402);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('demotes to CREDIT_EXHAUSTION without marking creditExhaustionCache when retry fails with 400 after clamping thinking to "off"', async () => {
      const badRequestError = new RetryError(
        'Bad request',
        1,
        Object.assign(new Error('400 reasoning cannot be disabled for this model'), { status: 400 })
      );
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 32768))
        .mockRejectedValueOnce(badRequestError);

      let caught: unknown;
      try {
        await invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined, thinking: 'high' },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ApiError);
      const apiErr = caught as ApiError;
      expect(apiErr.info.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
      expect(apiErr.info.type).toBe(ApiErrorType.PERMANENT);
      expect(apiErr.info.shouldRetry).toBe(false);
      expect(apiErr.info.statusCode).toBe(402);
      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockGetModel).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ maxTokens: 2000, thinking: 'off' })
      );
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('does NOT retry or mark creditExhaustionCache for non-OpenRouter providers', async () => {
      const err = makeOpenRouter402(2000, 4096);
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-zai-key',
          personality: { ...personality, provider: AIProvider.ZaiCoding, maxTokens: undefined },
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('skips affordable-budget retry when llmDeadline budget is exhausted', async () => {
      const err = makeOpenRouter402(2000, 4096);
      mockInvokeWithRetry.mockRejectedValueOnce(err);

      await expect(
        invokeModelAndClean(deps, {
          ...baseOpts,
          userApiKey: 'test-user-key',
          personality: { ...personality, maxTokens: undefined },
          llmDeadline: Date.now() - 1000,
        })
      ).rejects.toBe(err);

      expect(mockGetModel).toHaveBeenCalledTimes(1);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(1);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });

    it('throws CREDIT_EXHAUSTION without marking creditExhaustionCache for system keyProvenance when retry fails with 402', async () => {
      mockInvokeWithRetry
        .mockRejectedValueOnce(makeOpenRouter402(2000, 4096))
        .mockRejectedValueOnce(makeGeneric402());

      let caught: unknown;
      try {
        await invokeModelAndClean(deps, {
          ...baseOpts,
          keyProvenance: 'system',
          effectiveTier: 'free',
          userApiKey: 'test-system-key',
          personality: { ...personality, maxTokens: undefined },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ApiError);
      expect((caught as ApiError).info.category).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
      expect(mockGetModel).toHaveBeenCalledTimes(2);
      expect(mockInvokeWithRetry).toHaveBeenCalledTimes(2);
      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();
    });
  });
});
