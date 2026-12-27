/**
 * Auto-promotion fallback retry orchestrator.
 *
 * Wraps a generate-attempt callback with a one-shot fallback retry for
 * auto-promoted z.ai requests. When ProviderRouter promotes an OpenRouter
 * `z-ai/<model>` request to z.ai-direct, it attaches a pre-computed
 * OpenRouter passthrough route (`auth.fallback`) ready to swap on failure,
 * unless the OpenRouter catalog confirms the model absent —
 * defense in depth against the whitelist going stale (e.g., z.ai deprecates
 * a model without us noticing).
 *
 * Extracted from GenerationStep to keep that file under the 400-line cap.
 * Pure orchestration; doesn't know about RAG, only about the swap shape.
 */

import { AIProvider } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { type ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import { type MessageContent } from '@tzurot/common-types/types/ai';
import { type SttDispatch } from '@tzurot/common-types/types/sttProvider';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import type { ConversationalRAGService } from '../../../../services/ConversationalRAGService.js';
import type {
  RAGResponse,
  ConversationContext,
} from '../../../../services/ConversationalRAGTypes.js';
import type { DiagnosticCollector } from '../../../../services/DiagnosticCollector.js';
import type { GenerationContext } from '../types.js';
import { resolveApiErrorInfo } from '../../../../utils/apiErrorParser.js';
import { RetryError } from '../../../../utils/retry.js';
import {
  classifyBillingQuotaFailure,
  logQuotaFallbackAudit,
  type AttemptedRoute,
  type QuotaFallbackCategory,
  type QuotaFallbackInfo,
} from '../../../../services/quotaFallback.js';
import {
  authCacheKeyId,
  provenanceFromResolution,
  resolveEffectiveTier,
  type EffectiveTier,
  type KeyProvenance,
} from '../../../../services/effectiveTier.js';
import { hasBudgetForAttempt } from './llmBudget.js';
import type { FallbackResponse } from './RetryDecisionHelper.js';

const logger = createLogger('AutoPromotionFallback');

/**
 * Shape of a single generation attempt — the option object
 * `generateWithDuplicateRetry` accepts. Single source of the contract:
 * `duplicateRetry` types its own parameter with this, so the two files
 * cannot drift by a field.
 */
export interface GenerateAttemptOpts {
  personality: Parameters<ConversationalRAGService['generateResponse']>[0];
  message: MessageContent;
  conversationContext: ConversationContext;
  recentAssistantMessages: string[];
  apiKey: string | undefined;
  sttDispatch: SttDispatch | undefined;
  isGuestMode: boolean;
  keyProvenance: KeyProvenance;
  effectiveTier: EffectiveTier;
  /** The user's OpenRouter opt-out; applied per attempt only when `keyProvenance` is `'user'` and the provider is OpenRouter. */
  providerRoutingOptOut: boolean;
  jobId: string | undefined;
  diagnosticCollector?: DiagnosticCollector;
  configOverrides?: ResolvedConfigOverrides;
  /** Provider the attempt routes to — drives the context-window cap source. */
  effectiveProvider?: AIProvider;
  /** LLM transient-retry budget override; set to 1 on the fail-fast primary attempt. */
  maxLlmAttempts?: number;
  /** Job-wide LLM budget deadline (threaded from GenerationStep). Gates hops
   * and clamps the invoke retry budget — see llmBudget.ts. */
  llmDeadline?: number;
  /**
   * The quota category this attempt inherited from a proactive DEMOTION.
   *
   * A demotion fires only when `checkModelViability` reports the primary pool
   * doomed (see AuthStep), so that pool is not called on this turn and cannot
   * produce the quota error the reactive tier classifies. Carrying the category
   * keeps that tier eligible on the demoted route's own failure — see
   * `tryPromotionDemotion` for why the same user otherwise gets a response on a
   * live 429 and an error on a cached one.
   */
  inheritedQuotaCategory?: QuotaFallbackCategory;
}

export interface GenerateAttemptResult {
  response: RAGResponse;
  duplicateRetries: number;
  emptyRetries: number;
  echoRetries: number;
  leakedThinkingRetries: number;
  /**
   * Why the retry loop rejected the reply it returns, set only when every
   * attempt was rejected and this is the best of them. Absent when the reply
   * was accepted. A rejected reply is never remembered; a repeat or echo is
   * still delivered, leaked thinking and an empty reply are not.
   */
  rejectedAs?: FallbackResponse['reason'];
  /**
   * The provider that actually served the request when it differs from the
   * configured/promoted provider — set to `OpenRouter` only when the fallback
   * swap fired. `undefined` on the happy path (no swap), where the caller's
   * resolved provider is already the effective one. Drives the response
   * footer's model-info link so an OpenRouter-served request links to the
   * OpenRouter model card, not the z.ai docs page — and, via the divergence
   * GenerationStep derives from it (`fallbackFromProvider`), the footer's
   * provider chain that marks the route as a fallback.
   */
  effectiveProviderUsed?: AIProvider;
  /**
   * The guest-mode flag the SERVING attempt actually ran under, set only when
   * a fallback swap changed the credentials mid-turn (a credit-exhausted BYOK
   * request retargeted onto the system key runs with guest semantics).
   * `undefined` on the happy path, where the caller's own isGuestMode is
   * already effective. Consumers use `effectiveIsGuestMode ?? isGuestMode` —
   * the usage row's `byok` column derives from this, so a stale value
   * misclassifies a system-key rescue as BYOK spend.
   */
  effectiveIsGuestMode?: boolean;
  /**
   * Footer announce info for a swap that SERVED the response, set only when
   * the promoted attempt's failure classifies as a quota-class category (the
   * three the footer renders). Without this, the FIRST fallback response of
   * a doom window showed "via OpenRouter" with no `from → to (reason)`
   * breadcrumb — only subsequent requests (proactive demotion off the doom
   * cache) carried it. A non-quota swap reason (catalog drift) still gets no
   * REASON here — the annotation vocabulary is quota-shaped — but it is no
   * longer unmarked: every served swap now renders a provider chain on the
   * footer, derived in GenerationStep from the provider divergence rather
   * than from this field.
   */
  autoPromotionFallback?: QuotaFallbackInfo;
}

type GenerateAttempt = (opts: GenerateAttemptOpts) => Promise<GenerateAttemptResult>;

type AutoPromotionFallbackRoute = NonNullable<GenerationContext['auth']>['fallback'];

/**
 * Whether `runWithAutoPromotionFallback` will run the fallback route when the
 * primary fails: a fallback exists and it is not a guest-mode route on the
 * system key. Single source of that guard, shared with `routesAttemptedByPrimary`.
 */
export function willAttemptAutoPromotionFallback(
  fallback: AutoPromotionFallbackRoute
): fallback is NonNullable<AutoPromotionFallbackRoute> {
  if (fallback === undefined) {
    return false;
  }
  const keyProvenance = provenanceFromResolution(fallback.source, fallback.apiKey);
  return resolveEffectiveTier({ keyProvenance }) === 'paid';
}

/**
 * The routes `runWithAutoPromotionFallback` runs for this primary, in the order
 * it runs them: the primary route, then the fallback route when the wrapper
 * will attempt it. Shares the wrapper's guard so the two cannot drift. The
 * reactive quota fallback excludes these so it never re-runs a route that
 * already failed this job.
 */
export function routesAttemptedByPrimary(
  opts: GenerateAttemptOpts,
  fallback: AutoPromotionFallbackRoute
): AttemptedRoute[] {
  // Widened: the schema defaults `provider`, but a personality built outside
  // the loader (fixtures, older cached shapes) may omit it; absent means OpenRouter.
  const personalityProvider: string | undefined = opts.personality.provider;
  const routes: AttemptedRoute[] = [
    {
      provider: opts.effectiveProvider ?? personalityProvider ?? AIProvider.OpenRouter,
      model: opts.personality.model,
    },
  ];
  if (willAttemptAutoPromotionFallback(fallback)) {
    routes.push({ provider: fallback.provider, model: fallback.model });
  }
  return routes;
}

/**
 * Run an attempt; if it fails AND `fallback` is set, swap personality + apiKey
 * to the fallback route and retry once. The fallback contains the original
 * (pre-promotion) `z-ai/<model>` form + OpenRouter key, so the retry hits
 * OpenRouter as if no promotion had occurred.
 *
 * Common case (`fallback === undefined`): straight passthrough, no overhead.
 * If the fallback retry also fails, the ORIGINAL error is propagated untouched
 * (class, category, AND message — `parseApiError` classifies via regex over the
 * message text, so appending the fallback's text there could flip the category
 * to whatever the fallback's wording happens to match first). The fallback's
 * failure rides a SEPARATE property (`attachFallbackFailure`) that the
 * error-result composer reads AFTER classification — the user must see the
 * whole picture, not just half of it. Observed shape: z.ai rate-limits, the
 * OpenRouter rescue then dies on a 402 credit check, and the surfaced "rate
 * limit" alone left the user unaware a fallback was even attempted.
 *
 * Worst-case LLM call count = 1 (z.ai initial) + ≤3 (OpenRouter inner-loop
 * retries on duplicate/empty responses). Inner `generateWithDuplicateRetry`
 * does NOT retry on HTTP errors — those rethrow immediately (see
 * GenerationStep.ts:147-161), so a z.ai HTTP failure escapes the inner loop
 * after a single call rather than consuming the 3-attempt retry budget.
 */
export async function runWithAutoPromotionFallback(
  attempt: GenerateAttempt,
  opts: GenerateAttemptOpts,
  fallback: AutoPromotionFallbackRoute
): Promise<GenerateAttemptResult> {
  if (!willAttemptAutoPromotionFallback(fallback)) {
    // No fallback, or a guest-mode fallback that resolved onto the SYSTEM
    // OpenRouter key — rescuing would run the PAID z-ai/<model> on the
    // owner's key (owner-cost boundary). Let the failure propagate; the
    // reactive quota fallback downstream retargets guests to the free
    // default correctly.
    return attempt(opts);
  }

  try {
    // Fail fast on the primary attempt: a fallback exists, so a transient z.ai
    // failure (429/overload) should swap to OpenRouter immediately rather than
    // burning the full ~3×retry budget (a z.ai 429 can take ~110s per attempt).
    return await attempt({ ...opts, maxLlmAttempts: 1 });
  } catch (originalError) {
    logger.warn(
      {
        jobId: opts.jobId,
        err: originalError,
        promotedProvider: opts.personality.provider,
        promotedModel: opts.personality.model,
        fallbackProvider: fallback.provider,
        fallbackModel: fallback.model,
      },
      'Auto-promoted z.ai request failed; retrying via OpenRouter fallback (catalog drift defense)'
    );

    // Job-wide budget: a spent deadline must not start another 300s attempt —
    // propagate the pristine original error untouched.
    if (!hasBudgetForAttempt(opts.llmDeadline)) {
      logger.warn(
        { jobId: opts.jobId },
        'LLM job budget exhausted before auto-promotion fallback hop — propagating original error'
      );
      throw originalError;
    }

    const fallbackPersonality = {
      ...opts.personality,
      provider: fallback.provider,
      model: fallback.model,
    };

    const fallbackProvenance = provenanceFromResolution(fallback.source, fallback.apiKey);
    const fallbackTier = resolveEffectiveTier({ keyProvenance: fallbackProvenance });

    try {
      const fallbackResult = await attempt({
        ...opts,
        personality: fallbackPersonality,
        apiKey: fallback.apiKey,
        isGuestMode: fallback.isGuestMode,
        keyProvenance: fallbackProvenance,
        effectiveTier: fallbackTier,
        // The fallback route is, by construction, the OpenRouter passthrough —
        // so the context-window cap must now derive from OpenRouter, not z.ai.
        effectiveProvider: AIProvider.OpenRouter,
      });
      // OpenRouter actually served this request (the promoted z.ai call failed),
      // so report it as the effective provider for the footer model-info link —
      // and, for BILLING-class failures, the announce breadcrumb (same shape
      // the proactive demotion attaches from the doom cache). The narrow
      // billing classifier — not the wide D12 retargetable set — because this
      // swap is a same-model route recovery: a routing hiccup (catalog-drift
      // 404, flaky 5xx) gets no quota-shaped REASON, since that vocabulary
      // would misdescribe it. The swap itself is still marked, on the footer's
      // provider chain, which GenerationStep derives from the effective-vs-
      // configured provider divergence. Classifier (not a hand-rolled
      // parseApiError) because it trusts an ApiError's own .info.category —
      // the rate-limit-cache short-circuit throws a synthetic ApiError whose
      // generic message would regex-parse to the WRONG category.
      const category = classifyBillingQuotaFailure(originalError);
      if (category === null) {
        return {
          ...fallbackResult,
          effectiveProviderUsed: AIProvider.OpenRouter,
          effectiveIsGuestMode: fallback.isGuestMode,
        };
      }
      const info: QuotaFallbackInfo = {
        fromModel: opts.personality.model,
        toModel: fallback.model,
        category,
        mode: 'reactive',
      };
      // Audit-log parity with the other two announce sources (module
      // invariant: every fire is announced AND audit-logged) — the fallback
      // route's key is the one that actually served the rescued request.
      logQuotaFallbackAudit(info, {
        jobId: opts.jobId,
        // Identity follows the fallback credential's own provenance field.
        // Guest fallbacks bail at entry, so this is `user:<id>` today — but
        // deriving from the field keeps the audit right if that gate moves.
        cacheKeyId: authCacheKeyId(
          { keyProvenance: fallbackProvenance },
          fallback.apiKey,
          payerIdOf(opts.conversationContext)
        ),
      });
      return {
        ...fallbackResult,
        effectiveProviderUsed: AIProvider.OpenRouter,
        effectiveIsGuestMode: fallback.isGuestMode,
        autoPromotionFallback: info,
      };
    } catch (fallbackError) {
      logger.error(
        { jobId: opts.jobId, err: originalError, fallbackErr: fallbackError },
        'Auto-promotion fallback retry also failed; propagating original error (summary attached)'
      );
      // Carry the fallback's failure on a separate property — NOT the message.
      // parseApiError classifies via regex over message text, so appending here
      // could flip the root-cause category to whatever the fallback's wording
      // matches first (e.g. MODEL_NOT_FOUND → RATE_LIMIT). The composer in
      // GenerationStep appends it to the user-facing string AFTER classification.
      // The attempted route and its category ride along so the error footer can
      // name each route's own reason instead of showing only the primary.
      //
      // Summarize and classify the UNWRAPPED error: the retry machinery rethrows
      // a RetryError whose own message is the generic wrapper ("LLM invocation
      // (<model>) failed with non-retryable error"), which buries the provider
      // detail the user actually needs (e.g. OpenRouter's 402 "requires more
      // credits, or fewer max_tokens"). Same unwrap the primary error gets
      // before classification in GenerationStep's composer.
      const { summary, category } = extractFallbackFailure(fallbackError);
      attachFallbackFailure(originalError, {
        summary,
        provider: fallback.provider,
        category,
      });
      throw originalError;
    }
  }
}

/**
 * Property key for the fallback-failure info carried on the propagated
 * original error. A registered symbol (not a string key) so it can't collide
 * with real error fields and won't leak into JSON/log serialization.
 */
const FALLBACK_FAILURE_INFO = Symbol.for('tzurot.fallbackFailureInfo');

/** What the both-fail path records about the failed fallback attempt. */
interface FallbackFailureInfo {
  /** Capped summary of the fallback's failure; feeds technicalMessage (log-only). */
  summary: string;
  /** Provider of the attempted fallback route, supplied by the caller. */
  provider: string;
  /** Resolved error category of the attempt `provider` names. */
  category?: ApiErrorCategory;
}

const API_ERROR_CATEGORIES: ReadonlySet<unknown> = new Set(Object.values(ApiErrorCategory));

function isApiErrorCategory(value: unknown): value is ApiErrorCategory {
  return API_ERROR_CATEGORIES.has(value);
}

/** Unwrap a failed attempt error once, returning its capped summary and resolved category. */
function extractFallbackFailure(attemptError: unknown): {
  summary: string;
  category: ApiErrorCategory;
} {
  const unwrapped = attemptError instanceof RetryError ? attemptError.lastError : attemptError;
  return {
    summary: summarizeError(unwrapped),
    category: resolveApiErrorInfo(unwrapped).category,
  };
}

/**
 * Attach the fallback attempt's failure info to the error about to be
 * rethrown. Exported for test fixtures that need a prior failure without a
 * category, because {@link mergeFallbackFailure} resolves a category on every
 * call; runtime callers outside this module use {@link mergeFallbackFailure}.
 *
 * @internal
 */
export function attachFallbackFailure(error: unknown, info: FallbackFailureInfo): void {
  if (error !== null && typeof error === 'object') {
    (error as Record<PropertyKey, unknown>)[FALLBACK_FAILURE_INFO] = info;
  }
}

/**
 * Merge one rescue attempt's failure into the single-valued announce
 * attachment slot (the auto-promotion wrapper may already have used it —
 * merge rather than clobber, so no rescue attempt goes unannounced). When no
 * prior failure info is attached, records the caller-supplied `provider`
 * alongside the unwrapped summary and resolved category. When a prior failure
 * info is already attached, its `provider` and `category` are kept (the first
 * failed further attempt is the one named) and only the summary is extended.
 */
export function mergeFallbackFailure(
  originalError: unknown,
  options: { attemptError: unknown; provider: AIProvider; model: string }
): void {
  const { attemptError, provider, model } = options;
  const { summary, category } = extractFallbackFailure(attemptError);
  const prior = getFallbackFailureInfo(originalError);
  if (prior !== undefined) {
    attachFallbackFailure(originalError, {
      ...prior,
      summary: `${prior.summary}; quota-fallback retry (${model}) also failed: ${summary}`,
    });
    return;
  }
  attachFallbackFailure(originalError, {
    summary,
    provider,
    category,
  });
}

/** Read the fallback-failure info off a caught error, shape-checked. */
function getFallbackFailureInfo(error: unknown): FallbackFailureInfo | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }
  const value = (error as Record<PropertyKey, unknown>)[FALLBACK_FAILURE_INFO];
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const info = value as Partial<FallbackFailureInfo>;
  if (typeof info.summary !== 'string' || typeof info.provider !== 'string') {
    return undefined;
  }
  return isApiErrorCategory(info.category)
    ? { summary: info.summary, provider: info.provider, category: info.category }
    : { summary: info.summary, provider: info.provider };
}

