/**
 * The failure result for a reply the retry loop exhausted without a sendable
 * response: every attempt empty, or a final attempt that was leaked
 * chain-of-thought. Extracted from GenerationStep to keep that file under its
 * line cap. Both cases share one EMPTY_RESPONSE failure; the technical message,
 * log line and diagnostic stage say which happened. The leaked text itself
 * never enters the result, a log line or the error message.
 */

import { type AIProvider } from '@tzurot/common-types/constants/ai';
import {
  ApiErrorCategory,
  ApiErrorType,
  generateErrorReferenceId,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import type { RAGResponse } from '../../../../services/ConversationalRAGTypes.js';
import type { QuotaFallbackInfo } from '../../../../services/quotaFallback.js';
import type { GenerationContext, ResolvedAuth, ResolvedConfig } from '../types.js';
import { piggybackFields } from './guestModeOverrides.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';
import type { FallbackResponse } from './RetryDecisionHelper.js';

const logger = createLogger('GenerationStep');

export interface ExhaustedResponseFailureInput {
  context: GenerationContext;
  requestId: string;
  jobId: string | undefined;
  personalityErrorMessage: string | undefined;
  response: RAGResponse;
  /** Why the retry loop rejected the reply; `leaked-thinking` picks the leaked wording. */
  rejectedAs: FallbackResponse['reason'] | undefined;
  emptyRetries: number;
  processingTimeMs: number;
  configSource: ResolvedConfig['configSource'];
  auth: ResolvedAuth;
  /** Effective guest-mode after any mid-turn credential swap. */
  effectiveIsGuestMode: boolean | undefined;
  servedProvider: AIProvider | undefined;
  fallbackFromProvider: AIProvider | undefined;
  fallthroughTriggered: boolean | undefined;
  quotaFallbackInfo: QuotaFallbackInfo | undefined;
  diagnosticCollector: DiagnosticCollector;
  prisma: PrismaClient;
}

export function exhaustedResponseFailure(input: ExhaustedResponseFailureInput): GenerationContext {
  const {
    context,
    requestId,
    jobId,
    personalityErrorMessage,
    response,
    rejectedAs,
    emptyRetries,
    processingTimeMs,
    configSource,
    auth,
    effectiveIsGuestMode,
    servedProvider,
    fallbackFromProvider,
    fallthroughTriggered,
    quotaFallbackInfo,
    diagnosticCollector,
    prisma,
  } = input;
  const leaked = rejectedAs === 'leaked-thinking';
  const emptyErrorMessage = leaked
    ? 'LLM returned only leaked chain-of-thought after all retry attempts'
    : 'LLM returned empty response after all retry attempts';
  const emptyReferenceId = generateErrorReferenceId();

  logger.warn(
    {
      jobId,
      hasThinking: response.thinkingContent !== undefined,
      thinkingLength: response.thinkingContent?.length ?? 0,
      emptyRetries,
    },
    leaked
      ? 'All retry attempts produced leaked chain-of-thought'
      : 'All retry attempts produced empty content'
  );

  // Record error for diagnostic flight recorder
  diagnosticCollector.recordError({
    message: emptyErrorMessage,
    category: ApiErrorCategory.EMPTY_RESPONSE,
    referenceId: emptyReferenceId,
    failedAtStage: leaked
      ? 'GenerationStep (leaked chain-of-thought after retries)'
      : 'GenerationStep (empty after retries)',
  });

  // Store diagnostic data for failures (fire-and-forget)
  storeDiagnosticLog(
    prisma,
    diagnosticCollector,
    response.modelUsed ?? 'unknown',
    servedProvider ?? 'unknown'
  );

  return {
    ...context,
    result: {
      requestId,
      success: false,
      error: emptyErrorMessage,
      personalityErrorMessage,
      errorInfo: {
        type: ApiErrorType.TRANSIENT,
        category: ApiErrorCategory.EMPTY_RESPONSE,
        userMessage: USER_ERROR_MESSAGES[ApiErrorCategory.EMPTY_RESPONSE],
        technicalMessage: emptyErrorMessage,
        referenceId: emptyReferenceId,
        shouldRetry: false, // Already retried with escalated params - model consistently produces empty
      },
      metadata: {
        processingTimeMs,
        modelUsed: response.modelUsed,
        providerUsed: servedProvider,
        fallbackFromProvider,
        fallthroughTriggered,
        configSource,
        // Effective guest-mode after any mid-turn credential swap (a
        // credit-exhausted BYOK request retargeted onto the system key
        // ran with guest semantics) — mirrors providerUsed above; the
        // usage row's byok column derives from this.
        isGuestMode: effectiveIsGuestMode ?? auth.isGuestMode,
        // Include thinking content so it can be shown even on failure
        thinkingContent: response.thinkingContent,
        footerStyle: context.configOverrides?.footerStyle,
        // A retarget may have fired even though the new model then
        // produced only empty responses — the swap still happened and
        // must still be announced (never silent).
        quotaFallback: quotaFallbackInfo,
        ...piggybackFields(auth),
      },
    },
  };
}
