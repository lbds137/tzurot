/**
 * Retry Decision Helper
 *
 * Determines whether to retry generation based on response content.
 * Extracted from GenerationStep to maintain file size limits.
 */

import { stripBotFooters } from '@tzurot/common-types/utils/discord';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { RAGResponse } from '../../../../services/ConversationalRAGTypes.js';
import {
  stringSimilarity,
  DEFAULT_SIMILARITY_THRESHOLD,
} from '../../../../utils/duplicateDetection.js';

const logger = createLogger('RetryDecisionHelper');

/** Return type for retry decisions */
type RetryAction = 'retry' | 'return' | 'continue';

/** A rejected-but-valid response preserved as a fallback in case later attempts fail entirely */
export interface FallbackResponse {
  response: RAGResponse;
  reason: 'empty' | 'duplicate' | 'leaked-thinking' | 'echo';
  attempt: number;
}

/**
 * Inject preserved reasoning into a response that lacks its own. Some models
 * don't reliably emit reasoning at escalated retry temperature, so the retry
 * loop carries forward reasoning captured on an earlier attempt. Mutates the
 * response in place. No-op when the response already has reasoning or there's
 * nothing preserved to restore.
 */
export function restoreThinking(response: RAGResponse, preserved: string | undefined): void {
  if (
    (response.thinkingContent === undefined || response.thinkingContent.length === 0) &&
    preserved !== undefined &&
    preserved.length > 0
  ) {
    response.thinkingContent = preserved;
  }
}

/**
 * Fallback quality ranking: duplicate > echo > leaked-thinking > empty.
 * - duplicate: in-character content, just repeated; sendable
 * - echo: the user's own words handed back — model-authored nothing, but still text; sendable
 * - leaked-thinking: raw chain-of-thought; never sendable, so it ranks below the
 *   two replies that can be sent and cannot displace one of them
 * - empty: no content at all
 */
const FALLBACK_RANK: Record<FallbackResponse['reason'], number> = {
  duplicate: 3,
  echo: 2,
  'leaked-thinking': 1,
  empty: 0,
};

/**
 * Select the better fallback between existing and candidate.
 * Uses quality ranking (duplicate > echo > leaked-thinking > empty).
 * At equal rank, prefers the more recent attempt (escalated params).
 */
export function selectBetterFallback(
  existing: FallbackResponse | undefined,
  candidate: FallbackResponse
): FallbackResponse {
  if (existing === undefined) {
    return candidate;
  }
  const existingRank = FALLBACK_RANK[existing.reason];
  const candidateRank = FALLBACK_RANK[candidate.reason];
  if (existingRank > candidateRank) {
    return existing;
  }
  if (candidateRank > existingRank) {
    return candidate;
  }
  // Same rank: prefer the more recent attempt (later attempt had escalated params)
  return candidate;
}

/**
 * Log when a fallback response is used after a later LLM invocation failed.
 */
export function logFallbackUsed(fallback: FallbackResponse, jobId: string | undefined): void {
  logger.warn(
    {
      jobId,
      fallbackReason: fallback.reason,
      fallbackAttempt: fallback.attempt,
      modelUsed: fallback.response.modelUsed,
    },
    'Using fallback response from earlier attempt after LLM failure'
  );
}

/** Retry config shape (subset needed for logging) */
interface RetryConfigForLog {
  temperatureOverride?: number;
  frequencyPenaltyOverride?: number;
}

/** Log escalating retry parameters when attempt > 1 */
export function logRetryEscalation(
  jobId: string | undefined,
  attempt: number,
  retryConfig: RetryConfigForLog
): void {
  if (attempt <= 1) {
    return;
  }
  logger.info(
    {
      jobId,
      attempt,
      temperatureOverride: retryConfig.temperatureOverride,
      frequencyPenaltyOverride: retryConfig.frequencyPenaltyOverride,
    },
    'Escalating retry parameters'
  );
}

/** Log when a retry succeeds after previous failures */
export function logRetrySuccess(opts: {
  jobId: string | undefined;
  modelUsed: string | undefined;
  attempt: number;
  duplicateRetries: number;
  emptyRetries: number;
  echoRetries: number;
  leakedThinkingRetries: number;
}): void {
  logger.info(opts, 'Retry succeeded - got valid unique response');
}

/** Options for empty response check */
interface EmptyResponseCheckOptions {
  response: RAGResponse;
  attempt: number;
  maxAttempts: number;
  jobId: string | undefined;
}

/** Options for echoed-input check */
interface EchoResponseCheckOptions {
  response: RAGResponse;
  /** Text of the user's current turn, as the model received it */
  userMessage: string;
  attempt: number;
  maxAttempts: number;
  jobId: string | undefined;
}

/**
 * Minimum normalized user-message length for the echo check.
 *
 * Below this length an echo is not evidence of a misplaced reply: a short input
 * ("lol", "goodnight") can legitimately be repeated back as a stylistic reply,
 * and a false-positive retry spends budget and tokens for nothing.
 *
 * Deliberately stricter than the cross-turn detector's
 * `MIN_LENGTH_FOR_SIMILARITY_CHECK` (30, in utils/crossTurnDetection.ts): a
 * false-positive echo retry burns a paid generation, while a false-positive
 * similarity comparison only affects a free dedup check.
 */
const MIN_LENGTH_FOR_ECHO_CHECK = 40;

