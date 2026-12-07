/**
 * Tests for LLM Invoker
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { LLMInvoker, defaultRateLimitResetMs } from './LLMInvoker.js';
import { LlmResponseError } from './LlmResponseError.js';
import { RetryError } from '../utils/retry.js';
import { parseApiError } from '../utils/apiErrorParser.js';
import { classifyQuotaFailure } from './quotaFallback.js';
import { type BaseMessage, HumanMessage, SystemMessage } from '@langchain/core/messages';
import { type BaseChatModel } from '@langchain/core/language_models/chat_models';
import { createChatModel, getModelCacheKey } from './ModelFactory.js';
import type { ChatModelResult, ModelConfig } from './modelFactory/types.js';
import {
  ApiErrorType,
  ApiErrorCategory,
  ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { generateFromInvokeMock } from '@tzurot/test-utils/invokeMockChatModel';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

// Hoisted before the module mocks so both the './ModelFactory.js' mock factory
// and the sessionId-isolation regression test below reference the SAME stub
// implementations — the test swaps the real implementations in and restores
// these stubs afterwards.
const { mockChatOpenAI, stubCreateChatModel, stubGetModelCacheKey } = vi.hoisted(() => {
  const stubCreateChatModel = (config?: { modelName?: string }) => {
    const invoke = vi.fn().mockResolvedValue({ content: 'Test response' });
    return {
      model: {
        invoke,
        generate: vi.fn(async (messages: unknown[], options?: unknown) => ({
          generations: [[{ text: '', message: await invoke(messages[0], options) }]],
        })),
      } as any,
      modelName: config?.modelName || 'openrouter/anthropic/claude-sonnet-4.5',
      expectsRawResponse: true,
    } satisfies ChatModelResult;
  };
  const stubGetModelCacheKey = (config: {
    modelName?: string;
    apiKey?: string;
    temperature?: number;
  }) =>
    `${config?.modelName || 'default'}_${config?.apiKey || 'default'}_${config?.temperature ?? 'none'}`;
  return { mockChatOpenAI: vi.fn(), stubCreateChatModel, stubGetModelCacheKey };
});

// Real ModelFactory code runs in the sessionId-isolation regression test below
// (real CacheKeyBuilder + real createOpenRouterFetch wiring); `ChatOpenAI` is
// mocked so construction never reaches the network and the test can read
// `configuration.fetch` off the constructor call — the same seam
// ModelFactory.test.ts uses for its captureInjectedBody helper.
vi.mock('@langchain/openai', () => ({
  ChatOpenAI: mockChatOpenAI,
}));

/** Build a mock chat model whose PRODUCTION seam is `generate` (what
 *  `invokeModelGuarded` calls) while the test keeps driving and asserting the
 *  `invoke`-shaped mock it was given. */
function mockChatModel(invokeMock: (...args: unknown[]) => unknown): BaseChatModel {
  return {
    invoke: invokeMock,
    generate: generateFromInvokeMock(invokeMock),
  } as unknown as BaseChatModel;
}

// Capture the module logger so tests can assert log payloads (the finish-reason
// and response-diagnostics paths are log-only — the logger IS their output seam).
const mockLoggerInfo = vi.fn();
const mockLoggerDebug = vi.fn();
const mockLoggerWarn = vi.fn();
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: (...args: unknown[]) => mockLoggerInfo(...args),
      debug: (...args: unknown[]) => mockLoggerDebug(...args),
      warn: (...args: unknown[]) => mockLoggerWarn(...args),
      error: vi.fn(),
    }),
  };
});

// Mock ModelFactory — the stubs are the hoisted ones above, so the
// sessionId-isolation regression test can swap the REAL implementations in
// for its body and restore these exactly.
vi.mock('./ModelFactory.js', () => ({
  // Mirrors the OpenRouter builder, which is what this stub stands in for.
  // The `as any` inside the stub is what lets it compile at all, since the
  // model stub is not a real BaseChatModel.
  createChatModel: vi.fn(stubCreateChatModel),
  getModelCacheKey: vi.fn(stubGetModelCacheKey),
}));

// Spy on withRetry to verify options passed from LLMInvoker
const mockWithRetry = vi.fn<(...args: unknown[]) => unknown>();
vi.mock('../utils/retry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/retry.js')>();
  return {
    ...actual,
    withRetry: (...args: unknown[]) => {
      mockWithRetry(...args);
      return (actual.withRetry as (...a: unknown[]) => unknown)(...args);
    },
  };
});

// Spy on extractAndPopulateOpenRouterReasoning so we can assert the call-site
// wiring between model.invoke() and the helper. Without this test, a future
// refactor that reorders or removes the call would silently break upstream
// provider capture in /inspect with no CI signal (the helper's own unit tests
// cover its behavior, not its invocation point).
const mockExtractReasoning = vi.fn((message: unknown, _expectsRawResponse?: boolean) => message);
vi.mock('./modelFactory/extractOpenRouterReasoning.js', () => ({
  extractAndPopulateOpenRouterReasoning: (msg: unknown, expectsRawResponse?: boolean) =>
    mockExtractReasoning(msg, expectsRawResponse),
}));

// Mock the rate-limit cache singleton so tests can assert cache-read/cache-write
// behavior at the LLMInvoker boundary without standing up a real Redis instance.
const mockIsRateLimited = vi.fn().mockResolvedValue({ rateLimited: false });
const mockMarkRateLimited = vi.fn().mockResolvedValue(undefined);
// Same for credit-exhaustion and invalid-key caches.
const mockIsCreditExhausted = vi.fn().mockResolvedValue({ exhausted: false });
const mockMarkCreditExhausted = vi.fn().mockResolvedValue(undefined);
const mockIsKeyInvalid = vi.fn().mockResolvedValue({ invalid: false });
const mockMarkKeyInvalid = vi.fn().mockResolvedValue(undefined);
vi.mock('../redis.js', () => ({
  rateLimitCache: {
    isRateLimited: (...args: unknown[]) => mockIsRateLimited(...args),
    markRateLimited: (...args: unknown[]) => mockMarkRateLimited(...args),
  },
  creditExhaustionCache: {
    isCreditExhausted: (...args: unknown[]) => mockIsCreditExhausted(...args),
    markCreditExhausted: (...args: unknown[]) => mockMarkCreditExhausted(...args),
  },
  keyInvalidCache: {
    isKeyInvalid: (...args: unknown[]) => mockIsKeyInvalid(...args),
    markKeyInvalid: (...args: unknown[]) => mockMarkKeyInvalid(...args),
  },
}));

