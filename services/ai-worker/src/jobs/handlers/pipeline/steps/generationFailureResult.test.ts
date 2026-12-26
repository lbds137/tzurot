/**
 * Tests for composeGenerationFailureResult in isolation.
 *
 * The end-to-end error path (z.ai fail → OpenRouter fail → composed failure
 * result through process()) is covered in GenerationStep.test.ts; these tests
 * pin the composer's own contract: pristine-message classification, fallback
 * story folding, diagnostic recording, and the failure-result shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import type { GenerationContext } from '../types.js';
import { RetryError } from '../../../../utils/retry.js';
import { ApiError } from '../../../../utils/apiErrorParser.js';
import { LlmResponseError } from '../../../../services/LlmResponseError.js';
import {
  ApiErrorCategory,
  ApiErrorType,
  ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import {
  composeGenerationFailureResult,
  type GenerationFailureOptions,
} from './generationFailureResult.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';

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

vi.mock('./diagnosticStorage.js', () => ({
  storeDiagnosticLog: vi.fn(),
}));

/** The registered symbol runWithAutoPromotionFallback attaches both-fail info under. */
const FALLBACK_FAILURE_INFO = Symbol.for('tzurot.fallbackFailureInfo');

function buildOptions(error: unknown): GenerationFailureOptions {
  const diagnosticCollector = {
    recordPartialLlmResponse: vi.fn(),
    recordError: vi.fn(),
  } as unknown as DiagnosticCollector;

  const context = {
    job: {
      id: 'job-1',
      data: {
        requestId: 'req-1',
        personality: { errorMessage: 'persona-configured error line' },
      },
    },
    startTime: Date.now(),
  } as unknown as GenerationContext;

  return {
    error,
    context,
    prisma: {} as PrismaClient,
    diagnosticCollector,
    effectivePersonality: { model: 'glm-4.7' } as GenerationFailureOptions['effectivePersonality'],
    configSource: 'personality',
    provider: 'zai-coding' as GenerationFailureOptions['provider'],
    isGuestMode: false,
  };
}