/**
 * Read the fallback-failure summary off a caught error, if a failed
 * auto-promotion fallback attached one. Used by the error-result composer to
 * append the second half of the story AFTER classification has run on the
 * pristine message.
 */
export function getFallbackFailureSummary(error: unknown): string | undefined {
  return getFallbackFailureInfo(error)?.summary;
}

/**
 * Provider of the fallback route that was attempted and also failed, if any.
 * Feeds the error result's `fallbackProviderAttempted` metadata so the footer
 * can name both routes (or note both models on the same route) rather than
 * mis-attributing the primary as the only attempt.
 */
export function getAttemptedFallbackProvider(error: unknown): string | undefined {
  return getFallbackFailureInfo(error)?.provider;
}

/**
 * Error category of the fallback attempt that also failed, if any.
 * Feeds the error result's `fallbackFailureCategory` metadata so the footer
 * can name each route's own reason.
 */
export function getFallbackFailureCategory(error: unknown): ApiErrorCategory | undefined {
  return getFallbackFailureInfo(error)?.category;
}

/**
 * Compose the diagnostic error string: the pristine original message plus the
 * fallback-failure summary when one was attached. MUST be called only after
 * classification (`parseApiError`) has run — that's the whole point of keeping
 * the summary off the message.
 *
 * The base is the UNWRAPPED error, mirroring what the fallback summary and the
 * classifier both do: a `RetryError`'s own message is the generic wrapper
 * ("LLM invocation (<model>) failed with non-retryable error"), which buries
 * the provider detail that makes the log line useful. Unwrapping keeps this
 * string's root cause consistent with `errorInfo.technicalMessage`, which is
 * derived from the same unwrapped error.
 */