/** Options for duplicate detection logging */
interface DuplicateDetectionOptions {
  response: RAGResponse;
  attempt: number;
  maxAttempts: number;
  matchIndex?: number;
  jobId?: string;
  isGuestMode: boolean;
}

/**
 * Check for empty response and determine retry action.
 *
 * @returns 'continue' if response has content, 'retry' if can retry, 'return' if exhausted
 */
export function shouldRetryEmptyResponse(opts: EmptyResponseCheckOptions): RetryAction {
  const { response, attempt, maxAttempts, jobId } = opts;

  if (response.content.length > 0) {
    return 'continue';
  }

  const canRetry = attempt < maxAttempts;
  const hasThinking = response.thinkingContent !== undefined && response.thinkingContent !== '';

  // NOTE: Do NOT extract logger methods (e.g., const logFn = logger.warn) as this loses
  // the `this` context and causes "Cannot read properties of undefined" pino errors.
  // Also, ESLint requires inline object literals for logger calls.
  if (canRetry) {
    logger.warn(
      { jobId, attempt, modelUsed: response.modelUsed, hasThinking, totalAttempts: maxAttempts },
      'Empty response after post-processing. Retrying...'
    );
  } else {
    logger.error(
      { jobId, attempt, modelUsed: response.modelUsed, hasThinking, totalAttempts: maxAttempts },
      'All retries produced empty responses.'
    );
  }

  return canRetry ? 'retry' : 'return';
}

/**
 * Check whether the response is just the user's own message handed back, and
 * determine the retry action.
 *
 * A provider can misplace the actual reply into the reasoning channel and emit
 * the input verbatim as content. Such a response is non-empty (so the empty
 * check passes it) and matches no recent ASSISTANT message (so cross-turn
 * duplicate detection passes it too) — the user ends up receiving their own
 * words in the character's voice.
 *
 * The comparison deliberately reuses the cross-turn detector's synchronous text
 * layer — same normalization (`stripBotFooters`), same similarity function
 * (`stringSimilarity`), same threshold (`DEFAULT_SIMILARITY_THRESHOLD`) — so
 * both gates agree on what "the same text" means.
 *
 * `hasThinking` rides the log payload because reasoning-carrying-the-reply is
 * the diagnostic tell for this failure; it deliberately does NOT gate the
 * decision. An echo is an echo whether or not reasoning came with it.
 *
 * @returns 'continue' if the response is not an echo, 'retry' if can retry, 'return' if exhausted
 */
export function shouldRetryEchoResponse(opts: EchoResponseCheckOptions): RetryAction {
  const { response, userMessage, attempt, maxAttempts, jobId } = opts;

  const cleanUserMessage = stripBotFooters(userMessage);
  if (cleanUserMessage.length < MIN_LENGTH_FOR_ECHO_CHECK) {
    return 'continue';
  }

  const cleanContent = stripBotFooters(response.content);
  const similarity = stringSimilarity(cleanContent, cleanUserMessage);
  if (similarity < DEFAULT_SIMILARITY_THRESHOLD) {
    return 'continue';
  }

  const canRetry = attempt < maxAttempts;
  const hasThinking = response.thinkingContent !== undefined && response.thinkingContent !== '';

  // NOTE: Do NOT extract logger methods (e.g., const logFn = logger.warn) as this loses
  // the `this` context and causes "Cannot read properties of undefined" pino errors.
  // Also, ESLint requires inline object literals for logger calls.
  if (canRetry) {
    logger.warn(
      {
        jobId,
        attempt,
        modelUsed: response.modelUsed,
        hasThinking,
        similarity: similarity.toFixed(3),
        threshold: DEFAULT_SIMILARITY_THRESHOLD,
        contentLength: cleanContent.length,
        userMessageLength: cleanUserMessage.length,
        totalAttempts: maxAttempts,
      },
      'Response echoes the user message. Retrying...'
    );
  } else {
    logger.error(
      {
        jobId,
        attempt,
        modelUsed: response.modelUsed,
        hasThinking,
        similarity: similarity.toFixed(3),
        threshold: DEFAULT_SIMILARITY_THRESHOLD,
        contentLength: cleanContent.length,
        userMessageLength: cleanUserMessage.length,
        totalAttempts: maxAttempts,
      },
      'All retries echoed the user message.'
    );
  }

  return canRetry ? 'retry' : 'return';
}

/**
 * Log duplicate detection and determine retry action.
 *
 * @returns 'retry' if can retry, 'return' if exhausted
 */
export function logDuplicateDetection(opts: DuplicateDetectionOptions): 'retry' | 'return' {
  const { response, attempt, maxAttempts, matchIndex, jobId, isGuestMode } = opts;
  const canRetry = attempt < maxAttempts;
  const matchedTurnsBack = (matchIndex ?? 0) + 1;

  // NOTE: Do NOT extract logger methods (e.g., const logFn = logger.warn) as this loses
  // the `this` context and causes "Cannot read properties of undefined" pino errors.
  // Also, ESLint requires inline object literals for logger calls.
  if (canRetry) {
    logger.warn(
      { jobId, modelUsed: response.modelUsed, isGuestMode, attempt, matchedTurnsBack },
      'Cross-turn duplication detected. Retrying...'
    );
  } else {
    logger.error(
      { jobId, modelUsed: response.modelUsed, isGuestMode, attempt, matchedTurnsBack },
      'All retries produced duplicate responses.'
    );
  }

  return canRetry ? 'retry' : 'return';
}
