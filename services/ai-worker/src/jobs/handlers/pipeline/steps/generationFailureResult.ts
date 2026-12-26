/**
 * Failure-result composition for GenerationStep's catch path.
 *
 * Owns the error-path choreography: classify from the PRISTINE message, fold
 * the auto-promotion fallback story in AFTER classification (so incidental
 * wording in the fallback's error can't flip the root-cause category), record
 * the failure in the diagnostic collector, and shape the failure result the
 * pipeline returns to the delivery layer.
 *
 * Extracted from GenerationStep to keep that file under the size cap.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { resolveApiErrorInfo, errorLogContextFromInfo } from '../../../../utils/apiErrorParser.js';
import { RetryError } from '../../../../utils/retry.js';
import { LlmResponseError } from '../../../../services/LlmResponseError.js';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import type { GenerationContext } from '../types.js';
import {
  composeFallbackAwareErrorMessage,
  getAttemptedFallbackProvider,
  getFallbackFailureCategory,
  withFallbackFailure,
} from './autoPromotionFallback.js';
import { storeDiagnosticLog } from './diagnosticStorage.js';

// Named for the step that owns this path — the error logs here have always
// carried the GenerationStep source, and log greps depend on that continuity.
const logger = createLogger('GenerationStep');

type ReadyConfig = NonNullable<GenerationContext['config']>;
type ReadyAuth = NonNullable<GenerationContext['auth']>;

export interface GenerationFailureOptions {
  /** The error caught from the generation attempt (possibly RetryError-wrapped). */
  error: unknown;
  /** Pipeline context the failure result is spread onto. */
  context: GenerationContext;
  prisma: PrismaClient;
  diagnosticCollector: DiagnosticCollector;
  effectivePersonality: ReadyConfig['effectivePersonality'];
  configSource: ReadyConfig['configSource'];
  provider: ReadyAuth['provider'];
  isGuestMode: boolean;
  /**
   * A quota retarget that TOOK EFFECT for the failed attempt (the proactive
   * swap from AuthStep — `effectivePersonality`/`modelUsed` is already the
   * fallback model, and without this field the error footer can't explain
   * why). A FAILED reactive retarget is deliberately NOT carried here: no
   * reply came from its target, so a "from → to" line would misdescribe —
   * its story rides the fallback-failure text summary instead.
   */
  quotaFallback?: ReadyAuth['quotaFallback'];
  /** A z.ai piggyback admission denial that preceded the failure — the footer
   *  note still explains why the serving model is not the one requested. */
  piggybackSkipped?: ReadyAuth['piggybackSkipped'];
  piggybackModel?: ReadyAuth['piggybackModel'];
}

/**
 * Compose the pipeline failure result for a generation error.
 *
 * The compound error message lands on both result.error and
 * errorInfo.technicalMessage for log/diagnostic consumers — bot-client's
 * buildErrorContent does not render technicalMessage (the user-facing error
 * spoiler carries category + reference id only).
 */
export function composeGenerationFailureResult(
  options: GenerationFailureOptions
): GenerationContext {
  const {
    error,
    context,
    prisma,
    diagnosticCollector,
    effectivePersonality,
    configSource,
    provider,
    isGuestMode,
    quotaFallback,
    piggybackSkipped,
    piggybackModel,
  } = options;
  const { job, startTime } = context;
  const { requestId, personality } = job.data;
  const processingTimeMs = Date.now() - startTime;

  const underlyingError = error instanceof RetryError ? error.lastError : error;
  const responseFailure = underlyingError instanceof LlmResponseError ? underlyingError : undefined;
  // Classify from the PRISTINE message; the compose step below appends the
  // fallback-failure summary (if any) AFTER classification.
  const resolvedInfo = resolveApiErrorInfo(underlyingError);
  const errorInfo = withFallbackFailure(resolvedInfo, error);
  const errorMessage = composeFallbackAwareErrorMessage(error);

  logger.error(
    { err: error, jobId: job.id, ...errorLogContextFromInfo(resolvedInfo) },
    `Generation failed: ${errorInfo.category}`
  );

  // Record partial LLM response for /admin debug visibility
  // The LLMInvoker may have thrown before recordLlmResponse() was called.
  // A response-shape failure carries the model the provider actually served —
  // the requested model name can be a router alias that cannot name it.
  diagnosticCollector.recordPartialLlmResponse({
    rawContent: '[error — see error data]',
    modelUsed: effectivePersonality.model ?? 'unknown',
    routedModel: responseFailure?.routedModel,
    finishReason: responseFailure?.finishReason,
  });

  // Record error in diagnostic collector for debugging failed requests
  diagnosticCollector.recordError({
    message: errorMessage,
    category: errorInfo.category,
    referenceId: errorInfo.referenceId,
    rawError: errorLogContextFromInfo(resolvedInfo),
    failedAtStage: 'GenerationStep',
  });

  // Store diagnostic data even for failures (fire-and-forget)
  // This enables /admin debug to show what went wrong
  // No provider served this call — the generation (and any fallback it
  // attempted) threw — so the row records the auth-resolved primary route.
  // The attempted fallback, if any, rides fallbackProviderAttempted below.
  storeDiagnosticLog(
    prisma,
    diagnosticCollector,
    effectivePersonality.model ?? 'unknown',
    provider ?? 'unknown'
  );

  return {
    ...context,
    result: {
      requestId,
      success: false,
      error: errorMessage,
      personalityErrorMessage: personality.errorMessage,
      errorInfo,
      metadata: {
        processingTimeMs,
        modelUsed: effectivePersonality.model ?? undefined,
        providerUsed: provider,
        // The failed fallback attempt (if any) rides along so the error footer
        // can name each route's own reason (or both models on the same route).
        fallbackProviderAttempted: getAttemptedFallbackProvider(error),
        fallbackFailureCategory: getFallbackFailureCategory(error),
        // A proactive retarget has already cleared this flag in AuthStep, and a failed reactive
        // retarget is not carried, so the footer here still names the route that fell through.
        fallthroughTriggered: context.auth?.fallthroughTriggered,
        // A proactive quota swap that took effect before the failure — the
        // footer must explain why modelUsed is the fallback (never silent).
        quotaFallback,
        ...(piggybackSkipped !== undefined ? { piggybackSkipped, piggybackModel } : {}),
        configSource,
        isGuestMode,
        footerStyle: context.configOverrides?.footerStyle,
      },
    },
  };
}
