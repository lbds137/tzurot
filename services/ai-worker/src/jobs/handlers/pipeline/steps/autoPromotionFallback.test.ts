/**
 * Tests for runWithAutoPromotionFallback.
 *
 * The integration-level behavior (z.ai fail → openrouter retry, both fail →
 * propagate original error, no fallback when wasAutoPromoted is false) is
 * also covered end-to-end in GenerationStep.test.ts. These tests focus on
 * the orchestrator's contract in isolation.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { TimeoutError } from '@tzurot/common-types/utils/errors';
import { RetryError } from '../../../../utils/retry.js';
import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import { ApiError } from '../../../../utils/apiErrorParser.js';
import { stampLlmDeadline } from './llmBudget.js';
import {
  runWithAutoPromotionFallback,
  attachFallbackFailure,
  mergeFallbackFailure,
  getFallbackFailureSummary,
  getAttemptedFallbackProvider,
  getFallbackFailureCategory,
  routesAttemptedByPrimary,
  willAttemptAutoPromotionFallback,
} from './autoPromotionFallback.js';
import * as quotaFallbackModule from '../../../../services/quotaFallback.js';
import type { AttemptedRoute } from '../../../../services/quotaFallback.js';
import type { GenerateAttemptOpts, GenerateAttemptResult } from './autoPromotionFallback.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

const baseOpts: GenerateAttemptOpts = {
  providerRoutingOptOut: false,
  personality: {
    id: 'p',
    name: 'Test',
    displayName: 'Test',
    slug: 'test',
    ownerId: 'owner',
    systemPrompt: 'sys',
    model: 'glm-5.1',
    provider: 'zai-coding',
    temperature: 0.7,
    maxTokens: 100,
    contextWindowTokens: 8192,
    characterInfo: 'info',
    personalityTraits: 'traits',
    voiceEnabled: false,
  },
  message: 'hello',
  conversationContext: {
    conversationHistory: [],
    rawConversationHistory: [],
    participants: [],
    userId: 'user-1',
  },
  recentAssistantMessages: [],
  apiKey: 'zai-key',
  sttDispatch: undefined,
  isGuestMode: false,
  keyProvenance: 'user',
  effectiveTier: 'paid',
  jobId: 'job-1',
  effectiveProvider: AIProvider.ZaiCoding,
};

const successResult: GenerateAttemptResult = {
  response: { content: 'ok', retrievedMemories: 0, tokensIn: 1, tokensOut: 1 },
  duplicateRetries: 0,
  emptyRetries: 0,
  echoRetries: 0,
  leakedThinkingRetries: 0,
};

describe('runWithAutoPromotionFallback', () => {
  it('does NOT rescue via a guest-mode fallback (owner-cost boundary) — runs the plain attempt', async () => {
    const attempt = vi.fn().mockRejectedValue(new Error('z.ai 429'));
    const guestFallback = {
      apiKey: 'sk-system',
      source: 'system' as const,
      provider: 'openrouter',
      model: 'z-ai/glm-5.2',
      isGuestMode: true,
    };

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts as never, guestFallback)
    ).rejects.toThrow('z.ai 429');

    // Exactly one attempt — the paid-model-on-system-key rescue was refused,
    // and note: NO maxLlmAttempts:1 override (plain passthrough call shape).
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt.mock.calls[0][0]).toEqual(baseOpts);
  });

  it('should pass through directly when fallback is undefined', async () => {
    const attempt = vi.fn().mockResolvedValue(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, undefined);

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(attempt).toHaveBeenCalledWith(baseOpts);
    expect(result).toBe(successResult);
  });

  it('should pass through when attempt succeeds even with fallback present', async () => {
    // Happy path on the promoted route — fallback was pre-computed but never
    // invoked because the z.ai call succeeded.
    const attempt = vi.fn().mockResolvedValue(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(result).toBe(successResult);
  });

  it('should swap to fallback and retry when first attempt fails', async () => {
    const fallbackResult: GenerateAttemptResult = {
      ...successResult,
      response: { ...successResult.response, content: 'from fallback' },
    };
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new Error('z.ai 404'))
      .mockResolvedValueOnce(fallbackResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or-fallback',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(attempt).toHaveBeenCalledTimes(2);
    // First call: original opts (zai-coding personality + zai key); the cap
    // source stays z.ai for the promoted attempt. Capped at a single LLM attempt
    // so a z.ai transient/429 swaps to the fallback immediately (no 3×retry burn).
    expect(attempt.mock.calls[0]?.[0]).toMatchObject({
      personality: { provider: 'zai-coding', model: 'glm-5.1' },
      apiKey: 'zai-key',
      effectiveProvider: AIProvider.ZaiCoding,
      maxLlmAttempts: 1,
    });
    // Second call: swapped to openrouter personality + fallback key, and the
    // cap source swaps to OpenRouter too (the fallback runs there).
    expect(attempt.mock.calls[1]?.[0]).toMatchObject({
      personality: { provider: 'openrouter', model: 'z-ai/glm-5.1' },
      apiKey: 'sk-or-fallback',
      isGuestMode: false,
      effectiveProvider: AIProvider.OpenRouter,
    });
    // The fallback keeps the default retry budget — only the primary fails fast.
    expect(attempt.mock.calls[1]?.[0]?.maxLlmAttempts).toBeUndefined();
    // Result is the fallback's, tagged with the effective provider (OpenRouter)
    // so the response footer links to the OpenRouter model card, not z.ai docs —
    // and with the fallback credentials' own guest-mode flag, so the usage
    // row's byok column reflects the key that actually served the request.
    expect(result).toEqual({
      ...fallbackResult,
      effectiveProviderUsed: AIProvider.OpenRouter,
      effectiveIsGuestMode: false,
    });
  });

  it('attaches the reactive footer breadcrumb when the swap rescues a quota-class failure', async () => {
    // The first-fallback footer gap: the response said "via OpenRouter" but
    // carried no `from → to (rate limited)` annotation — only SUBSEQUENT
    // requests (proactive demotion off the doom cache) showed it.
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new Error('429 Too Many Requests: rate limit exceeded'))
      .mockResolvedValueOnce(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or-fallback',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(result.autoPromotionFallback).toEqual({
      fromModel: 'glm-5.1',
      toModel: 'z-ai/glm-5.1',
      category: ApiErrorCategory.RATE_LIMIT,
      mode: 'reactive',
    });
  });

  it('attaches NO breadcrumb for a non-quota swap reason (catalog drift stays unannotated)', async () => {
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new Error('model not found: glm-5.1'))
      .mockResolvedValueOnce(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or-fallback',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(result.autoPromotionFallback).toBeUndefined();
    expect(result.effectiveProviderUsed).toBe(AIProvider.OpenRouter);
  });

  it('classifies the UNWRAPPED error for the breadcrumb when the failure is RetryError-wrapped', async () => {
    const wrapped = new RetryError('LLM invocation failed', 1, new Error('too many requests'));
    const attempt = vi.fn().mockRejectedValueOnce(wrapped).mockResolvedValueOnce(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or-fallback',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(result.autoPromotionFallback?.category).toBe(ApiErrorCategory.RATE_LIMIT);
    expect(result.autoPromotionFallback?.mode).toBe('reactive');
  });

  it("honors a synthetic ApiError's authoritative category over its generic message", async () => {
    // The rate-limit-cache short-circuit throws ApiError('Rate limit cached',
    // { category: QUOTA_EXCEEDED, ... }) — regex-parsing that message would
    // mislabel the breadcrumb RATE_LIMIT. classifyBillingQuotaFailure trusts the
    // instance's own category.
    const synthetic = new ApiError('Rate limit cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.QUOTA_EXCEEDED,
      userMessage: 'x',
      technicalMessage: 'x',
      referenceId: 'ref',
      shouldRetry: false,
    });
    const attempt = vi.fn().mockRejectedValueOnce(synthetic).mockResolvedValueOnce(successResult);

    const result = await runWithAutoPromotionFallback(attempt, baseOpts, {
      apiKey: 'sk-or-fallback',
      source: 'user',
      provider: 'openrouter',
      model: 'z-ai/glm-5.1',
      isGuestMode: false,
    });

    expect(result.autoPromotionFallback?.category).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
  });

  it("audit-logs a reroll's rescued request under the payer's key bucket", async () => {
    const auditSpy = vi.spyOn(quotaFallbackModule, 'logQuotaFallbackAudit');
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(
        new ApiError('Rate limit cached', {
          type: ApiErrorType.PERMANENT,
          category: ApiErrorCategory.QUOTA_EXCEEDED,
          userMessage: 'x',
          technicalMessage: 'x',
          referenceId: 'ref',
          shouldRetry: false,
        })
      )
      .mockResolvedValueOnce(successResult);

    await runWithAutoPromotionFallback(
      attempt,
      {
        ...baseOpts,
        conversationContext: {
          ...baseOpts.conversationContext,
          reroll: { rowId: 'row-1', attemptId: 'attempt-1', payerUserId: 'operator-999' },
        },
      },
      {
        apiKey: 'sk-or-fallback',
        source: 'user',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: false,
      }
    );

    expect(auditSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cacheKeyId: 'user:operator-999' })
    );
    auditSpy.mockRestore();
  });

  it('propagates the ORIGINAL error untouched with the fallback summary attached separately', async () => {
    // The message must stay PRISTINE — parseApiError classifies via regex over
    // message text, so appending the fallback's wording there could flip the
    // root-cause category. The fallback story rides a separate property that
    // the error-result composer reads after classification.
    const originalError = new Error('Rate limit cached');
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(originalError)
      .mockRejectedValueOnce(
        Object.assign(new Error('402 This request requires more credits, or fewer max_tokens'), {
          status: 402,
        })
      );

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts, {
        apiKey: 'sk-or',
        source: 'user',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: false,
      })
    ).rejects.toBe(originalError);

    expect(attempt).toHaveBeenCalledTimes(2);
    // Message untouched (classification safety) …
    expect(originalError.message).toBe('Rate limit cached');
    // … and the second half of the story attached for the composer.
    expect(getFallbackFailureSummary(originalError)).toBe(
      '402 This request requires more credits, or fewer max_tokens'
    );
    // The attempted route and its resolved category ride along so the error
    // footer can name each route's own reason.
    expect(getAttemptedFallbackProvider(originalError)).toBe('openrouter');
    expect(getFallbackFailureCategory(originalError)).toBe(ApiErrorCategory.QUOTA_EXCEEDED);
  });

  it('summarizes the UNWRAPPED provider error when the fallback failure is RetryError-wrapped', async () => {
    // The retry machinery rethrows a RetryError whose own message is the
    // generic wrapper — summarizing THAT buries the provider detail the user
    // needs (observed in prod: a fallback 402 credit error surfaced as just
    // "LLM invocation (z-ai/glm-5.2) failed with non-retryable error").
    const originalError = new Error('Rate limit cached');
    const providerError = new Error(
      '402 This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens'
    );
    const wrapped = new RetryError(
      'LLM invocation (z-ai/glm-5.1) failed with non-retryable error',
      1,
      providerError
    );
    const attempt = vi.fn().mockRejectedValueOnce(originalError).mockRejectedValueOnce(wrapped);

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts, {
        apiKey: 'sk-or',
        source: 'user',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: false,
      })
    ).rejects.toBe(originalError);

    expect(getFallbackFailureSummary(originalError)).toBe(
      '402 This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens'
    );
    expect(getFallbackFailureSummary(originalError)).not.toContain('non-retryable');
  });

  it('classifies the UNWRAPPED fallback error into getFallbackFailureCategory', async () => {
    const originalError = new Error('429 Too Many Requests: rate limit exceeded');
    const creditError = Object.assign(
      new Error('402 Insufficient credits: add credits to continue'),
      { status: 402 }
    );
    const wrapped = new RetryError('LLM invocation failed', 1, creditError);
    const attempt = vi.fn().mockRejectedValueOnce(originalError).mockRejectedValueOnce(wrapped);

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts, {
        apiKey: 'test-or-key',
        source: 'user',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: false,
      })
    ).rejects.toBe(originalError);

    expect(getFallbackFailureCategory(originalError)).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
    expect(getAttemptedFallbackProvider(originalError)).toBe(AIProvider.OpenRouter);
  });

  it('caps an over-long fallback failure summary', async () => {
    const originalError = new Error('primary failed');
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(originalError)
      .mockRejectedValueOnce(new Error('x'.repeat(500)));

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts, {
        apiKey: 'sk-or',
        source: 'user',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: false,
      })
    ).rejects.toBe(originalError);

    const summary = getFallbackFailureSummary(originalError);
    // 160 code points + ellipsis — persona-voiced errors stay readable.
    expect(summary).toContain('…');
    expect(summary?.length).toBeLessThanOrEqual(161);
  });

  it('returns undefined from getFallbackFailureSummary for errors without one', () => {
    expect(getFallbackFailureSummary(new Error('plain'))).toBeUndefined();
    expect(getFallbackFailureSummary(null)).toBeUndefined();
    expect(getFallbackFailureSummary('string error')).toBeUndefined();
  });

  it('returns undefined from getAttemptedFallbackProvider and getFallbackFailureCategory for errors without fallback info', () => {
    expect(getAttemptedFallbackProvider(new Error('plain'))).toBeUndefined();
    expect(getAttemptedFallbackProvider(null)).toBeUndefined();
    expect(getAttemptedFallbackProvider('string error')).toBeUndefined();
    expect(getFallbackFailureCategory(new Error('plain'))).toBeUndefined();
    expect(getFallbackFailureCategory(null)).toBeUndefined();
    expect(getFallbackFailureCategory('string error')).toBeUndefined();
  });

  it('rejects a malformed fallback-info payload and omits an invalid category while keeping summary and provider', () => {
    // Only runWithAutoPromotionFallback attaches this payload, but the readers
    // shape-check anyway — a non-string field must not leak through as info.
    const error = new Error('primary failed');
    (error as unknown as Record<PropertyKey, unknown>)[Symbol.for('tzurot.fallbackFailureInfo')] = {
      summary: 42,
      provider: 'openrouter',
    };

    expect(getFallbackFailureSummary(error)).toBeUndefined();
    expect(getAttemptedFallbackProvider(error)).toBeUndefined();
    expect(getFallbackFailureCategory(error)).toBeUndefined();

    // Invalid category is dropped without discarding the valid summary/provider.
    const withBadCategory = new Error('primary failed');
    (withBadCategory as unknown as Record<PropertyKey, unknown>)[
      Symbol.for('tzurot.fallbackFailureInfo')
    ] = {
      summary: 'fallback failed',
      provider: 'openrouter',
      category: 'not_an_api_error_category',
    };
    expect(getFallbackFailureSummary(withBadCategory)).toBe('fallback failed');
    expect(getAttemptedFallbackProvider(withBadCategory)).toBe('openrouter');
    expect(getFallbackFailureCategory(withBadCategory)).toBeUndefined();
  });

  it('should propagate the error directly when fallback is undefined and attempt fails', async () => {
    // No fallback to retry with — error bubbles up from the single call.
    const error = new Error('OpenRouter timeout');
    const attempt = vi.fn().mockRejectedValueOnce(error);

    await expect(runWithAutoPromotionFallback(attempt, baseOpts, undefined)).rejects.toBe(error);

    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('refuses a guest-mode (system-key) fallback entirely — no paid model on the owner key', async () => {
    // A guest-mode fallback means the OpenRouter resolution landed on the
    // SYSTEM key. Rescuing would run the paid z-ai/<model> on the owner's
    // key, so the rescue is refused: one plain attempt, failure propagates
    // (the reactive quota fallback downstream retargets guests to the free
    // default). This test previously asserted the guest flag PROPAGATED
    // through a rescue — that assertion encoded the owner-cost hole.
    const attempt = vi.fn().mockRejectedValueOnce(new Error('z.ai err'));

    await expect(
      runWithAutoPromotionFallback(attempt, baseOpts, {
        apiKey: 'sk-or-system',
        source: 'system',
        provider: 'openrouter',
        model: 'z-ai/glm-5.1',
        isGuestMode: true, // <-- guest mode on fallback
      })
    ).rejects.toThrow('z.ai err');

    expect(attempt).toHaveBeenCalledTimes(1);
  });
});

describe('runWithAutoPromotionFallback — job LLM budget gate', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const swapRoute = {
    apiKey: 'sk-or-fallback',
    source: 'user',
    provider: 'openrouter',
    model: 'z-ai/glm-5.1',
    isGuestMode: false,
  } as const;

  it('runs the fallback hop when the primary timeout leaves a full attempt of budget', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    vi.setSystemTime(start);
    const deadline = stampLlmDeadline();
    const primaryTimeout = new TimeoutError(TIMEOUTS.LLM_PER_ATTEMPT, 'llm call');
    const attempt = vi
      .fn()
      .mockImplementationOnce(async () => {
        vi.advanceTimersByTime(TIMEOUTS.LLM_PER_ATTEMPT);
        throw primaryTimeout;
      })
      .mockResolvedValueOnce(successResult);

    const result = await runWithAutoPromotionFallback(
      attempt,
      { ...baseOpts, llmDeadline: deadline },
      swapRoute
    );

    // Fallback hop ran and rescued.
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(result.response.content).toBe('ok');
    // Elapsed stays inside the job budget: stamp + budget, plus the one
    // in-flight attempt the cooperative check cannot preempt.
    expect(Date.now() - start).toBeLessThanOrEqual(
      TIMEOUTS.LLM_JOB_BUDGET + TIMEOUTS.LLM_PER_ATTEMPT
    );
  });

  it('skips the fallback hop and propagates the ORIGINAL error when the budget is spent', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    vi.setSystemTime(start);
    const deadline = stampLlmDeadline();
    // Burn most of the budget (more than one attempt), then time out — less
    // than one full attempt of budget remains, so the hop must not start.
    const spend = TIMEOUTS.LLM_JOB_BUDGET - TIMEOUTS.LLM_PER_ATTEMPT + 50_000;
    const primaryTimeout = new TimeoutError(TIMEOUTS.LLM_PER_ATTEMPT, 'llm call');
    const attempt = vi.fn().mockImplementation(async () => {
      vi.advanceTimersByTime(spend);
      throw primaryTimeout;
    });

    await expect(
      runWithAutoPromotionFallback(attempt, { ...baseOpts, llmDeadline: deadline }, swapRoute)
    ).rejects.toBe(primaryTimeout);

    expect(attempt).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeLessThanOrEqual(
      TIMEOUTS.LLM_JOB_BUDGET + TIMEOUTS.LLM_PER_ATTEMPT
    );
  });

  it('skips the hop when the deadline is already in the past', async () => {
    vi.useFakeTimers();
    const spentDeadline = Date.now() - 1;
    const originalError = new Error('z.ai 429');
    const attempt = vi.fn().mockRejectedValueOnce(originalError);

    await expect(
      runWithAutoPromotionFallback(attempt, { ...baseOpts, llmDeadline: spentDeadline }, swapRoute)
    ).rejects.toBe(originalError);

    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('treats an UNSTAMPED deadline as ungated (backward-compat)', async () => {
    const fallbackResult: GenerateAttemptResult = {
      ...successResult,
      response: { ...successResult.response, content: 'from fallback' },
    };
    const attempt = vi
      .fn()
      .mockRejectedValueOnce(new Error('z.ai 429'))
      .mockResolvedValueOnce(fallbackResult);

    const result = await runWithAutoPromotionFallback(
      attempt,
      // No llmDeadline — legacy callers/tests keep today's behavior.
      baseOpts,
      swapRoute
    );

    expect(attempt).toHaveBeenCalledTimes(2);
    expect(result.response.content).toBe('from fallback');
  });
});

describe('willAttemptAutoPromotionFallback', () => {
  const route = {
    apiKey: 'sk-or',
    provider: 'openrouter',
    model: 'z-ai/glm-5.1',
  };

  it('is false without a fallback', () => {
    expect(willAttemptAutoPromotionFallback(undefined)).toBe(false);
  });

  it('is false for a guest-mode fallback (owner-cost boundary)', () => {
    expect(
      willAttemptAutoPromotionFallback({ ...route, source: 'system', isGuestMode: true })
    ).toBe(false);
  });

  it('is true for a non-guest fallback', () => {
    expect(willAttemptAutoPromotionFallback({ ...route, source: 'user', isGuestMode: false })).toBe(
      true
    );
  });
});

describe('routesAttemptedByPrimary', () => {
  const primaryRoute = { provider: 'zai-coding', model: 'glm-5.1' };
  const fallbackRoute = {
    apiKey: 'sk-or',
    provider: 'openrouter',
    model: 'z-ai/glm-5.1',
  };

  it('is the primary route alone when there is no fallback', () => {
    expect(routesAttemptedByPrimary(baseOpts, undefined)).toEqual([
      primaryRoute,
    ] satisfies AttemptedRoute[]);
  });

  it('is the primary route alone when the fallback is guest-mode (never run)', () => {
    expect(
      routesAttemptedByPrimary(baseOpts, {
        ...fallbackRoute,
        source: 'system',
        isGuestMode: true,
      })
    ).toEqual([primaryRoute] satisfies AttemptedRoute[]);
  });

  it('adds the fallback route, after the primary, when the wrapper will run it', () => {
    expect(
      routesAttemptedByPrimary(baseOpts, {
        ...fallbackRoute,
        source: 'user',
        isGuestMode: false,
      })
    ).toEqual([
      primaryRoute,
      { provider: 'openrouter', model: 'z-ai/glm-5.1' },
    ] satisfies AttemptedRoute[]);
  });

  it('takes the primary provider from effectiveProvider over the personality field', () => {
    expect(
      routesAttemptedByPrimary({ ...baseOpts, effectiveProvider: AIProvider.OpenRouter }, undefined)
    ).toEqual([{ provider: 'openrouter', model: 'glm-5.1' }] satisfies AttemptedRoute[]);
  });
});

describe('mergeFallbackFailure', () => {
  it('attaches AIProvider.OpenRouter, resolved category, and unwrapped summary when no prior info exists', () => {
    const original = new Error('primary 429');
    const creditErr = Object.assign(new Error('402 Insufficient credits'), { status: 402 });
    const wrapped = new RetryError('LLM invocation failed', 1, creditErr);

    mergeFallbackFailure(original, {
      attemptError: wrapped,
      provider: AIProvider.OpenRouter,
      model: 'paid/default',
    });

    expect(getAttemptedFallbackProvider(original)).toBe(AIProvider.OpenRouter);
    expect(getFallbackFailureCategory(original)).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
    expect(getFallbackFailureSummary(original)).toBe('402 Insufficient credits');
  });

  it('records the caller-supplied provider when no prior info exists', () => {
    const original = new Error('primary 429');
    const err = Object.assign(new Error('503 Service Unavailable'), { status: 503 });

    mergeFallbackFailure(original, {
      attemptError: err,
      provider: AIProvider.ZaiCoding,
      model: 'glm-5.1',
    });

    expect(getAttemptedFallbackProvider(original)).toBe(AIProvider.ZaiCoding);
    expect(getFallbackFailureCategory(original)).toBe(ApiErrorCategory.SERVER_ERROR);
    expect(getFallbackFailureSummary(original)).toBe('503 Service Unavailable');
  });

  it('keeps the prior provider and category while merging the summary when a prior failure exists', () => {
    const original = new Error('z.ai 429');
    attachFallbackFailure(original, {
      summary: 'first openrouter failure',
      provider: AIProvider.OpenRouter,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
    });

    mergeFallbackFailure(original, {
      attemptError: new Error('503 Service Unavailable'),
      provider: AIProvider.OpenRouter,
      model: 'paid/default',
    });

    expect(getAttemptedFallbackProvider(original)).toBe(AIProvider.OpenRouter);
    expect(getFallbackFailureCategory(original)).toBe(ApiErrorCategory.CREDIT_EXHAUSTION);
    expect(getFallbackFailureSummary(original)).toBe(
      'first openrouter failure; quota-fallback retry (paid/default) also failed: 503 Service Unavailable'
    );
  });

  it('leaves category absent when the prior failure had no category (never pairs prior provider with a later category)', () => {
    const original = new Error('z.ai 429');
    attachFallbackFailure(original, {
      summary: 'prior without category',
      provider: AIProvider.OpenRouter,
    });

    mergeFallbackFailure(original, {
      attemptError: new Error('429 rate limited'),
      provider: AIProvider.OpenRouter,
      model: 'paid/default',
    });

    expect(getAttemptedFallbackProvider(original)).toBe(AIProvider.OpenRouter);
    expect(getFallbackFailureCategory(original)).toBeUndefined();
    expect(getFallbackFailureSummary(original)).toBe(
      'prior without category; quota-fallback retry (paid/default) also failed: 429 rate limited'
    );
  });
});