describe('composeGenerationFailureResult', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('composes a failure result with a pristine message when no fallback was attempted', () => {
    const options = buildOptions(new Error('OpenRouter timeout'));

    const result = composeGenerationFailureResult(options);

    expect(result.result?.success).toBe(false);
    expect(result.result?.error).toBe('OpenRouter timeout');
    expect(result.result?.personalityErrorMessage).toBe('persona-configured error line');
    expect(result.result?.metadata?.providerUsed).toBe('zai-coding');
    expect(result.result?.metadata?.modelUsed).toBe('glm-4.7');
    // No fallback attempt → the footer fallback fields stay absent.
    expect(result.result?.metadata?.fallbackProviderAttempted).toBeUndefined();
    expect(result.result?.metadata?.fallbackFailureCategory).toBeUndefined();
  });

  it('forwards the piggyback pair into the failure metadata', () => {
    const base = buildOptions(new Error('boom'));
    const options = { ...base, piggybackSkipped: true, piggybackModel: 'x' };
    const result = composeGenerationFailureResult(options);
    expect(result.result?.metadata?.piggybackSkipped).toBe(true);
    expect(result.result?.metadata?.piggybackModel).toBe('x');
  });

  it('forwards context.auth.fallthroughTriggered into the failure metadata', () => {
    const base = buildOptions(new Error('boom'));
    const withFallthrough = composeGenerationFailureResult({
      ...base,
      context: {
        ...base.context,
        auth: {
          apiKey: 'fixture-or-key',
          provider: 'openrouter' as GenerationFailureOptions['provider'],
          isGuestMode: false,
          providerRoutingOptOut: false,
          keyProvenance: 'user',
          effectiveTier: 'paid',
          audioProviderKeys: new Map(),
          fallthroughTriggered: true,
        },
      },
    });
    expect(withFallthrough.result?.metadata?.fallthroughTriggered).toBe(true);

    const withoutFallthrough = composeGenerationFailureResult(base);
    expect(withoutFallthrough.result?.metadata?.fallthroughTriggered).toBeUndefined();
  });

  it('mints one referenceId per failure — the record, its rawError, and the composed errorInfo agree', () => {
    // A plain Error re-classifies to a NEW id on every resolveApiErrorInfo
    // call, so three separate classifications would produce three different
    // ids here.
    const options = buildOptions(new Error('OpenRouter timeout'));

    const result = composeGenerationFailureResult(options);

    const recorded = vi.mocked(options.diagnosticCollector.recordError).mock.calls[0][0];

    expect(recorded.referenceId).toMatch(/^[0-9a-z]+$/);
    expect((recorded.rawError as Record<string, unknown>).referenceId).toBe(recorded.referenceId);
    expect(result.result?.errorInfo?.referenceId).toBe(recorded.referenceId);
  });

  it('folds the fallback story into message + metadata on a both-routes-failed error', () => {
    const error = new Error('Rate limit cached');
    (error as unknown as Record<PropertyKey, unknown>)[FALLBACK_FAILURE_INFO] = {
      summary: 'OpenRouter 402 credit check',
      provider: 'openrouter',
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
    };
    const options = buildOptions(error);

    const result = composeGenerationFailureResult(options);

    // Message tells the whole story, and the same compound lands on
    // technicalMessage (the field bot-client actually renders).
    expect(result.result?.error).toBe(
      'Rate limit cached — fallback via OpenRouter also failed: OpenRouter 402 credit check'
    );
    expect(result.result?.errorInfo?.technicalMessage).toContain(
      'fallback via OpenRouter also failed'
    );
    // Footer seam: both routes and fallback category named so the footer can render.
    expect(result.result?.metadata?.providerUsed).toBe('zai-coding');
    expect(result.result?.metadata?.fallbackProviderAttempted).toBe('openrouter');
    expect(result.result?.metadata?.fallbackFailureCategory).toBe(
      ApiErrorCategory.CREDIT_EXHAUSTION
    );

    // The diagnostic rawError mirrors the log context, which is built from the
    // PRISTINE classification — the fallback summary is folded into the
    // user-facing technicalMessage only, never back into the log record.
    const recorded = vi.mocked(options.diagnosticCollector.recordError).mock.calls[0][0];
    expect((recorded.rawError as Record<string, unknown>).technicalMessage).not.toContain(
      'fallback via OpenRouter also failed'
    );
  });

  it('leads with the root cause, not the wrapper text, when the error is RetryError-wrapped', () => {
    const rootCause = new Error('OpenRouter 402: requires more credits');
    const wrapped = new RetryError(
      'LLM invocation (glm-4.7) failed with non-retryable error',
      1,
      rootCause
    );
    const options = buildOptions(wrapped);

    const result = composeGenerationFailureResult(options);

    // result.error is a diagnostic string; it must name the provider detail
    // rather than the generic retry wrapper, matching what technicalMessage
    // (derived from the same unwrapped error) already says.
    expect(result.result?.error).toBe('OpenRouter 402: requires more credits');
    expect(result.result?.error).not.toContain('non-retryable error');
    expect(options.diagnosticCollector.recordError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'OpenRouter 402: requires more credits' })
    );
  });

  it('keeps the credit-exhaustion cache-hit sentinel through the diagnostic record and log context when RetryError-wrapped', () => {
    // A cache-hit ApiError's `.info` must survive into both the
    // diagnostic-collector record and the log context, not get discarded by a
    // re-parse of the pristine message.
    const cachedError = new ApiError('Credit exhaustion cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      statusCode: 402,
      userMessage: 'Out of credits.',
      referenceId: 'credit-exhaustion-cache-hit',
      shouldRetry: false,
    });
    const wrapped = new RetryError(
      'LLM invocation (glm-4.7) failed with non-retryable error',
      1,
      cachedError
    );
    const options = buildOptions(wrapped);

    const result = composeGenerationFailureResult(options);

    expect(options.diagnosticCollector.recordError).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceId: 'credit-exhaustion-cache-hit',
        category: ApiErrorCategory.CREDIT_EXHAUSTION,
        rawError: expect.objectContaining({ referenceId: 'credit-exhaustion-cache-hit' }),
      })
    );
    expect(result.result?.errorInfo?.referenceId).toBe('credit-exhaustion-cache-hit');
  });

  it('does not mutate the ApiError.info.technicalMessage when the fallback-failure summary is folded in', () => {
    const cachedError = new ApiError('Credit exhaustion cached', {
      type: ApiErrorType.PERMANENT,
      category: ApiErrorCategory.CREDIT_EXHAUSTION,
      statusCode: 402,
      userMessage: 'Out of credits.',
      technicalMessage: 'original technical message',
      referenceId: 'credit-exhaustion-cache-hit',
      shouldRetry: false,
    });
    (cachedError as unknown as Record<PropertyKey, unknown>)[FALLBACK_FAILURE_INFO] = {
      summary: 'OpenRouter 402 credit check',
      provider: 'openrouter',
    };
    const options = buildOptions(cachedError);

    const result = composeGenerationFailureResult(options);

    expect(result.result?.errorInfo?.technicalMessage).toContain(
      'fallback via OpenRouter also failed'
    );
    // No-regression pin, not a canary for the resolver's copy: on this fold
    // branch withFallbackFailure spreads into a new object regardless, so the
    // assertion stays green with or without the copy. The copy itself is
    // pinned by the mutation case in apiErrorParser.test.ts.
    expect(cachedError.info.technicalMessage).toBe('original technical message');
  });

  it('keeps the wrapper text when a RetryError carries a non-Error cause', () => {
    const wrapped = new RetryError('LLM invocation (glm-4.7) failed', 1, 'not-an-error');
    const options = buildOptions(wrapped);

    const result = composeGenerationFailureResult(options);

    expect(result.result?.error).toBe('LLM invocation (glm-4.7) failed');
  });

  it('records the failure in the diagnostic collector and stores the log', () => {
    const options = buildOptions(new Error('boom'));

    composeGenerationFailureResult(options);

    expect(options.diagnosticCollector.recordPartialLlmResponse).toHaveBeenCalledWith({
      rawContent: '[error — see error data]',
      modelUsed: 'glm-4.7',
    });
    expect(options.diagnosticCollector.recordError).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'boom', failedAtStage: 'GenerationStep' })
    );
    expect(vi.mocked(storeDiagnosticLog)).toHaveBeenCalledWith(
      options.prisma,
      options.diagnosticCollector,
      'glm-4.7',
      'zai-coding'
    );
  });

  it('threads routedModel and finishReason from a RetryError-wrapped LlmResponseError into the partial response record', () => {
    const wrapped = new RetryError(
      'LLM invocation (openrouter/auto) failed',
      1,
      new LlmResponseError(ERROR_MESSAGES.EMPTY_RESPONSE, {
        routedModel: 'deepseek/deepseek-v3.2',
        finishReason: 'stop',
      })
    );
    const options = buildOptions(wrapped);

    const result = composeGenerationFailureResult(options);

    expect(options.diagnosticCollector.recordPartialLlmResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        routedModel: 'deepseek/deepseek-v3.2',
        finishReason: 'stop',
      })
    );

    // Classification is unchanged: a plain Error carrying the same message
    // through the same wrapper lands on the same category.
    const plain = composeGenerationFailureResult(
      buildOptions(
        new RetryError(
          'LLM invocation (openrouter/auto) failed',
          1,
          new Error(ERROR_MESSAGES.EMPTY_RESPONSE)
        )
      )
    );
    expect(result.result?.errorInfo?.category).toBe(plain.result?.errorInfo?.category);
  });

  it("lands the routed model on the real collector's assembled llmResponse payload", () => {
    // Acceptance test at the collector seam: runs the REAL DiagnosticCollector
    // (not the mocked one buildOptions constructs elsewhere) so a wiring break
    // between the composer and the persisted record cannot pass.
    const collector = new DiagnosticCollector({
      requestId: 'req-1',
      personalityId: 'personality-uuid-456',
      personalityName: 'Test Personality',
      personalityOwnerDiscordId: '777777777777777777',
      userId: '123456789',
      guildId: '987654321',
      channelId: '111222333',
    });
    const options = {
      ...buildOptions(
        new RetryError(
          'LLM invocation (openrouter/auto) failed',
          1,
          new LlmResponseError(ERROR_MESSAGES.EMPTY_RESPONSE, {
            routedModel: 'deepseek/deepseek-v3.2',
            finishReason: 'stop',
          })
        )
      ),
      diagnosticCollector: collector,
    };

    composeGenerationFailureResult(options);

    const payload = collector.finalize();
    expect(payload.llmResponse.routedModel).toBe('deepseek/deepseek-v3.2');
    expect(payload.llmResponse.finishReason).toBe('stop');
  });
});
