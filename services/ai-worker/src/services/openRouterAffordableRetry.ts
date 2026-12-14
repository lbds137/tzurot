/**
 * OpenRouter 402 Affordable-Budget Retry
 *
 * The single capped retry `invokeModelAndClean` makes when OpenRouter answers
 * HTTP 402 with a `"can only afford N"` count, plus the helpers that clamp the
 * retry's `thinking` level and demote the turn to credit exhaustion when the
 * retry cannot succeed. Split out of `modelInvocation.ts` for size.
 */

import { type BaseMessage } from '@langchain/core/messages';
import { AIProvider, AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import type { ThinkingLevel } from '@tzurot/common-types/schemas/llmAdvancedParams';
import {
  ApiErrorCategory,
  ApiErrorType,
  USER_ERROR_MESSAGES,
} from '@tzurot/common-types/constants/error';
import type { ApiErrorInfo } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { RetryError } from '../utils/retry.js';
import { ApiError, extractAffordableTokens, resolveApiErrorInfo } from '../utils/apiErrorParser.js';
import { hasBudgetForAttempt } from '../jobs/handlers/pipeline/steps/llmBudget.js';
import { type LLMInvoker } from './LLMInvoker.js';
import { getEffectiveMaxTokens, resolvesAsReasoningModel } from './ModelFactory.js';
import { SYSTEM_CACHE_KEY_ID } from './RateLimitCache.js';
import { creditExhaustionCache } from '../redis.js';
import type { ModelInvocationOptions } from './ConversationalRAGTypes.js';
import type { ChatModelResult, ModelConfig } from './modelFactory/types.js';

// The log NAME stays 'ConversationalRAGService' although the code moved: these
// lines carried that name before the extraction, and production log queries
// key on it (the same name `modelInvocation.ts` logs under).
const logger = createLogger('ConversationalRAGService');

export interface AffordableBudgetInvokeParams {
  llmInvoker: LLMInvoker;
  modelCallConfig: ModelConfig;
  model: ChatModelResult['model'];
  modelName: string;
  expectsRawResponse: boolean;
  messages: BaseMessage[];
  cacheKeyId: string;
  provider: AIProvider;
  keyProvenance: ModelInvocationOptions['keyProvenance'];
  imageCount: number;
  audioCount: number;
  maxAttempts: number | undefined;
  llmDeadline: number | undefined;
}

export type BaseInvokeOptions = Omit<
  Parameters<LLMInvoker['invokeWithRetry']>[0],
  'model' | 'expectsRawResponse'
>;

const NON_OFF_THINKING_LEVELS_DESCENDING: readonly Exclude<ThinkingLevel, 'off'>[] = [
  'max',
  'xhigh',
  'high',
  'medium',
  'low',
  'minimal',
];

/**
 * Clamp a configured `thinking` level downward so its scaled reasoning budget
 * fits inside `affordableTokens` on a capped 402 retry. Never raises `thinking`
 * above the configured level; returns `'off'` when `affordableTokens` is below
 * `AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS.minimal`.
 *
 * An unset level on a reasoning-capable model (`modelReasons`) is clamped as if
 * it were `'medium'` — the level whose cap the first attempt requested — so the
 * retry's reasoning cannot outgrow the affordable budget. An unset level on a
 * non-reasoning model stays unset.
 */
export function clampThinkingForBudget(
  thinking: ThinkingLevel | undefined,
  affordableTokens: number,
  modelReasons: boolean
): ThinkingLevel | undefined {
  const effectiveThinking = thinking ?? (modelReasons ? 'medium' : undefined);
  if (effectiveThinking === undefined || effectiveThinking === 'off') {
    return effectiveThinking;
  }
  const startIdx = NON_OFF_THINKING_LEVELS_DESCENDING.indexOf(effectiveThinking);
  for (let i = Math.max(0, startIdx); i < NON_OFF_THINKING_LEVELS_DESCENDING.length; i += 1) {
    const level = NON_OFF_THINKING_LEVELS_DESCENDING[i];
    if (AI_DEFAULTS.REASONING_MODEL_MAX_TOKENS[level] <= affordableTokens) {
      return level;
    }
  }
  return 'off';
}

/**
 * Throw a permanent `CREDIT_EXHAUSTION` `ApiError` built from `errorInfo` so
 * `quotaFallbackRunner` rescues this turn onto the free default without
 * touching `creditExhaustionCache`.
 */
function throwCreditExhaustion(errorInfo: ApiErrorInfo): never {
  const userMessage = USER_ERROR_MESSAGES[ApiErrorCategory.CREDIT_EXHAUSTION];
  throw new ApiError(errorInfo.technicalMessage ?? userMessage, {
    ...errorInfo,
    shouldRetry: false,
    type: ApiErrorType.PERMANENT,
    category: ApiErrorCategory.CREDIT_EXHAUSTION,
    userMessage,
  });
}

/**
 * Record credit exhaustion for a user-provenance key and throw a permanent
 * `CREDIT_EXHAUSTION` `ApiError` so `quotaFallbackRunner` rescues Turn 1 onto
 * the free default and `AuthStep` demotes Turn 2+.
 *
 * Gates cache writes on `keyProvenance === 'user' && cacheKeyId.length > 0 &&
 * cacheKeyId !== SYSTEM_CACHE_KEY_ID` so a single request's failed retry does not
 * poison shared `'system'` guest traffic.
 */
async function markAndThrowCreditExhaustion(
  errorInfo: ApiErrorInfo,
  cacheKeyId: string,
  keyProvenance: ModelInvocationOptions['keyProvenance']
): Promise<never> {
  // Sibling gate: LLMInvoker.cacheCreditExhaustionOnFailure covers the generic failure path
  // (it skips the system key only for affordable-count 402s); this one covers the
  // affordable-retry demotion and marks user-provenance keys only. The two gates agree even
  // though this one checks `keyProvenance === 'user'` and LLMInvoker only `cacheKeyId`:
  // `authCacheKeyId` (effectiveTier.ts) maps non-user provenance to `SYSTEM_CACHE_KEY_ID`.
  if (keyProvenance === 'user' && cacheKeyId.length > 0 && cacheKeyId !== SYSTEM_CACHE_KEY_ID) {
    await creditExhaustionCache.markCreditExhausted({ cacheKeyId });
  }
  throwCreditExhaustion(errorInfo);
}

/**
 * Handle an OpenRouter HTTP 402 classified as `QUOTA_EXCEEDED` (i.e., `"can
 * only afford N"` where `N >= AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS`):
 * - If `N < requestedMaxTokens` and the job deadline still has budget, rebuild
 *   the model with `maxTokens: N` (and `thinking` clamped downward to fit) and
 *   invoke once via `invokeWithRetry` (which can still perform its own internal
 *   `withRetry` attempts on transient errors within the remaining job budget).
 * - If `N >= requestedMaxTokens`, skip retrying and rethrow `err` unchanged
 *   (conservative: avoids poisoning the account-wide `low-credit` cache on
 *   ambiguous provider discrepancy evidence).
 * - If the retry fails:
 *   - Already `CREDIT_EXHAUSTION` → rethrow `retryErr` unchanged. This path IS
 *     cache-marked: the retry runs `invokeWithRetry` with `baseInvokeOptions`
 *     (which carries `cacheKeyId`), so
 *     `LLMInvoker.cacheCreditExhaustionOnFailure` has already marked
 *     `creditExhaustionCache` before the rethrow (the system key is skipped
 *     when an affordable token count parses).
 *   - Another 402 (not `CREDIT_EXHAUSTION`) that still reports an affordable
 *     count (so `N2 >= AI_DEFAULTS.MINIMAL_REPLY_MAX_TOKENS`: the balance is
 *     usable, just short of this request) → throw permanent `CREDIT_EXHAUSTION`
 *     built from the original 402's error info without marking
 *     `creditExhaustionCache`, demoting this turn only.
 *   - Another 402 (not `CREDIT_EXHAUSTION`) with no affordable count → mark
 *     `creditExhaustionCache` (user keys only) and throw permanent
 *     `CREDIT_EXHAUSTION` from the retry's error info.
 *   - Any other error (e.g., 400 when a model refuses `thinking: 'off'`, or
 *     5xx) → throw permanent `CREDIT_EXHAUSTION` built from the original 402's
 *     error info without marking `creditExhaustionCache`, rescuing this turn
 *     onto the free default without demoting subsequent turns.
 */
export async function handleOpenRouter402AffordableRetry(
  params: AffordableBudgetInvokeParams,
  baseInvokeOptions: BaseInvokeOptions,
  err: unknown
): Promise<BaseMessage> {
  const underlying = err instanceof RetryError ? err.lastError : err;
  const errorInfo = resolveApiErrorInfo(underlying);
  if (
    params.provider !== AIProvider.OpenRouter ||
    errorInfo.statusCode !== 402 ||
    errorInfo.category !== ApiErrorCategory.QUOTA_EXCEEDED
  ) {
    throw err;
  }

  const affordableTokens = extractAffordableTokens(underlying);
  if (affordableTokens === null) {
    throw err;
  }

  const requestedMaxTokens = getEffectiveMaxTokens(
    params.modelName,
    params.modelCallConfig.maxTokens,
    params.modelCallConfig.thinking,
    params.modelCallConfig.supportsReasoning
  );

  if (affordableTokens >= requestedMaxTokens) {
    logger.info(
      { modelName: params.modelName, requestedMaxTokens, affordableTokens },
      'OpenRouter 402 affordable token budget is not smaller than requested maxTokens — skipping affordable retry'
    );
    throw err;
  }

  if (!hasBudgetForAttempt(params.llmDeadline)) {
    logger.warn(
      { modelName: params.modelName, requestedMaxTokens, affordableTokens },
      'Skipping OpenRouter 402 affordable-budget retry — job LLM deadline budget exhausted'
    );
    throw err;
  }

  const retryThinking = clampThinkingForBudget(
    params.modelCallConfig.thinking,
    affordableTokens,
    resolvesAsReasoningModel(params.modelName, params.modelCallConfig.supportsReasoning)
  );
  logger.info(
    { modelName: params.modelName, requestedMaxTokens, affordableTokens, retryThinking },
    'Retrying OpenRouter call once within affordable max_tokens budget'
  );
  // Retries at exactly N, not N minus a margin. If the provider's estimate shifts and the retry
  // 402s with a still-usable affordable count, the handler demotes this turn only without
  // marking creditExhaustionCache, so the worst case is one rescued turn.
  const retryModelResult = params.llmInvoker.getModel({
    ...params.modelCallConfig,
    maxTokens: affordableTokens,
    thinking: retryThinking,
  });

  try {
    return await params.llmInvoker.invokeWithRetry({
      ...baseInvokeOptions,
      model: retryModelResult.model,
      expectsRawResponse: retryModelResult.expectsRawResponse,
    });
  } catch (retryErr) {
    const retryUnderlying = retryErr instanceof RetryError ? retryErr.lastError : retryErr;
    const retryInfo = resolveApiErrorInfo(retryUnderlying);
    if (retryInfo.category === ApiErrorCategory.CREDIT_EXHAUSTION) {
      throw retryErr;
    }
    if (retryInfo.statusCode === 402) {
      const retryAffordableTokens = extractAffordableTokens(retryUnderlying);
      if (retryAffordableTokens !== null) {
        logger.info(
          { modelName: params.modelName, affordableTokens, retryAffordableTokens },
          'OpenRouter 402 persisted with a usable balance after affordable-budget retry — demoting turn to credit exhaustion without caching'
        );
        throwCreditExhaustion(errorInfo);
      }
      logger.info(
        { modelName: params.modelName, affordableTokens },
        'OpenRouter 402 persisted after affordable-budget retry — demoting to credit exhaustion'
      );
      return markAndThrowCreditExhaustion(retryInfo, params.cacheKeyId, params.keyProvenance);
    }
    logger.info(
      {
        modelName: params.modelName,
        affordableTokens,
        retryCategory: retryInfo.category,
        retryStatus: retryInfo.statusCode,
      },
      'Affordable-budget retry failed with non-402 error — demoting turn to credit exhaustion without caching'
    );
    throwCreditExhaustion(errorInfo);
  }
}