describe('LLMInvoker', () => {
  let invoker: LLMInvoker;

  beforeEach(() => {
    invoker = new LLMInvoker();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // vi.restoreAllMocks() resets vi.spyOn mocks but does NOT reset
    // vi.fn() implementation overrides; reset mockExtractReasoning's
    // mockImplementation explicitly so call-order test setup doesn't
    // leak into subsequent tests.
    mockExtractReasoning.mockReset();
    mockExtractReasoning.mockImplementation((msg: unknown) => msg);
    // Same pattern for the rate-limit cache mocks: clearAllMocks +
    // restoreAllMocks erase the resolved-value defaults set at module
    // scope, so re-establish them between tests.
    mockIsRateLimited.mockReset();
    mockIsRateLimited.mockResolvedValue({ rateLimited: false });
    mockMarkRateLimited.mockReset();
    mockMarkRateLimited.mockResolvedValue(undefined);
    mockIsCreditExhausted.mockReset();
    mockIsCreditExhausted.mockResolvedValue({ exhausted: false });
    mockMarkCreditExhausted.mockReset();
    mockMarkCreditExhausted.mockResolvedValue(undefined);
    mockIsKeyInvalid.mockReset();
    mockIsKeyInvalid.mockResolvedValue({ invalid: false });
    mockMarkKeyInvalid.mockReset();
    mockMarkKeyInvalid.mockResolvedValue(undefined);
  });

  describe('getModel', () => {
    it('should create and cache a new model', () => {
      const config = { modelName: 'test-model', apiKey: 'test-key', temperature: 0.8 };
      const result1 = invoker.getModel(config);
      const result2 = invoker.getModel(config);

      expect(result1).toBe(result2); // Same cached instance
      expect(result1.modelName).toBe('test-model');
    });

    it('should create different models for different configurations', () => {
      const result1 = invoker.getModel({ modelName: 'model-1', apiKey: 'key-1', temperature: 0.7 });
      const result2 = invoker.getModel({ modelName: 'model-2', apiKey: 'key-2', temperature: 0.9 });

      expect(result1).not.toBe(result2);
    });

    it('should work without temperature (model uses its own default)', () => {
      const result = invoker.getModel({ modelName: 'test-model' });

      expect(result).toBeDefined();
      expect(result.model).toBeDefined();
    });

    it('should handle empty config', () => {
      const result = invoker.getModel({});

      expect(result).toBeDefined();
      expect(result.modelName).toBeDefined();
    });

    it('should pass all sampling params to ModelFactory', () => {
      const config = {
        modelName: 'test-model',
        apiKey: 'test-key',
        temperature: 0.8,
        topP: 0.9,
        topK: 40,
        frequencyPenalty: 0.5,
        presencePenalty: 0.3,
        repetitionPenalty: 1.1,
        maxTokens: 2048,
      };

      const result = invoker.getModel(config);

      expect(result).toBeDefined();
      expect(result.modelName).toBe('test-model');
    });

    it('restarts an entry TTL only through getModel re-setting it on a hit', () => {
      // TTLCache sets updateAgeOnGet: false, so a plain get does not extend an
      // entry's age; the re-set in getModel does. The clock is injected because
      // lru-cache reads performance.now() at module load, which fake timers do
      // not advance. lru-cache also caches the injected reading until its
      // ttlResolution timer fires, so each clock move is followed by a 1 ms
      // advance of the (faked) timers to let the next read sample the clock.
      // The base is non-zero: lru-cache treats a start of 0 as "unset" and never
      // expires such an entry.
      vi.useFakeTimers();
      try {
        const TTL = 1000;
        const T0 = 10 * TTL;
        let clock = T0;
        const moveClockTo = (ms: number): void => {
          clock = ms;
          vi.advanceTimersByTime(1);
        };
        const cache = new TTLCache<ChatModelResult>({ ttl: TTL, maxSize: 10, now: () => clock });
        (invoker as unknown as { models: TTLCache<ChatModelResult> }).models = cache;
        const configA = { modelName: 'model-a' };
        const configB = { modelName: 'model-b' };

        const firstA = invoker.getModel(configA); // built and set at T0
        const firstB = invoker.getModel(configB); // built and set at T0, never hit again
        expect(createChatModel).toHaveBeenCalledTimes(2);

        moveClockTo(T0 + TTL - 1);
        expect(invoker.getModel(configA)).toBe(firstA); // hit: re-set at T0+TTL-1

        // A is TTL-1 past its refresh (still live); B is 2*TTL-2 past its set (expired).
        moveClockTo(T0 + 2 * TTL - 2);
        expect(invoker.getModel(configA)).toBe(firstA);
        expect(invoker.getModel(configB)).not.toBe(firstB);
        expect(createChatModel).toHaveBeenCalledTimes(3);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  async function withRealModelFactory(fn: () => Promise<void>): Promise<void> {
    const actual = await vi.importActual<typeof import('./ModelFactory.js')>('./ModelFactory.js');
    try {
      vi.mocked(createChatModel).mockImplementation(actual.createChatModel);
      vi.mocked(getModelCacheKey).mockImplementation(actual.getModelCacheKey);
      await fn();
    } finally {
      // Restore the module-mock stubs so the other suites keep their seam
      // (explicitly, rather than relying on restoreAllMocks semantics for
      // constructor-passed vi.fn implementations).
      vi.mocked(createChatModel).mockReset();
      vi.mocked(createChatModel).mockImplementation(stubCreateChatModel);
      vi.mocked(getModelCacheKey).mockReset();
      vi.mocked(getModelCacheKey).mockImplementation(stubGetModelCacheKey);
      mockChatOpenAI.mockClear();
    }
  }

  describe('getModel — sessionId cache isolation (real ModelFactory path)', () => {
    /**
     * Runs the REAL `getModelCacheKey` (CacheKeyBuilder) and the REAL
     * `createChatModel` through `invoker.getModel`, so the regression covers
     * the production memoization seam end to end — the other suites here mock
     * `getModel` (modelInvocation.test.ts) or stub both factory functions,
     * and are seam-blind to a cache key that collides on `sessionId`. The
     * wire half reads each constructed client's `configuration.fetch` (the
     * closure the sessionId is baked into) and captures the body it would
     * send — the same capture pattern ModelFactory.test.ts uses.
     */
    it('gives two configs differing only in sessionId distinct instances with distinct wire session_id values', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      try {
        await withRealModelFactory(async () => {
          const base: ModelConfig = {
            modelName: 'anthropic/claude-sonnet-4',
            apiKey: 'byok-key-1234567890',
            promptCaching: true,
          };
          // Two conversations that differ ONLY in the stickiness id — everything
          // else about the configs is byte-identical, so a cache key omitting
          // sessionId would collide and hand conversation B conversation A's
          // cached client.
          const configA: ModelConfig = { ...base, sessionId: 'chan-A' };
          const configB: ModelConfig = { ...base, sessionId: 'chan-B' };

          const resultA: ChatModelResult = invoker.getModel(configA);
          const resultB: ChatModelResult = invoker.getModel(configB);

          // Instance half: distinct cached clients, not the first conversation's
          // instance reused.
          expect(resultA).not.toBe(resultB);
          expect(resultA.model).not.toBe(resultB.model);
          // And memoization still works WITHIN one sessionId.
          expect(invoker.getModel(configA)).toBe(resultA);

          // Wire half: each instance's fetch closure carries its own session_id.
          expect(mockChatOpenAI).toHaveBeenCalledTimes(2);
          const fetchFor = (
            callIndex: number
          ): ((url: string, init?: RequestInit) => Promise<Response>) => {
            const callArgs = mockChatOpenAI.mock.calls[callIndex]?.[0] as {
              configuration?: { fetch?: (url: string, init?: RequestInit) => Promise<Response> };
            };
            const fetchFn = callArgs?.configuration?.fetch;
            expect(fetchFn).toBeInstanceOf(Function);
            return fetchFn!;
          };

          const wireSessionId = async (
            fetchFn: (url: string, init?: RequestInit) => Promise<Response>
          ): Promise<unknown> => {
            const before = fetchSpy.mock.calls.length;
            await fetchFn('https://openrouter.ai/api/v1/chat/completions', {
              method: 'POST',
              body: JSON.stringify({
                model: 'anthropic/claude-sonnet-4',
                messages: [{ role: 'system', content: 'sys' }],
              }),
            });
            const init = fetchSpy.mock.calls[before]?.[1] as RequestInit;
            const parsed = JSON.parse(init.body as string) as Record<string, unknown>;
            return parsed.session_id;
          };

          const sessionIdA = await wireSessionId(fetchFor(0));
          const sessionIdB = await wireSessionId(fetchFor(1));

          expect(sessionIdA).toBe('chan-A');
          expect(sessionIdB).toBe('chan-B');
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it('shares one instance across sessionIds when the gate is off, no session_id', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );

      try {
        await withRealModelFactory(async () => {
          // Non-anthropic id: promptCacheGateFires is false, so the sessionId must
          // neither split the cache key nor reach the wire body.
          const base: ModelConfig = {
            modelName: 'z-ai/glm-5.3',
            apiKey: 'byok-key-1234567890',
            promptCaching: true,
          };
          const configA: ModelConfig = { ...base, sessionId: 'chan-A' };
          const configB: ModelConfig = { ...base, sessionId: 'chan-B' };

          const resultA: ChatModelResult = invoker.getModel(configA);
          const resultB: ChatModelResult = invoker.getModel(configB);

          expect(resultB).toBe(resultA);
          expect(mockChatOpenAI).toHaveBeenCalledTimes(1);

          const callArgs = mockChatOpenAI.mock.calls[0]?.[0] as {
            configuration?: { fetch?: (url: string, init?: RequestInit) => Promise<Response> };
          };
          const fetchFn = callArgs?.configuration?.fetch;
          expect(fetchFn).toBeInstanceOf(Function);
          await fetchFn!('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            body: JSON.stringify({
              model: 'z-ai/glm-5.3',
              messages: [{ role: 'system', content: 'sys' }],
            }),
          });
          const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
          const parsed = JSON.parse(init.body as string) as Record<string, unknown>;
          expect(parsed).not.toHaveProperty('session_id');
        });
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  describe('getModel — API-key cache isolation (real ModelFactory path)', () => {
    it('gives two keys sharing a long prefix distinct instances, each built with its own key', async () => {
      await withRealModelFactory(async () => {
        // Same model and params, keys differing only past a shared prefix (as
        // two vendor keys do): a cache key built from the prefix would hand the
        // second caller the first caller's client, apiKey baked in.
        const base: ModelConfig = { modelName: 'z-ai/glm-5.3' };
        const keyA = 'fixture-key-shared-prefix-aaaa1111';
        const keyB = 'fixture-key-shared-prefix-bbbb2222';

        const resultA: ChatModelResult = invoker.getModel({ ...base, apiKey: keyA });
        const resultB: ChatModelResult = invoker.getModel({ ...base, apiKey: keyB });

        expect(resultB).not.toBe(resultA);
        expect(mockChatOpenAI).toHaveBeenCalledTimes(2);
        const builtKey = (callIndex: number): unknown =>
          (mockChatOpenAI.mock.calls[callIndex]?.[0] as { apiKey?: string } | undefined)?.apiKey;
        expect(builtKey(0)).toBe(keyA);
        expect(builtKey(1)).toBe(keyB);
      });
    });
  });

  describe('invokeWithRetry', () => {
    it('should invoke model successfully on first attempt', async () => {
      const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'Success!' }));

      const messages: BaseMessage[] = [
        new SystemMessage('You are a helpful assistant'),
        new HumanMessage('Hello'),
      ];

      const result = await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      expect(result.content).toBe('Success!');
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
      expect(mockModel.invoke).toHaveBeenCalledWith(messages, expect.any(Object));
    });

    it('should call extractAndPopulateOpenRouterReasoning with the model.invoke() result', async () => {
      // Regression guard: this is the integration point between
      // ChatOpenAI({__includeRawResponse:true}) (set in ModelFactory) and
      // the helper that reads __raw_response. If a future refactor reorders
      // or removes this call, upstream provider capture and reasoning
      // surfacing in /inspect would silently break.
      const responseMessage = { content: 'Reasoning was extracted', additional_kwargs: {} };
      const mockModel = mockChatModel(vi.fn().mockResolvedValue(responseMessage));

      await invoker.invokeWithRetry({
        model: mockModel,
        messages: [new HumanMessage('Hello')],
        modelName: 'test-model',
      });

      expect(mockExtractReasoning).toHaveBeenCalledTimes(1);
      expect(mockExtractReasoning).toHaveBeenCalledWith(responseMessage, true);
    });

    it('should call extractAndPopulateOpenRouterReasoning AFTER model.invoke() (correct ordering)', async () => {
      // Stronger guard: verify the call order. logFinishReason and the empty-
      // response retry guard read response.additional_kwargs.* fields that
      // the extractor populates, so the extractor MUST run before either of
      // those — otherwise the reasoning fields aren't yet attached when those
      // consumers read them.
      const callOrder: string[] = [];
      const responseMessage = { content: 'Hi', additional_kwargs: {} };
      const mockModel = mockChatModel(
        vi.fn().mockImplementation(async () => {
          callOrder.push('model.invoke');
          return responseMessage;
        })
      );
      mockExtractReasoning.mockImplementation((msg: unknown) => {
        callOrder.push('extractor');
        return msg;
      });

      await invoker.invokeWithRetry({
        model: mockModel,
        messages: [new HumanMessage('Hello')],
        modelName: 'test-model',
      });

      expect(callOrder).toEqual(['model.invoke', 'extractor']);
    });

    describe('expectsRawResponse threading (discriminated by the flag, not the model name)', () => {
      // These three tests wire mockExtractReasoning to the REAL extractor
      // implementation (not the identity stub the rest of the file uses) so
      // the real `logger.warn` gate in extractOpenRouterReasoning.ts actually
      // runs — a name-keyed regression in either LLMInvoker or the extractor
      // itself will surface here as a wrong warn/no-warn outcome.
      async function useRealExtractor(): Promise<void> {
        const actual = await vi.importActual<
          typeof import('./modelFactory/extractOpenRouterReasoning.js')
        >('./modelFactory/extractOpenRouterReasoning.js');
        mockExtractReasoning.mockImplementation((msg: unknown, expectsRawResponse?: boolean) =>
          actual.extractAndPopulateOpenRouterReasoning(msg as BaseMessage, expectsRawResponse)
        );
      }

      function noRawResponseMessage(): {
        content: string;
        additional_kwargs: object;
        response_metadata: object;
      } {
        return {
          content: 'some content',
          additional_kwargs: {},
          response_metadata: { finish_reason: 'stop' },
        };
      }

      it('warns when expectsRawResponse is true for a z-ai/-prefixed model (not gated on model name)', async () => {
        await useRealExtractor();
        const mockModel = mockChatModel(vi.fn().mockResolvedValue(noRawResponseMessage()));

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'z-ai/glm-5',
          expectsRawResponse: true,
        });

        expect(mockLoggerWarn).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('Expected __raw_response')
        );
      });

      it('does not warn when expectsRawResponse is false for a bare (non z-ai/) model name', async () => {
        await useRealExtractor();
        const mockModel = mockChatModel(vi.fn().mockResolvedValue(noRawResponseMessage()));

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'glm-5',
          expectsRawResponse: false,
        });

        expect(mockLoggerWarn).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('Expected __raw_response')
        );
      });

      it('defaults expectsRawResponse to true when omitted from options', async () => {
        await useRealExtractor();
        const mockModel = mockChatModel(vi.fn().mockResolvedValue(noRawResponseMessage()));

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'test-model',
        });

        expect(mockLoggerWarn).toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('Expected __raw_response')
        );
      });
    });

    it('should pass getErrorLogContext as getErrorContext to withRetry', async () => {
      const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'Success!' }));

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      expect(mockWithRetry).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({
          getErrorContext: expect.any(Function),
        })
      );
    });

    it('the 429-storm terminal error classifies quota even when the LAST attempt aborted', async () => {
      // The masked-as-timeout prod shape: an early attempt sees a clean 429
      // (the CAUSE), the final attempt dies of the per-attempt abort (the
      // SYMPTOM). The thrown RetryError must carry the 429 as lastError so
      // classifyQuotaFailure fires the reactive retarget downstream.
      vi.useFakeTimers();

      const rateLimited = new Error('429 Too Many Requests: rate limit exceeded');
      const aborted = Object.assign(new Error('Request was aborted.'), { name: 'AbortError' });
      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce(rateLimited)
          .mockRejectedValueOnce(aborted)
          .mockRejectedValueOnce(aborted)
      );

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages: [new HumanMessage('Hello')],
        modelName: 'test-model',
      });
      const assertion = expect(promise).rejects.toThrow(RetryError);
      await vi.runAllTimersAsync();
      await assertion;

      const thrown = (await promise.catch((e: unknown) => e)) as RetryError;
      expect(thrown.lastError).toBe(rateLimited);
      expect(classifyQuotaFailure(thrown)).toBe(ApiErrorCategory.RATE_LIMIT);

      vi.useRealTimers();
    });

    it('warns with the model name when an error classifies ROUTING_EXHAUSTED', async () => {
      // Observability seam for routing exhaustion: usually an outage, but a
      // config-induced exhaustion (a pin/deny draining every host) persists
      // until the routing tables change. One warn per failed invocation,
      // category + model only — never message content or body.
      vi.useFakeTimers();

      const routingExhausted = new Error('404 No allowed providers are available for this model');
      const mockModel = mockChatModel(vi.fn().mockRejectedValue(routingExhausted));

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages: [new HumanMessage('Hello')],
        modelName: 'z-ai/glm-5.3-flash',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow(RetryError);
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { category: ApiErrorCategory.ROUTING_EXHAUSTED, model: 'z-ai/glm-5.3-flash' },
        'OpenRouter routing exhausted: no eligible host for model'
      );

      vi.useRealTimers();
    });

    it.each([
      ['a cacheKeyId', 'user:111111111111111111'],
      ['an empty cacheKeyId', ''],
    ])(
      'emits the routing-exhausted warn exactly once across retries with %s',
      async (_label, cacheKeyId) => {
        vi.useFakeTimers();

        const invokeMock = vi
          .fn()
          .mockRejectedValue(new Error('404 No allowed providers are available for this model'));
        const mockModel = mockChatModel(invokeMock);

        const promise = invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'z-ai/glm-5.3-flash',
          cacheKeyId,
        });
        const assertion = expect(promise).rejects.toThrow(RetryError);
        await vi.runAllTimersAsync();
        await assertion;

        // Retries really happened, yet the warn is per failed invocation.
        expect(invokeMock.mock.calls.length).toBeGreaterThan(1);
        const routingWarns = mockLoggerWarn.mock.calls.filter(
          call => call[1] === 'OpenRouter routing exhausted: no eligible host for model'
        );
        expect(routingWarns).toHaveLength(1);

        vi.useRealTimers();
      }
    );

    it('classifies a zero-choices 200 as EMPTY_RESPONSE through the guarded seam (retries, then RetryError)', async () => {
      vi.useFakeTimers();

      // Bypass the invoke-adapter: drive the generate seam directly with the
      // zero-choices success shape the guard exists to catch.
      const mockModel = {
        generate: vi.fn().mockResolvedValue({ generations: [[]] }),
      } as unknown as BaseChatModel;

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages: [new HumanMessage('Hello')],
        modelName: 'test-model',
      });
      const assertion = expect(promise).rejects.toThrow(RetryError);
      await vi.runAllTimersAsync();
      await assertion;

      const thrown = (await promise.catch((e: unknown) => e)) as RetryError;
      expect(parseApiError(thrown.lastError).category).toBe(ApiErrorCategory.EMPTY_RESPONSE);

      vi.useRealTimers();
    });

    it('should retry on transient ECONNRESET error', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce({ code: 'ECONNRESET', message: 'Connection reset' })
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // Fast-forward through retry delay
      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on transient ETIMEDOUT error', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce({ code: 'ETIMEDOUT', message: 'Timeout' })
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on transient ENOTFOUND error', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce({ code: 'ENOTFOUND', message: 'Not found' })
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should handle transient error in error message string', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce(new Error('Network error: ECONNRESET occurred'))
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on AbortError (DOMException from timeout)', async () => {
      vi.useFakeTimers();

      // Create a proper DOMException with name='AbortError'
      const abortError = new Error('This operation was aborted');
      abortError.name = 'AbortError';

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce(abortError)
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should fast-fail on permanent errors (no retry)', async () => {
      // Permanent errors like authentication errors should NOT be retried
      const mockModel = mockChatModel(vi.fn().mockRejectedValue(new Error('API key invalid')));

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      // Should fail immediately without retrying
      await expect(
        invoker.invokeWithRetry({ model: mockModel, messages, modelName: 'test-model' })
      ).rejects.toThrow();

      // Only called once because permanent errors fast-fail
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
    });

    it('should fast-fail on 402 quota exceeded error', async () => {
      const mockModel = mockChatModel(
        vi.fn().mockRejectedValue({ status: 402, message: 'Quota exceeded' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      await expect(
        invoker.invokeWithRetry({ model: mockModel, messages, modelName: 'test-model' })
      ).rejects.toThrow();

      // Only called once because quota exceeded is permanent
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
    });

    it('should fast-fail on daily limit error message', async () => {
      const mockModel = mockChatModel(
        vi.fn().mockRejectedValue(new Error('50 requests per day limit reached'))
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      await expect(
        invoker.invokeWithRetry({ model: mockModel, messages, modelName: 'test-model' })
      ).rejects.toThrow();

      // Only called once because daily limit is permanent
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
    });

    it('should throw after max retries exhausted', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi.fn().mockRejectedValue({ code: 'ECONNRESET', message: 'Connection reset' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // Attach rejection handler BEFORE advancing timers to avoid unhandled rejection warning
      const rejectionPromise = expect(promise).rejects.toThrow();

      // Fast-forward through all retry attempts
      await vi.runAllTimersAsync();

      // Await the rejection
      await rejectionPromise;

      // Should be called: RETRY_CONFIG.MAX_ATTEMPTS = 3 (1 initial + 2 retries)
      expect(mockModel.invoke).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
    });

    it('should use exponential backoff for retries', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockRejectedValueOnce({ code: 'ECONNRESET' })
          .mockRejectedValueOnce({ code: 'ECONNRESET' })
          .mockResolvedValueOnce({ content: 'Success' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // First retry: 2^0 * 1000ms = 1000ms
      await vi.advanceTimersByTimeAsync(1000);

      // Second retry: 2^1 * 1000ms = 2000ms
      await vi.advanceTimersByTimeAsync(2000);

      const result = await promise;

      expect(result.content).toBe('Success');
      expect(mockModel.invoke).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
    });

    it('should respect global timeout', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });

      // Mock TIMEOUTS.LLM_INVOCATION to a lower value to make the test faster
      // and allow the global timeout to trigger before all retry attempts complete
      const originalLLMTimeout = TIMEOUTS.LLM_INVOCATION;
      (TIMEOUTS as any).LLM_INVOCATION = 105000; // 105s

      try {
        // Mock a model that takes 70s per call and always fails with transient error
        // Timeline: globalTimeoutMs = 105000ms (mocked)
        // - Attempt 1 at 0ms: invoke (70s), fails, retry delay 1s -> elapsed 71s
        // - Attempt 2 at 71s: invoke (70s), fails, retry delay 2s -> elapsed 143s
        // - Attempt 3 at 143s: timeout check (143s >= 105s) -> THROWS global timeout
        const mockModel = mockChatModel(
          vi.fn().mockImplementation(
            () =>
              new Promise((_, reject) => {
                // eslint-disable-next-line no-restricted-syntax -- Mocked 70s model latency under vi.useFakeTimers(); flushed by runAllTimersAsync below, not a real delay
                setTimeout(() => reject({ code: 'ETIMEDOUT', message: 'Timeout' }), 70000);
              })
          )
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const promise = invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        // Attach rejection handler BEFORE advancing timers to avoid unhandled rejection warning
        const rejectionPromise = expect(promise).rejects.toThrow(/exceeded global timeout/i);

        // Fast-forward through all timers - should trigger global timeout before max retries
        await vi.runAllTimersAsync();

        // Await the rejection
        await rejectionPromise;
      } finally {
        // Restore the original timeout value
        (TIMEOUTS as any).LLM_INVOCATION = originalLLMTimeout;
        vi.useRealTimers();
      }
    });

    it('should pass timeout parameter to model invoke', async () => {
      const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'Success' }));

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      await invoker.invokeWithRetry({ model: mockModel, messages, modelName: 'test-model' });

      expect(mockModel.invoke).toHaveBeenCalledWith(
        messages,
        expect.objectContaining({ timeout: expect.any(Number) })
      );
    });

    it('should retry on empty string response', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockResolvedValueOnce({ content: '' }) // Empty string
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on whitespace-only string response', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockResolvedValueOnce({ content: '   \n\t  ' }) // Whitespace only
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on empty multimodal array response', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockResolvedValueOnce({ content: [] }) // Empty array
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should retry on multimodal array with only empty text blocks', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockResolvedValueOnce({
            content: [{ text: '' }, { text: '  ' }, { text: '\n' }], // All empty/whitespace
          })
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should accept multimodal array with valid text content', async () => {
      const mockModel = mockChatModel(
        vi.fn().mockResolvedValue({
          content: [{ text: 'Part 1' }, { text: ' Part 2' }],
        })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const result = await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      expect(result.content).toEqual([{ text: 'Part 1' }, { text: ' Part 2' }]);
      expect(mockModel.invoke).toHaveBeenCalledTimes(1); // No retry needed
    });

    it('should handle multimodal array with mixed content types', async () => {
      const mockModel = mockChatModel(
        vi.fn().mockResolvedValue({
          content: [
            { text: 'Text part' },
            { type: 'image', data: 'base64...' }, // Non-text content (no 'text' property)
          ],
        })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // Should succeed because there's at least some text content
      expect(mockModel.invoke).toHaveBeenCalledTimes(1);
    });

    it('should throw after max retries on persistent empty responses', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: '' })); // Always empty

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // Attach rejection handler BEFORE advancing timers
      const rejectionPromise = expect(promise).rejects.toThrow();

      await vi.runAllTimersAsync();

      await rejectionPromise;

      // Should retry max attempts (3)
      expect(mockModel.invoke).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
    });

    it('should retry on censored response ("ext" from Gemini safety filters)', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(
        vi
          .fn()
          .mockResolvedValueOnce({ content: 'ext' }) // Censored response
          .mockResolvedValueOnce({ content: 'Success after retry' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      await vi.runAllTimersAsync();

      const result = await promise;

      expect(result.content).toBe('Success after retry');
      expect(mockModel.invoke).toHaveBeenCalledTimes(2);

      vi.useRealTimers();
    });

    it('should throw after max retries on persistent censored responses', async () => {
      vi.useFakeTimers();

      const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'ext' })); // Always censored

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      // Attach rejection handler BEFORE advancing timers
      // The retry service wraps errors in RetryError after exhausting attempts
      const rejectionPromise = expect(promise).rejects.toThrow(/failed after 3 attempts/);

      await vi.runAllTimersAsync();

      await rejectionPromise;

      // Should retry max attempts (3)
      expect(mockModel.invoke).toHaveBeenCalledTimes(3);

      vi.useRealTimers();
    });

    it('should not retry on "ext" as part of valid response content', async () => {
      const mockModel = mockChatModel(
        vi.fn().mockResolvedValue({ content: 'The file has a .ext extension' })
      );

      const messages: BaseMessage[] = [new HumanMessage('Hello')];

      const result = await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'test-model',
      });

      expect(result.content).toBe('The file has a .ext extension');
      expect(mockModel.invoke).toHaveBeenCalledTimes(1); // No retry needed
    });

    describe('usage logging reads usage_metadata (not response_metadata.usage)', () => {
      // response_metadata.usage is only populated when the provider returns a
      // truthy system_fingerprint — OpenRouter generally does not, so reading
      // it logged undefined token counts on the dominant route. These tests pin
      // the switch to LangChain's normalized usage_metadata, including the
      // cache-read field the caching epic measures.
      it('logs promptTokens/cachedPromptTokens from usage_metadata on the length-finish warn', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Truncated response',
            response_metadata: { finish_reason: 'length' },
            usage_metadata: {
              input_tokens: 100,
              output_tokens: 5,
              total_tokens: 105,
              input_token_details: { cache_read: 80 },
            },
          })
        );

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'test-model',
        });

        const lengthLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('token limit')
        );
        expect(lengthLog?.[0]).toMatchObject({
          promptTokens: 100,
          completionTokens: 5,
          totalTokens: 105,
          cachedPromptTokens: 80,
        });
      });

      it('logs cachedWriteTokens beside cachedPromptTokens when the provider reports a cache write', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Truncated response',
            response_metadata: { finish_reason: 'length' },
            usage_metadata: {
              input_tokens: 220,
              output_tokens: 5,
              total_tokens: 225,
              input_token_details: { cache_read: 80, cache_creation: 120 },
            },
          })
        );

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'test-model',
        });

        const lengthLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('token limit')
        );
        expect(lengthLog?.[0]).toMatchObject({
          cachedPromptTokens: 80,
          cachedWriteTokens: 120,
        });
      });

      it('leaves cachedWriteTokens undefined (no throw) when input_token_details is absent', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Truncated response',
            response_metadata: { finish_reason: 'length' },
            usage_metadata: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
          })
        );

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'test-model',
        });

        const lengthLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('token limit')
        );
        const logContext = lengthLog?.[0] as Record<string, unknown>;
        expect('cachedWriteTokens' in logContext).toBe(true);
        expect(logContext.cachedWriteTokens).toBeUndefined();
      });

      it('ignores response_metadata.usage (the system_fingerprint-gated dead path)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Truncated response',
            response_metadata: { finish_reason: 'length', usage: { prompt_tokens: 999 } },
            usage_metadata: { input_tokens: 100, output_tokens: 5 },
          })
        );

        await invoker.invokeWithRetry({
          model: mockModel,
          messages: [new HumanMessage('Hello')],
          modelName: 'test-model',
        });

        const lengthLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('token limit')
        );
        expect(lengthLog?.[0]).toMatchObject({ promptTokens: 100 });
        expect(lengthLog?.[0]).not.toMatchObject({ promptTokens: 999 });
      });

      it('extractResponseDiagnostics reports usage_metadata tokens on the empty-response warn', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '',
            response_metadata: { finish_reason: 'stop' },
            usage_metadata: { input_tokens: 250, output_tokens: 0 },
          })
        );

        await expect(
          invoker.invokeWithRetry({
            model: mockModel,
            messages: [new HumanMessage('Hello')],
            modelName: 'test-model',
            maxAttempts: 1,
          })
        ).rejects.toThrow();

        const emptyLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('Empty response')
        );
        expect(emptyLog?.[0]).toMatchObject({ promptTokens: 250, completionTokens: 0 });
      });
    });

    describe('routed model attribution on the retryable-throw warns', () => {
      // These sites throw a typed LlmResponseError that carries the routed
      // model + finish reason to the failure composer, and from there into
      // the persisted diagnostic record /inspect reads — the throw is now the
      // attribution path a downstream consumer can rely on. The warn log
      // remains the prod attribution path for the log-grep workflow, since it
      // still carries the same fields. For a router alias (openrouter/auto)
      // modelName is the alias, so without routedModel a prod empty_response
      // cannot name the model that actually failed. extractAndPopulateOpenRouterReasoning is
      // mocked to a pass-through here, so these fixtures carry the
      // post-extraction state the helper would have written.
      it('carries routedModel on the empty-response warn', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '',
            response_metadata: {
              finish_reason: 'stop',
              openrouter: { model: 'deepseek/deepseek-v3.2' },
            },
          })
        );

        const rejection = await invoker
          .invokeWithRetry({
            model: mockModel,
            messages: [new HumanMessage('Hello')],
            modelName: 'openrouter/auto',
            maxAttempts: 1,
          })
          .then(
            () => undefined,
            (err: unknown) => err
          );

        expect(rejection).toBeInstanceOf(RetryError);
        const lastError = (rejection as RetryError).lastError;
        expect(lastError).toBeInstanceOf(LlmResponseError);
        expect((lastError as LlmResponseError).routedModel).toBe('deepseek/deepseek-v3.2');
        expect((lastError as LlmResponseError).finishReason).toBe('stop');

        const emptyLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('Empty response')
        );
        expect(emptyLog?.[0]).toMatchObject({
          modelName: 'openrouter/auto',
          routedModel: 'deepseek/deepseek-v3.2',
        });
      });

      it('carries routedModel on the provider-error finish warn', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '.',
            response_metadata: {
              finish_reason: 'error',
              openrouter: {
                model: 'deepseek/deepseek-v3.2',
                providerError: { message: 'Upstream provider dropped the stream', code: 502 },
              },
            },
          })
        );

        const rejection = await invoker
          .invokeWithRetry({
            model: mockModel,
            messages: [new HumanMessage('Hello')],
            modelName: 'openrouter/auto',
            maxAttempts: 1,
          })
          .then(
            () => undefined,
            (err: unknown) => err
          );

        expect(rejection).toBeInstanceOf(RetryError);
        const lastError = (rejection as RetryError).lastError;
        expect(lastError).toBeInstanceOf(LlmResponseError);
        expect((lastError as LlmResponseError).routedModel).toBe('deepseek/deepseek-v3.2');
        expect((lastError as LlmResponseError).finishReason).toBe('error');

        const providerErrorLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('error finish_reason')
        );
        expect(providerErrorLog?.[0]).toMatchObject({
          modelName: 'openrouter/auto',
          routedModel: 'deepseek/deepseek-v3.2',
          providerErrorDetail: 'code 502: Upstream provider dropped the stream',
        });
      });

      it('omits routedModel when the payload carried no model field', async () => {
        // Non-OpenRouter routes never populate response_metadata.openrouter at
        // all. The field goes out undefined rather than a placeholder string, so
        // nothing downstream mistakes "unknown" for a real model id.
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '',
            response_metadata: { finish_reason: 'stop' },
          })
        );

        const rejection = await invoker
          .invokeWithRetry({
            model: mockModel,
            messages: [new HumanMessage('Hello')],
            modelName: 'google/gemini-pro',
            maxAttempts: 1,
          })
          .then(
            () => undefined,
            (err: unknown) => err
          );

        expect(rejection).toBeInstanceOf(RetryError);
        const lastError = (rejection as RetryError).lastError;
        expect(lastError).toBeInstanceOf(LlmResponseError);
        expect((lastError as LlmResponseError).routedModel).toBeUndefined();
        expect((lastError as LlmResponseError).finishReason).toBe('stop');

        const emptyLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('Empty response')
        );
        expect(emptyLog?.[0]).toBeDefined();
        expect((emptyLog?.[0] as Record<string, unknown>).routedModel).toBeUndefined();
      });

      it('carries routedModel and finishReason on the censored-response warn', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: ERROR_MESSAGES.CENSORED_RESPONSE_TEXT,
            response_metadata: {
              finish_reason: 'stop',
              openrouter: { model: 'deepseek/deepseek-v3.2' },
            },
          })
        );

        const rejection = await invoker
          .invokeWithRetry({
            model: mockModel,
            messages: [new HumanMessage('Hello')],
            modelName: 'openrouter/auto',
            maxAttempts: 1,
          })
          .then(
            () => undefined,
            (err: unknown) => err
          );

        expect(rejection).toBeInstanceOf(RetryError);
        const lastError = (rejection as RetryError).lastError;
        expect(lastError).toBeInstanceOf(LlmResponseError);
        expect((lastError as LlmResponseError).routedModel).toBe('deepseek/deepseek-v3.2');
        expect((lastError as LlmResponseError).finishReason).toBe('stop');

        const censoredLog = mockLoggerWarn.mock.calls.find(call =>
          (call[1] as string)?.includes('censored response')
        );
        expect(censoredLog?.[0]).toMatchObject({
          modelName: 'openrouter/auto',
          routedModel: 'deepseek/deepseek-v3.2',
          provider: 'openrouter',
        });
        expect(censoredLog?.[0]).not.toHaveProperty('responseContent');
      });
    });

    describe('reasoning model support', () => {
      it('should pass messages through unchanged for the deprecated o-series (transform deleted)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({ content: 'Reasoning response' })
        );

        // 'openai/o1-preview' is the exact name that used to trigger the
        // system→user rewrite. The o-series is deprecated and the transform is
        // gone — the system message must reach the model intact.
        const messages: BaseMessage[] = [
          new SystemMessage('System rules'),
          new HumanMessage('Hello'),
        ];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'openai/o1-preview',
        });

        expect(result.content).toBe('Reasoning response');
        expect(mockModel.invoke).toHaveBeenCalledTimes(1);
        const sentMessages = (mockModel.invoke as ReturnType<typeof vi.fn>).mock
          .calls[0][0] as BaseMessage[];
        expect(sentMessages).toHaveLength(2);
        expect(sentMessages[0]).toBeInstanceOf(SystemMessage);
        expect(sentMessages[0].content).toBe('System rules');
      });

      it('should detect and log reasoning model type for Claude thinking models', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({ content: 'Claude thinking response' })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude-3-7-sonnet:thinking',
        });

        expect(result.content).toBe('Claude thinking response');
        expect(mockModel.invoke).toHaveBeenCalledTimes(1);
      });

      it('should NOT strip thinking tags (delegated to ResponsePostProcessor)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '<thinking>Let me think about this...</thinking>Here is my answer.',
            additional_kwargs: {},
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        // LLMInvoker no longer strips tags — ResponsePostProcessor handles extraction
        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude-3-7-sonnet:thinking',
        });

        // Tags preserved for downstream extraction by ResponsePostProcessor
        expect(result.content).toBe(
          '<thinking>Let me think about this...</thinking>Here is my answer.'
        );
      });

      it('should preserve response if no thinking tags present', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Just a normal response',
            additional_kwargs: { key: 'value' },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude-3-7-sonnet:thinking',
        });

        expect(result.content).toBe('Just a normal response');
        // Should return original response, not create new AIMessage
        expect(result.additional_kwargs).toEqual({ key: 'value' });
      });

      it('should preserve multimodal array content for reasoning model response', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: [{ text: '<thinking>Analyzing...</thinking>' }, { text: 'The answer is 42.' }],
            additional_kwargs: {},
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('What is 6*7?')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude-3-7-sonnet:thinking',
        });

        // Content preserved as-is — ResponsePostProcessor handles extraction
        expect(result.content).toEqual([
          { text: '<thinking>Analyzing...</thinking>' },
          { text: 'The answer is 42.' },
        ]);
      });

      it('should handle array content blocks with non-text elements', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: [{ type: 'image', data: 'base64...' }, { text: 'Image description' }],
            additional_kwargs: {},
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Describe this')];

        // Use standard model - no thinking tag stripping
        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'openai/gpt-4',
        });

        // Should pass through unchanged for standard models
        expect(result.content).toEqual([
          { type: 'image', data: 'base64...' },
          { text: 'Image description' },
        ]);
      });

      it('should not strip thinking tags for standard (non-reasoning) models', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '<thinking>This is valid content</thinking>',
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'openai/gpt-4',
        });

        // Standard models should preserve thinking tags
        expect(result.content).toBe('<thinking>This is valid content</thinking>');
      });

      it('should preserve Gemini thinking model content for downstream extraction', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '<thinking>Working on it</thinking>The result is here.',
            additional_kwargs: {},
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        // Gemini thinking pattern — tags preserved for ResponsePostProcessor
        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'google/gemini-2.0-flash-thinking',
        });

        expect(result.content).toBe('<thinking>Working on it</thinking>The result is here.');
      });
    });

    describe('finish_reason logging', () => {
      /**
       * Tests for logFinishReason method - logs completion quality for diagnostics.
       * This helps identify models that fail to emit stop tokens (hallucinated turn bug).
       */

      it('should log debug when no response_metadata available', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Response without metadata',
            // No response_metadata
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        // Should complete successfully even without metadata
        expect(mockModel.invoke).toHaveBeenCalledTimes(1);
      });

      it('should warn with finishReason and modelName fields when finish_reason is length', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Truncated response...',
            response_metadata: {
              finish_reason: 'length',
              usage: { prompt_tokens: 100, completion_tokens: 4096, total_tokens: 4196 },
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        expect(result.content).toBe('Truncated response...');
        expect(mockModel.invoke).toHaveBeenCalledTimes(1);
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          expect.objectContaining({ modelName: 'test-model', finishReason: 'length' }),
          expect.stringContaining('token limit')
        );
        expect(mockLoggerInfo).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.stringContaining('WARNING:')
        );
      });

      it('should log debug when finish_reason is stop (natural completion)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Complete response',
            response_metadata: {
              finish_reason: 'stop',
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        expect(result.content).toBe('Complete response');
      });

      it('should log debug when finish_reason is end_turn (Anthropic)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Complete response from Claude',
            response_metadata: {
              finish_reason: 'end_turn',
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude-sonnet',
        });

        expect(result.content).toBe('Complete response from Claude');
      });

      it('should log debug when finish_reason is STOP (uppercase from some providers)', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Complete response',
            response_metadata: {
              finish_reason: 'STOP',
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'google/gemini-pro',
        });

        expect(result.content).toBe('Complete response');
      });

      it('should handle Anthropic stop_reason field name', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Complete response',
            response_metadata: {
              stop_reason: 'end_turn', // Anthropic uses stop_reason instead of finish_reason
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'anthropic/claude',
        });

        expect(result.content).toBe('Complete response');
      });

      it('should handle Google finishReason camelCase field name', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Complete response',
            response_metadata: {
              finishReason: 'STOP', // Google uses camelCase
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'google/gemini-pro',
        });

        expect(result.content).toBe('Complete response');
      });

      it('throws retryable on finish_reason "error" — a provider failure inside a 200', async () => {
        // The prod shape: OpenRouter returns 200 with finish_reason 'error'
        // and partial (single-character) content when the upstream provider
        // dies mid-generation. The content passes the emptiness guard, so
        // without the error-finish guard it would be delivered and stored.
        vi.useFakeTimers();

        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: '.',
            response_metadata: {
              finish_reason: 'error',
              usage: { prompt_tokens: 54810, completion_tokens: 1 },
              // Post-extraction state: the OpenRouter extractor captured the
              // provider's failure detail before deleting __raw_response —
              // exercised here so the guard's warn-log detail path runs.
              openrouter: {
                providerError: { message: 'Upstream provider dropped the stream', code: 502 },
              },
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const promise = invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-5.2',
        });

        // Attach rejection handler BEFORE advancing timers. Retry exhaustion
        // wraps the underlying failure in RetryError — assert on lastError,
        // where the stable provider-failure message lives.
        const rejection = promise.catch((err: unknown) => err);
        await vi.runAllTimersAsync();
        const thrown = await rejection;

        expect(thrown).toBeInstanceOf(RetryError);
        expect(((thrown as RetryError).lastError as Error).message).toBe(
          ERROR_MESSAGES.PROVIDER_ERROR_FINISH
        );
        // Full retry budget consumed — the throw classifies retryable, so a
        // different upstream host gets a chance on each attempt.
        expect(mockModel.invoke).toHaveBeenCalledTimes(3);

        vi.useRealTimers();
      });

      it('recovers when a retry after an error finish succeeds', async () => {
        vi.useFakeTimers();

        const mockModel = mockChatModel(
          vi
            .fn()
            .mockResolvedValueOnce({
              content: '.',
              response_metadata: { finish_reason: 'error' },
            })
            .mockResolvedValueOnce({
              content: 'Full response from a healthier provider',
              response_metadata: { finish_reason: 'stop' },
            })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const promise = invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-5.2',
        });
        await vi.runAllTimersAsync();
        const result = await promise;

        expect(result.content).toBe('Full response from a healthier provider');
        expect(mockModel.invoke).toHaveBeenCalledTimes(2);

        vi.useRealTimers();
      });

      it('does NOT throw on finish_reason "content_filter" (guard scoped to error only)', async () => {
        // content_filter is a policy outcome, not a provider failure — a
        // retry would not help, and its handling is a separate decision.
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Partial but deliverable response',
            response_metadata: { finish_reason: 'content_filter' },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        expect(result.content).toBe('Partial but deliverable response');
        expect(mockModel.invoke).toHaveBeenCalledTimes(1);
      });

      it('should log info for unknown finish_reason values', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Response with unusual finish',
            response_metadata: {
              finish_reason: 'content_filter', // Unknown/unusual reason
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        expect(result.content).toBe('Response with unusual finish');
      });

      it('should include token usage in log context when available', async () => {
        const mockModel = mockChatModel(
          vi.fn().mockResolvedValue({
            content: 'Response with usage stats',
            response_metadata: {
              finish_reason: 'stop',
              usage: {
                prompt_tokens: 150,
                completion_tokens: 200,
                total_tokens: 350,
              },
            },
          })
        );

        const messages: BaseMessage[] = [new HumanMessage('Hello')];

        const result = await invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'test-model',
        });

        expect(result.content).toBe('Response with usage stats');
      });
    });
  });

  describe('rate-limit cache integration', () => {
    it('skips the LLM call when cache says (cacheKeyId, model) is rate-limited', async () => {
      // Cache reports an active rate-limit window
      const cachedResetMs = Date.now() + 3600 * 1000;
      mockIsRateLimited.mockResolvedValueOnce({
        rateLimited: true,
        resetMs: cachedResetMs,
        ttlSeconds: 3600,
      });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn();
      const mockModel = mockChatModel(mockInvoke);

      // Stronger assertion than `.toThrow()`: the synthetic short-circuit error
      // MUST carry the same shape downstream consumers see for real 429s. If
      // `shortCircuitOnCachedRateLimit` ever stops constructing this shape
      // (e.g., a refactor swaps the ApiError builder), every caller's error
      // handling silently regresses. The shape includes `info.rateLimitResetMs`
      // populated from the cache so callers can surface wait-time UX.
      await expect(
        invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-4.5-air:free',
          cacheKeyId: 'user:111111111111111111',
        })
      ).rejects.toMatchObject({
        message: 'Rate limit cached',
        info: expect.objectContaining({
          rateLimitResetMs: cachedResetMs,
          // The synthetic short-circuit MUST advertise PERMANENT + shouldRetry=false
          // so future callers using `shouldRetryError()` don't re-enter the cache
          // → throw → loop. The cache hit represents a deterministic block until
          // the reset window, not a transient error worth retrying.
          shouldRetry: false,
          type: ApiErrorType.PERMANENT,
          // Stable sentinel referenceId: a generated ID would point to a fake
          // error object with no upstream call to trace. The sentinel makes it
          // unambiguous in logs/support that the reference traces to cache logic.
          referenceId: 'rate-limit-cache-hit',
        }),
      });

      // model.invoke should NOT have been called — short-circuit happened first
      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('skips cache integration entirely when cacheKeyId is empty', async () => {
      // Even if cache somehow says rate-limited, an empty cacheKeyId opts out
      mockIsRateLimited.mockResolvedValueOnce({
        rateLimited: true,
        resetMs: Date.now() + 3600 * 1000,
        ttlSeconds: 3600,
      });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn().mockResolvedValue({ content: 'ok' });
      const mockModel = mockChatModel(mockInvoke);

      await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.5-air:free',
        cacheKeyId: '',
      });

      expect(mockIsRateLimited).not.toHaveBeenCalled();
      expect(mockInvoke).toHaveBeenCalled();
    });

    it('writes to cache on 429 with X-RateLimit-Reset header', async () => {
      vi.useFakeTimers();

      const resetMs = Date.now() + 3600 * 1000;
      const messages: BaseMessage[] = [new HumanMessage('test')];
      // Simulate a real LangChain 429 with the OpenRouter envelope shape
      const error = Object.assign(new Error('Rate limit exceeded'), {
        status: 429,
        error: {
          metadata: {
            headers: {
              'X-RateLimit-Reset': String(resetMs),
            },
          },
        },
      });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.5-air:free',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      // Cache write now persists the original error context (category +
      // user message + technical message) so synthetic short-circuits at
      // read time can replay the exact context the user would have seen
      // on a real upstream 429. expect.objectContaining lets future
      // additions to the persisted context not break this assertion.
      expect(mockMarkRateLimited).toHaveBeenCalledWith(
        expect.objectContaining({
          cacheKeyId: 'user:111111111111111111',
          model: 'z-ai/glm-4.5-air:free',
          resetTimestampMs: resetMs,
          category: ApiErrorCategory.RATE_LIMIT,
          userMessage: expect.any(String),
          technicalMessage: expect.any(String),
        })
      );

      vi.useRealTimers();
    });

    it('falls back to a 15-minute cooldown when a 429 lacks a reset header', async () => {
      // Without this fallback, header-less 429s burned three full retry
      // attempts every time. Some upstream 429 paths (e.g., Google AI
      // Studio free-tier through OpenRouter) omit X-RateLimit-Reset
      // entirely. The default cooldown bounds the retry storm to one full
      // attempt + cached short-circuit until the cooldown expires.
      vi.useFakeTimers();
      const nowMs = Date.now();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('Rate limit exceeded'), { status: 429 });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.5-air:free',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      // Fake-time advances during retries (initialDelay + backoff), so the
      // actual resetTimestampMs is `nowMs + retryDrift + 15min`. Assert the
      // call shape, then check resetTimestampMs falls within the expected
      // window (15min target + up to 60s of retry drift).
      expect(mockMarkRateLimited).toHaveBeenCalledTimes(1);
      const [callArgs] = mockMarkRateLimited.mock.calls[0];
      expect(callArgs).toMatchObject({
        cacheKeyId: 'user:111111111111111111',
        model: 'z-ai/glm-4.5-air:free',
        category: ApiErrorCategory.RATE_LIMIT,
      });
      expect(callArgs.resetTimestampMs).toBeGreaterThanOrEqual(nowMs + 15 * 60 * 1000);
      expect(callArgs.resetTimestampMs).toBeLessThanOrEqual(nowMs + 15 * 60 * 1000 + 60 * 1000);

      vi.useRealTimers();
    });

    it('does not write to cache for non-429 errors', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('Server error'), { status: 500 });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.5-air:free',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkRateLimited).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('credit-exhaustion cache integration', () => {
    it('skips the LLM call when cache says cacheKeyId is credit-exhausted', async () => {
      const exhaustedAtMs = Date.now() - 600 * 1000; // 10 min ago
      mockIsCreditExhausted.mockResolvedValueOnce({
        exhausted: true,
        exhaustedAtMs,
        ttlSeconds: 3000,
      });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn();
      const mockModel = mockChatModel(mockInvoke);

      // Strong shape assertion: synthetic short-circuit MUST carry the
      // CREDIT_EXHAUSTION category and the stable sentinel referenceId.
      // A regression where the synthetic error loses these would silently
      // surface a generic-quota error to users instead of the sharper
      // "your account is out of credits" message.
      await expect(
        invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-4.7',
          cacheKeyId: 'user:111111111111111111',
        })
      ).rejects.toMatchObject({
        message: 'Credit exhaustion cached',
        info: expect.objectContaining({
          category: ApiErrorCategory.CREDIT_EXHAUSTION,
          shouldRetry: false,
          type: ApiErrorType.PERMANENT,
          referenceId: 'credit-exhaustion-cache-hit',
          // userMessage must explicitly match the CREDIT_EXHAUSTION entry,
          // not the generic QUOTA_EXCEEDED message — the throw site uses
          // an explicit override (not just spread inheritance) to keep
          // category and userMessage from drifting apart if the synthetic
          // message text or pattern matcher ever changes.
          userMessage: expect.stringContaining('https://openrouter.ai/settings/credits'),
        }),
      });

      expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('skips both caches entirely when cacheKeyId is empty', async () => {
      mockIsCreditExhausted.mockResolvedValueOnce({
        exhausted: true,
        exhaustedAtMs: Date.now() - 600 * 1000,
        ttlSeconds: 3000,
      });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn().mockResolvedValue({ content: 'ok' });
      const mockModel = mockChatModel(mockInvoke);

      await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: '',
      });

      expect(mockIsCreditExhausted).not.toHaveBeenCalled();
      expect(mockInvoke).toHaveBeenCalled();
    });

    it('writes to cache on account-level 402 ("never purchased credits")', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(
        new Error(
          '402 Insufficient credits. This account never purchased credits. Make sure your key is on the correct account or org, and if so, purchase more at https://openrouter.ai/settings/credits'
        ),
        { status: 402 }
      );
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkCreditExhausted).toHaveBeenCalledWith({
        cacheKeyId: 'user:111111111111111111',
      });

      vi.useRealTimers();
    });

    it('does NOT write to cache for system bucket on affordable-count 402 (< 1024)', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(
        new Error(
          'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
        ),
        { status: 402 }
      );
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'system',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('writes to cache for user bucket on affordable-count 402 (< 1024)', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(
        new Error(
          'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 937'
        ),
        { status: 402 }
      );
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkCreditExhausted).toHaveBeenCalledWith({
        cacheKeyId: 'user:111111111111111111',
      });

      vi.useRealTimers();
    });

    it('does NOT write to cache on request-level 402 ("can only afford")', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      // Request-level 402 — different remediation (smaller max_tokens), not
      // an account-level credit-exhaustion. Caching this would block valid
      // smaller-budget retries.
      const error = Object.assign(
        new Error(
          '402 Insufficient credits. This request requested up to 65536 tokens, but can only afford 11111.'
        ),
        { status: 402 }
      );
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('does NOT write to cache for non-402 errors', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('Server error'), { status: 500 });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkCreditExhausted).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('credit-exhaustion check runs BEFORE rate-limit check', async () => {
      // Both caches return hits. The credit-exhaustion error must surface
      // because it represents a worse (account-wide) failure mode than a
      // per-model rate-limit. Verified by the call order on the mocks.
      mockIsCreditExhausted.mockResolvedValueOnce({
        exhausted: true,
        exhaustedAtMs: Date.now() - 600 * 1000,
        ttlSeconds: 3000,
      });
      mockIsRateLimited.mockResolvedValueOnce({
        rateLimited: true,
        resetMs: Date.now() + 3600 * 1000,
        ttlSeconds: 3600,
      });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn();
      const mockModel = mockChatModel(mockInvoke);

      await expect(
        invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-4.7',
          cacheKeyId: 'user:111111111111111111',
        })
      ).rejects.toMatchObject({
        info: expect.objectContaining({
          category: ApiErrorCategory.CREDIT_EXHAUSTION,
        }),
      });

      // The rate-limit check should NOT even fire — the credit-exhaustion
      // throw happens first and never falls through to the rate-limit guard.
      expect(mockIsCreditExhausted).toHaveBeenCalledTimes(1);
      expect(mockIsRateLimited).not.toHaveBeenCalled();
    });
  });

  describe('invalid-key cache integration', () => {
    it('writes to cache on 401 AUTHENTICATION failure', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('401 Invalid API key provided'), {
        status: 401,
      });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
        provider: AIProvider.OpenRouter,
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).toHaveBeenCalledWith({
        cacheKeyId: 'user:111111111111111111',
      });

      vi.useRealTimers();
    });

    it('does NOT write for a non-OpenRouter 401 (the mark is OpenRouter-scoped)', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('401 Invalid API key provided'), {
        status: 401,
      });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'glm-5.3-flash',
        cacheKeyId: 'user:111111111111111111',
        provider: AIProvider.ZaiCoding,
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('does NOT write when the provider is not threaded (fail-closed gate)', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('401 Invalid API key provided'), {
        status: 401,
      });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('does NOT write for an AUTHENTICATION-category error without a 401 status (message-regex path)', async () => {
      vi.useFakeTimers();

      // No `status` field: parseApiError reaches AUTHENTICATION through the
      // message regexes only. A non-401 (or status-less) authentication
      // error does not say the KEY is bad, so the doom mark must not fire.
      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = new Error('Request was unauthorized — check upstream permissions');
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
        provider: AIProvider.OpenRouter,
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('does NOT write for the system bucket (no reader, no clearer)', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('401 Invalid API key provided'), {
        status: 401,
      });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'system',
        provider: AIProvider.OpenRouter,
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('does NOT write to invalid-key cache for non-AUTHENTICATION errors', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('402 Quota exceeded'), { status: 402 });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: 'user:111111111111111111',
        provider: AIProvider.OpenRouter,
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it('skips invalid-key cache write when cacheKeyId is empty', async () => {
      vi.useFakeTimers();

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const error = Object.assign(new Error('401 Invalid API key provided'), { status: 401 });
      const mockInvoke = vi.fn().mockRejectedValue(error);
      const mockModel = mockChatModel(mockInvoke);

      const promise = invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.7',
        cacheKeyId: '',
      });
      const assertion = expect(promise).rejects.toThrow();
      await vi.runAllTimersAsync();
      await assertion;

      expect(mockMarkKeyInvalid).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('cacheKeyId invariant validation at invokeWithRetry call site', () => {
    // The producer-side `assertValidCacheKeyId` inside `deriveCacheKeyId` is
    // dormant against current outputs by construction, so it doesn't catch
    // callers that bypass the producer and pass arbitrary strings into
    // `InvokeWithRetryOptions.cacheKeyId`. The consumer-side guard inside
    // `invokeWithRetry`'s else branch closes that gap.
    it('does not throw on an invalid `cacheKeyId` shape — warn-only contract', async () => {
      // Cache reports no active block so the call proceeds past the
      // short-circuit guards and exercises the full validation + cache path.
      mockIsCreditExhausted.mockResolvedValueOnce({ exhausted: false });
      mockIsRateLimited.mockResolvedValueOnce({ rateLimited: false });

      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn().mockResolvedValue({ content: 'ok' });
      const mockModel = mockChatModel(mockInvoke);

      await expect(
        invoker.invokeWithRetry({
          model: mockModel,
          messages,
          modelName: 'z-ai/glm-4.5-air:free',
          // Colon-bearing scope that violates the format invariant — this
          // is exactly the future-misuse case the consumer-side guard exists
          // to detect.
          cacheKeyId: 'org:my-team:special',
        })
      ).resolves.toBeDefined();

      // Cache calls still execute — the validator is a non-blocking sentinel,
      // not a control-flow guard. If a future refactor escalates the
      // assertion to a throw, this expectation surfaces the regression.
      expect(mockIsCreditExhausted).toHaveBeenCalledTimes(1);
      expect(mockIsRateLimited).toHaveBeenCalledTimes(1);
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });

    it('does not invoke the validator when cacheKeyId is empty (cache opt-out path)', async () => {
      // The empty-string branch goes through the debug-log path, not the
      // else branch — so the consumer-side `assertValidCacheKeyId` call
      // does not fire. Verified by exercising the empty path and
      // confirming the cache calls don't happen (which would imply the
      // else branch wasn't taken).
      const messages: BaseMessage[] = [new HumanMessage('test')];
      const mockInvoke = vi.fn().mockResolvedValue({ content: 'ok' });
      const mockModel = mockChatModel(mockInvoke);

      await invoker.invokeWithRetry({
        model: mockModel,
        messages,
        modelName: 'z-ai/glm-4.5-air:free',
        cacheKeyId: '',
      });

      expect(mockIsCreditExhausted).not.toHaveBeenCalled();
      expect(mockIsRateLimited).not.toHaveBeenCalled();
      expect(mockInvoke).toHaveBeenCalledTimes(1);
    });
  });
});