export function composeFallbackAwareErrorMessage(error: unknown): string {
  // `RetryError.lastError` is `unknown` — when it isn't an Error there is no
  // root-cause message to lead with, so keep the wrapper's own text rather
  // than degrading to the placeholder.
  const unwrapped = error instanceof RetryError ? error.lastError : error;
  const baseError = unwrapped instanceof Error ? unwrapped : error;
  const base = baseError instanceof Error ? baseError.message : 'Unknown error';
  const summary = getFallbackFailureSummary(error);
  return summary !== undefined ? `${base} — fallback via OpenRouter also failed: ${summary}` : base;
}

/**
 * Fold the fallback-failure summary into an already-classified error info's
 * `technicalMessage` (log/diagnostic-only — bot-client's `buildErrorContent`
 * does not read it; the error spoiler carries category + ref only).
 * Classification fields (category/type/shouldRetry) are untouched: they were
 * derived from the pristine message and must stay that way. No summary → the
 * info passes through unchanged.
 */
export function withFallbackFailure<T extends { technicalMessage?: string }>(
  errorInfo: T,
  error: unknown
): T {
  const summary = getFallbackFailureSummary(error);
  if (summary === undefined) {
    return errorInfo;
  }
  const base = errorInfo.technicalMessage ?? (error instanceof Error ? error.message : 'Unknown');
  return {
    ...errorInfo,
    technicalMessage: `${base} — fallback via OpenRouter also failed: ${summary}`,
  };
}

/**
 * Short summary of the fallback's failure for `technicalMessage` (log-only).
 * Provider messages can run long (the OpenRouter 402 includes token math); cap
 * it so log lines stay bounded. Sliced via code points (Array.from) so
 * a multi-byte character at the boundary can't be split into a mangled surrogate.
 */
export function summarizeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const MAX = 160;
  const points = Array.from(message);
  return points.length > MAX ? `${points.slice(0, MAX).join('')}…` : message;
}