describe('defaultRateLimitResetMs', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns now + the default cooldown for RATE_LIMIT', () => {
    // 15 minutes — DEFAULT_RATE_LIMIT_COOLDOWN_MS (module-private constant).
    expect(defaultRateLimitResetMs(ApiErrorCategory.RATE_LIMIT)).toBe(1_000_000 + 15 * 60 * 1000);
  });

  it('returns now + the default cooldown for QUOTA_EXCEEDED (defensive branch)', () => {
    // Under current classifyHttpStatus a 429 always lands in RATE_LIMIT, so
    // this branch is reachable only via detectSpecialCases or future routing —
    // pinned here so the defensive path can't silently regress.
    expect(defaultRateLimitResetMs(ApiErrorCategory.QUOTA_EXCEEDED)).toBe(
      1_000_000 + 15 * 60 * 1000
    );
  });

  it('returns null for categories that do not qualify for default caching', () => {
    expect(defaultRateLimitResetMs(ApiErrorCategory.AUTHENTICATION)).toBeNull();
    expect(defaultRateLimitResetMs(ApiErrorCategory.CREDIT_EXHAUSTION)).toBeNull();
  });
});

describe('invokeWithRetry — job deadline clamp', () => {
  let invoker: LLMInvoker;

  beforeEach(() => {
    invoker = new LLMInvoker();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const messages: BaseMessage[] = [new HumanMessage('Hello')];

  it('each attempt carries the per-attempt timeout through the model seam (through the constant)', async () => {
    const mockInvoke = vi.fn().mockResolvedValue({ content: 'ok' });
    const mockModel = mockChatModel(mockInvoke);

    await invoker.invokeWithRetry({
      model: mockModel,
      messages,
      modelName: 'test-model',
    });

    expect(mockInvoke).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeout: TIMEOUTS.LLM_PER_ATTEMPT })
    );
  });

  it('entry gate: a deadline under one attempt of budget throws a TIMEOUT-classified RetryError before any attempt', async () => {
    vi.useFakeTimers();
    const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'ok' }));

    const promise = invoker.invokeWithRetry({
      model: mockModel,
      messages,
      modelName: 'test-model',
      // 150s remaining is below one full attempt (TIMEOUTS.LLM_PER_ATTEMPT).
      llmDeadline: Date.now() + 150_000,
    });
    const assertion = expect(promise).rejects.toThrow(RetryError);
    await assertion;

    // The gate fires BEFORE the retry ladder and before any model call.
    expect(mockWithRetry).not.toHaveBeenCalled();
    expect(mockModel.invoke).not.toHaveBeenCalled();

    // Same shape as the between-attempts global-timeout exhaustion: a
    // RetryError whose lastError classifies as TIMEOUT.
    const thrown = (await promise.catch((e: unknown) => e)) as RetryError;
    expect(parseApiError(thrown.lastError).category).toBe(ApiErrorCategory.TIMEOUT);
  });

  it('a RetryError-wrapped TimeoutError classifies as TIMEOUT after unwrapping (the entry-gate error shape, in isolation)', async () => {
    const timeout = new TimeoutError(TIMEOUTS.LLM_PER_ATTEMPT, 'llm call');
    const wrapped = new RetryError('LLM invocation failed', 3, timeout);
    expect(parseApiError(wrapped.lastError).category).toBe(ApiErrorCategory.TIMEOUT);
  });

  it('clamps withRetry globalTimeoutMs to the remaining budget when the entry is legal', async () => {
    vi.useFakeTimers();
    const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'ok' }));

    await invoker.invokeWithRetry({
      model: mockModel,
      messages,
      modelName: 'test-model',
      // One full attempt + 100ms: passes the entry gate, clamps under the
      // LLM_INVOCATION ceiling.
      llmDeadline: Date.now() + TIMEOUTS.LLM_PER_ATTEMPT + 100_000,
    });

    expect(mockWithRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ globalTimeoutMs: TIMEOUTS.LLM_PER_ATTEMPT + 100_000 })
    );
  });

  it('a first attempt outliving the clamp stops the ladder — one attempt, RetryError', async () => {
    vi.useFakeTimers();
    const mockModel = mockChatModel(
      vi.fn().mockImplementation(async () => {
        vi.advanceTimersByTime(TIMEOUTS.LLM_PER_ATTEMPT);
        throw new Error('transient network blip');
      })
    );

    const promise = invoker.invokeWithRetry({
      model: mockModel,
      messages,
      modelName: 'test-model',
      // Enters legally (one attempt + 100ms); the attempt then burns all but
      // ~100ms of it, so the between-attempts clamp stops the ladder.
      llmDeadline: Date.now() + TIMEOUTS.LLM_PER_ATTEMPT + 100,
    });
    const assertion = expect(promise).rejects.toThrow(RetryError);
    await vi.runAllTimersAsync();
    await assertion;

    // The ladder never reached attempt 2: the between-attempts budget check
    // fired on the clamped global timeout.
    expect(mockModel.invoke).toHaveBeenCalledTimes(1);
    const thrown = (await promise.catch((e: unknown) => e)) as RetryError;
    expect(thrown.attempts).toBe(1);
  });

  it('an unstamped deadline keeps the unclamped budget (existing behavior)', async () => {
    vi.useFakeTimers();
    const mockModel = mockChatModel(vi.fn().mockResolvedValue({ content: 'ok' }));

    await invoker.invokeWithRetry({
      model: mockModel,
      messages,
      modelName: 'test-model',
    });

    expect(mockWithRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ globalTimeoutMs: TIMEOUTS.LLM_INVOCATION })
    );
  });
});
