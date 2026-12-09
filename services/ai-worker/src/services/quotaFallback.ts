/**
 * Tier-aware quota fallback (profiles Phase 0).
 *
 * When generation fails on a quota-class error — or the resolved model is
 * already known-doomed via the exhaustion/rate caches — retarget ONCE to the
 * tier-aware admin default instead of failing the turn:
 *
 *   QUOTA_EXCEEDED  + BYOK  → global (paid) default on the user's own key
 *                             (model-scoped block; a different model has its
 *                             own headroom on the same account)
 *   QUOTA_EXCEEDED  + guest → free default (already on the system key)
 *   CREDIT_EXHAUSTION + BYOK → free default FORCED onto the system key —
 *                             the account is broke across ALL models, and a
 *                             user has exactly one OpenRouter key, so the only
 *                             different billing entity is the system key.
 *                             Guest-mode semantics (free model, zero owner
 *                             cost); topping up restores instantly via the
 *                             wallet-update cache-clear edge.
 *   CREDIT_EXHAUSTION + guest → terminal (the system key itself is broke —
 *                             no different billing entity exists)
 *
 * Every fire is announced (footer names both models) and audit-logged.
 * Retargeting is ONE hop and swaps the FULL parameter set from the target
 * config — the primary preset's sampling params were tuned for a different
 * model and must not leak onto the fallback.
 */

import {
  AI_DEFAULTS,
  AIProvider,
  isFreeModel,
  stripZaiPrefix,
} from '@tzurot/common-types/constants/ai';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { getFreeTextFloor } from './freeFloors.js';
import {
  ApiErrorCategory,
  GUEST_MODE_CATEGORY,
  type KEY_INVALID_CATEGORY,
} from '@tzurot/common-types/constants/error';
import { applyLlmOverrideParams } from '@tzurot/common-types/schemas/llmAdvancedParams';
import { isUsableContextWindow } from '@tzurot/common-types/utils/contextWindowCap';
import { type ResolvedLlmConfig } from '@tzurot/common-types/types/configResolution';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { LlmConfigResolver } from '@tzurot/config-resolver';
import { resolveApiErrorInfo } from '../utils/apiErrorParser.js';
import { RetryError } from '../utils/retry.js';
import type { CreditExhaustionCache } from './CreditExhaustionCache.js';
import type { EffectiveTier, KeyProvenance } from './effectiveTier.js';
import type { KeyInvalidCache } from './KeyInvalidCache.js';
import { SYSTEM_CACHE_KEY_ID, type RateLimitCache } from './RateLimitCache.js';

const logger = createLogger('QuotaFallback');

/**
 * The retargetable failure classes (D12: quota-class + availability-class +
 * provider-side censorship). Deliberately NOT retargetable: AUTHENTICATION
 * (the user's key is broken — surface the actionable fix), BAD_REQUEST (a
 * config bug to surface, not availability), FREE_TIER_QUOTA (remediation is
 * BYOK). Censorship note: CENSORED/CONTENT_POLICY are exclusively
 * provider-emitted today (verified: the "ext" marker sites + provider-message
 * regexes); if an internal Tzurot moderation layer is ever added, it MUST
 * throw a distinct non-retargetable category — a rejection by OUR policy must
 * never descend to another model.
 */
export type QuotaFallbackCategory =
  | ApiErrorCategory.QUOTA_EXCEEDED
  | ApiErrorCategory.CREDIT_EXHAUSTION
  | ApiErrorCategory.RATE_LIMIT
  | ApiErrorCategory.MODEL_NOT_FOUND
  | ApiErrorCategory.ROUTING_EXHAUSTED
  | ApiErrorCategory.SERVER_ERROR
  | ApiErrorCategory.TIMEOUT
  | ApiErrorCategory.NETWORK
  | ApiErrorCategory.EMPTY_RESPONSE
  | ApiErrorCategory.CENSORED
  | ApiErrorCategory.CONTENT_POLICY
  | ApiErrorCategory.PROVIDER_CONTENT_REFUSED;

// GUEST_MODE_CATEGORY is single-sourced in common-types' error.ts (imported
// above) — deliberately NOT a member of `QuotaFallbackCategory`: that union
// narrows from `ApiErrorCategory` (a type predicate TypeScript rejects the
// moment a non-enum literal joins it), and no failure occurred here — the
// guest simply may not run a paid model on the system key. It shares the
// announce carrier below because the footer question is identical.

// KEY_INVALID_CATEGORY is likewise single-sourced in common-types and NOT a
// `QuotaFallbackCategory` member: AUTHENTICATION is deliberately
// non-retargetable. Its single producer is the pre-route demoted arm
// (`buildPostRouteLlmAuth`) — never the fallback runner.

/** Every reason a model swap can be announced with: a retargetable failure, guest mode, or a rejected key. */
type QuotaFallbackAnnounceCategory =
  QuotaFallbackCategory | typeof GUEST_MODE_CATEGORY | typeof KEY_INVALID_CATEGORY;

/** Announce/audit carrier — rides result metadata to the footer. */
export interface QuotaFallbackInfo {
  fromModel: string;
  toModel: string;
  category: QuotaFallbackAnnounceCategory;
  mode: 'proactive' | 'reactive';
}

export interface QuotaFallbackCaches {
  creditExhaustion: CreditExhaustionCache;
  keyInvalid: KeyInvalidCache;
  rateLimit: RateLimitCache;
  /**
   * OpenRouter catalog presence probe: `true` listed, `false` genuinely absent,
   * `null` catalog unavailable. Rides this bag because it answers the same
   * "is this model attemptable?" question the doom caches do, at the same
   * seams. Optional and fail-open: an unwired probe (test fixtures) or a `null`
   * result never vetoes — an unavailable catalog must not block a rescue.
   */
  catalogPresence?: (model: string) => Promise<boolean | null>;
}

/** A selected retarget: the target config, and whether the billing entity changes. */
export interface QuotaFallbackTarget {
  config: ResolvedLlmConfig;
  /**
   * True only on the credit-exhausted-BYOK path: the retry must run on the
   * system key with guest-mode semantics (the user's own account is broke
   * across all models).
   */
  forceSystemKey: boolean;
}

/** A route a job has already run: the provider that served it and the model id it ran. */
export interface AttemptedRoute {
  /** Provider the attempt was routed to (exact string, e.g. `openrouter`, `zai-coding`). */
  provider: string;
  /** Model id as the attempt carried it (OpenRouter `z-ai/` form or z.ai-direct bare form). */
  model: string;
}

/**
 * Whether `route` is among the routes a job already attempted.
 *
 * The model is compared through `stripZaiPrefix` (lowercased, leading `z-ai/`
 * removed), so `Z-AI/GLM-5.3-Flash` and `glm-5.3-flash` name the same model.
 * The provider is compared EXACTLY: z.ai-direct and OpenRouter serving the
 * same model are different routes (different endpoint, key and failure
 * domain), so a failure on one says nothing about the other.
 */
export function isRouteAttempted(
  route: AttemptedRoute,
  attempted: readonly AttemptedRoute[] | undefined
): boolean {
  if (attempted === undefined) {
    return false;
  }
  const model = stripZaiPrefix(route.model);
  return attempted.some(
    entry => entry.provider === route.provider && stripZaiPrefix(entry.model) === model
  );
}

const RETARGETABLE_CATEGORIES: ReadonlySet<ApiErrorCategory> = new Set([
  ApiErrorCategory.QUOTA_EXCEEDED,
  ApiErrorCategory.CREDIT_EXHAUSTION,
  // A live 429 classifies as RATE_LIMIT; retarget the SAME way as
  // QUOTA_EXCEEDED (different default model, same key) so the FAILING turn is
  // rescued in-turn instead of only subsequent turns (proactive cache path).
  ApiErrorCategory.RATE_LIMIT,
  // Availability-class (D12): the model is unhealthy but the user's key is
  // fine — retarget with QUOTA_EXCEEDED-like semantics, never an entity swap.
  // SERVER_ERROR, TIMEOUT, NETWORK, and EMPTY_RESPONSE below reach the runner
  // only after the in-attempt retry ladder exhausts (they are transient in
  // PERMANENT_ERROR_CATEGORIES terms, so the ladder retries them; see also
  // CAUSE_PRECEDENCE_CATEGORIES below). MODEL_NOT_FOUND is the exception: it
  // IS a member of PERMANENT_ERROR_CATEGORIES, so the ladder fails fast on it
  // and it reaches the runner directly, without going through the retry
  // ladder at all.
  ApiErrorCategory.MODEL_NOT_FOUND,
  // ROUTING_EXHAUSTED joins the availability class beside MODEL_NOT_FOUND: a
  // different model routes to different hosts, so a routing miss on the
  // configured model does not describe the retarget target. Like
  // SERVER_ERROR/TIMEOUT/NETWORK below, it is transient in
  // PERMANENT_ERROR_CATEGORIES terms, so the retry ladder runs first and the
  // runner sees it only after the ladder exhausts.
  ApiErrorCategory.ROUTING_EXHAUSTED,
  ApiErrorCategory.SERVER_ERROR,
  ApiErrorCategory.TIMEOUT,
  ApiErrorCategory.NETWORK,
  ApiErrorCategory.EMPTY_RESPONSE,
  // Provider-side censorship (owner-refined): a censored model refusing
  // content Tzurot permits gets routed around. See the union's doc note on
  // the internal-moderation guard.
  ApiErrorCategory.CENSORED,
  ApiErrorCategory.CONTENT_POLICY,
  // PROVIDER_CONTENT_REFUSED joins the two above. It began as an image-input
  // filter class that the vision fallback chain routes around tier-by-tier,
  // and that chain still owns the image case; but the z.ai content-safety
  // pattern classifies TEXT refusals into it too, and those reach this path
  // (attachments arrive here pre-converted to text descriptions). Pinned by
  // the z.ai specimen test in apiErrorParser.test.ts.
  ApiErrorCategory.PROVIDER_CONTENT_REFUSED,
]);

/**
 * lastError-PRECEDENCE set for the retry ladder (withRetry's
 * `preferTerminalError`): a later attempt's failure only overwrites the
 * preserved terminal error when it's in this set, so a CAUSE (429 during a
 * rate-limit storm) survives a later SYMPTOM (the per-attempt abort's
 * TIMEOUT). This must stay NARROW even though the retargetable set above is
 * now wide: withRetry keeps the LAST preferred error, so admitting the
 * availability/symptom categories here would let a trailing TIMEOUT overwrite
 * the 429 that should drive the retarget's category. MODEL_NOT_FOUND is
 * included for completeness (it's PERMANENT → fail-fast, so it's always the
 * last error anyway).
 */
const CAUSE_PRECEDENCE_CATEGORIES: ReadonlySet<ApiErrorCategory> = new Set([
  ApiErrorCategory.QUOTA_EXCEEDED,
  ApiErrorCategory.CREDIT_EXHAUSTION,
  ApiErrorCategory.RATE_LIMIT,
  ApiErrorCategory.MODEL_NOT_FOUND,
]);

function isQuotaFallbackCategory(category: ApiErrorCategory): category is QuotaFallbackCategory {
  return RETARGETABLE_CATEGORIES.has(category);
}

/**
 * The original billing-class subset (quota/credit/rate-limit). The
 * auto-promotion wrapper's announce policy keys off THIS, not the wide
 * retargetable set: its swap is a same-model provider-route recovery, and a
 * routing hiccup (catalog-drift 404, flaky 5xx) deliberately stays
 * unannotated — only billing-relevant reasons earn a footer breadcrumb.
 */
export type BillingQuotaCategory =
  | ApiErrorCategory.QUOTA_EXCEEDED
  | ApiErrorCategory.CREDIT_EXHAUSTION
  | ApiErrorCategory.RATE_LIMIT;

const BILLING_CLASS_CATEGORIES: ReadonlySet<ApiErrorCategory> = new Set([
  ApiErrorCategory.QUOTA_EXCEEDED,
  ApiErrorCategory.CREDIT_EXHAUSTION,
  ApiErrorCategory.RATE_LIMIT,
]);

/** Narrow classifier for billing-class failures (see BillingQuotaCategory). */
export function classifyBillingQuotaFailure(error: unknown): BillingQuotaCategory | null {
  const unwrapped = error instanceof RetryError ? error.lastError : error;
  const category = resolveApiErrorInfo(unwrapped).category;
  return BILLING_CLASS_CATEGORIES.has(category) ? (category as BillingQuotaCategory) : null;
}

/**
 * Precedence predicate for LLMInvoker's retry ladder. Deliberately distinct
 * from `classifyQuotaFailure`: the runner's retargetable set is wide (any of
 * those categories entering the runner may retarget), but only cause-class
 * failures may DISPLACE an earlier preserved error as the ladder's terminal
 * one (see CAUSE_PRECEDENCE_CATEGORIES).
 */
export function isCausePrecedenceFailure(error: unknown): boolean {
  const unwrapped = error instanceof RetryError ? error.lastError : error;
  const category = resolveApiErrorInfo(unwrapped).category;
  return CAUSE_PRECEDENCE_CATEGORIES.has(category);
}

/**
 * The `isViable` seam (design D2): is `model` currently attemptable for this
 * account scope? Consults the same doom-caches the failure path writes.
 * Returns the blocking category on a non-viable model so proactive callers
 * can label the retarget correctly. Error semantics: the fail-open lives
 * INSIDE `RateLimitCache.isRateLimited` / `CreditExhaustionCache.
 * isCreditExhausted` — each catches its own Redis failure and degrades to
 * not-blocked — so in practice this function does not throw. The caller-side
 * degrade layers are defense-in-depth only: the proactive/hop-1 paths degrade
 * a hypothetical throw to viable, while the floor hop (`attemptFloorHop`)
 * degrades to NOT-attempted (fail-closed suits a last-resort hop whose skip
 * just propagates the original). The runner's unwrapped `await
 * selectQuotaFallbackTarget` would propagate such a throw — acceptable only
 * because the caches fail open internally.
 */
export async function checkModelViability(options: {
  model: string;
  cacheKeyId: string;
  caches: QuotaFallbackCaches;
}): Promise<{ viable: true } | { viable: false; category: QuotaFallbackCategory }> {
  const { model, cacheKeyId, caches } = options;
  const exhausted = await caches.creditExhaustion.isCreditExhausted({ cacheKeyId });
  if (exhausted.exhausted) {
    return { viable: false, category: ApiErrorCategory.CREDIT_EXHAUSTION };
  }
  const rateLimited = await caches.rateLimit.isRateLimited({ cacheKeyId, model });
  if (rateLimited.rateLimited) {
    return { viable: false, category: ApiErrorCategory.QUOTA_EXCEEDED };
  }
  return { viable: true };
}

/**
 * Veto an OpenRouter-bound retarget target that the catalog does not list.
 * Retargeting to an unpublished model id is a guaranteed 400, so the candidate
 * is treated as unavailable and the caller falls through the existing cascade.
 *
 * Fail-open on every uncertain path — an unwired probe, an unknown
 * (`null`) catalog, or a throwing probe all return `false` (no veto), because
 * a catalog outage must never convert a rescuable turn into a dead end.
 *
 * Accepted tradeoff: a model published between catalog refreshes reads as
 * genuinely absent and gets vetoed until the next refresh plus up to the
 * presence-memo TTL (`MODEL_CAPABILITY_CACHE_TTL_MS`, memoized in
 * `isModelListed`). The candidates judged here are admin-configured fallback
 * targets — stable models, not just-published ones — and a wrong veto degrades
 * to the next cascade tier, not a dead end.
 */
async function isVetoedAsUnlistedTarget(options: {
  model: string;
  caches: QuotaFallbackCaches;
}): Promise<boolean> {
  const { model, caches } = options;
  const probe = caches.catalogPresence;
  if (probe === undefined) {
    return false;
  }
  // try/catch rather than .catch(): a synchronously-throwing probe would
  // escape before a .catch() handler ever attaches, breaking the fail-open
  // guarantee for a non-async bag member.
  let listed: boolean | null;
  try {
    listed = await probe(model);
  } catch (err: unknown) {
    logger.warn({ err, model }, 'Catalog presence probe threw — not vetoing the target');
    listed = null;
  }
  if (listed !== false) {
    return false;
  }
  logger.info({ model }, 'Retarget target vetoed: not listed in the OpenRouter catalog');
  return true;
}

/**
 * The floor beneath the tier-aware default. Two call sites share it: the
 * SECOND descent hop (D12) after a failed hop-1 retarget, and the hop-1
 * PROMOTION in quotaFallbackRunner when no tiered retarget exists at all
 * (the failing model IS the tier's own default).
 * `tier === 'free'` lands on `fallbackTextModelFree` (isFreeModel-guarded so
 * an out-of-band bag edit can never bill the owner — same firewall as the
 * guest-safe default below); `tier === 'paid'` (established once at the
 * effectiveTier seam: `keyProvenance === 'user'` with `keyState === 'ok'`)
 * lands on `fallbackTextModel` (the user's own key; seeded `openrouter/auto`
 * — the floor's job is to always answer).
 * Null when the floor is already among the models that failed this turn
 * (nothing new to try), the doom caches veto it, or the catalog confirms it
 * is not a listed OpenRouter model id, or the floor's (OpenRouter) route is one
 * this job already attempted.
 */
export async function selectFloorTarget(options: {
  tier: EffectiveTier;
  /** Models already attempted this turn (original + hop-1 target). */
  excludeModels: readonly string[];
  /** Routes this job already attempted; a floor on one of them is never selected. */
  excludeRoutes?: readonly AttemptedRoute[];
  cacheKeyId: string;
  caches: QuotaFallbackCaches;
}): Promise<QuotaFallbackTarget | null> {
  const { tier, excludeModels, excludeRoutes, cacheKeyId, caches } = options;
  const floor = tier === 'free' ? getFreeTextFloor() : getSystemSetting('fallbackTextModel');
  if (floor.length === 0 || excludeModels.includes(floor)) {
    return null;
  }
  if (isRouteAttempted({ provider: AIProvider.OpenRouter, model: floor }, excludeRoutes)) {
    return null;
  }
  const viability = await checkModelViability({ model: floor, cacheKeyId, caches });
  if (!viability.viable) {
    return null;
  }
  // The floor is OpenRouter-bound by construction (see the returned config).
  if (await isVetoedAsUnlistedTarget({ model: floor, caches })) {
    return null;
  }
  return {
    config: { model: floor, provider: AIProvider.OpenRouter },
    // Interface-shape compatibility only — hop-2 reuses hop-1's already-
    // resolved credentials, so this is never a decision point (entity swaps
    // stay CREDIT_EXHAUSTION-only, decided at hop-1 selection).
    forceSystemKey: false,
  };
}

/**
 * The GUEST-safe free default. The admin free-default config may point at the
 * z.ai piggyback preset (`z-ai/glm-5.3-flash`) — a model that is NOT free on
 * OpenRouter. A guest retarget that ran it on the system OpenRouter key would
 * bill a paid model to the owner, so any non-actually-free config degrades to
 * the runtime free floor (`fallbackTextModelFree`) here — itself guarded by
 * isFreeModel with the static router as the last resort, since the floor
 * setting's write validator enforces free-route-only but an out-of-band bag
 * edit must still not bill the owner. (The z.ai upgrade happens only at
 * AuthStep admission, never on the retarget path.)
 */
async function resolveGuestSafeFreeDefault(
  configResolver: LlmConfigResolver
): Promise<ResolvedLlmConfig | null> {
  const config = await configResolver.getFreeDefaultConfig();
  if (config === null || isFreeModel(config.model)) {
    return config;
  }
  logger.debug(
    { configuredModel: config.model },
    'Guest retarget: free-default model is not OpenRouter-free — using the free router'
  );
  return { model: getFreeTextFloor(), provider: AIProvider.OpenRouter };
}

/**
 * Pick the tier-aware retarget for a quota-class failure, or null when the
 * turn should fail exactly as it does today (no target, same model, target
 * also doomed, no different billing entity exists, the target is a route this
 * job already attempted, or — for an OpenRouter-bound target — the catalog
 * confirms the model id isn't listed).
 */
export async function selectQuotaFallbackTarget(options: {
  category: QuotaFallbackCategory;
  tier: EffectiveTier;
  keyProvenance: KeyProvenance;
  failingModel: string;
  /**
   * The CALLER's cache identity (the failing route's account scope). Used for
   * the target viability check only when the target stays on the caller's own
   * user billing entity (`keyProvenance === 'user'` without a forced system-key
   * swap); non-user provenance and forced system-key targets are checked under
   * the system bucket regardless (derived internally — callers can't get it
   * wrong).
   */
  cacheKeyId: string;
  configResolver: LlmConfigResolver;
  caches: QuotaFallbackCaches;
  /** Routes this job already attempted; a target on one of them is never selected. */
  excludeRoutes?: readonly AttemptedRoute[];
}): Promise<QuotaFallbackTarget | null> {
  const {
    category,
    tier,
    keyProvenance,
    failingModel,
    cacheKeyId,
    configResolver,
    caches,
    excludeRoutes,
  } = options;

  let config: ResolvedLlmConfig | null;
  let forceSystemKey = false;

  if (category === ApiErrorCategory.CREDIT_EXHAUSTION) {
    if (keyProvenance !== 'user') {
      // The system key itself is broke — no different billing entity exists.
      return null;
    }
    config = await resolveGuestSafeFreeDefault(configResolver);
    forceSystemKey = true;
  } else {
    config =
      tier === 'free'
        ? await resolveGuestSafeFreeDefault(configResolver)
        : await configResolver.getGlobalDefaultConfig();
  }

  // A non-forced same-model retarget changes nothing (same pool), so it is
  // vetoed. A forced swap changes the billing identity (own key → system key),
  // so same-model is allowed; the reactive runner cannot loop on it because
  // `excludeRoutes` blocks the same (provider, model) once attempted, so the
  // veto no longer guards that case. The flip side: `attemptedRoutes` is keyed
  // by (provider, model), not billing identity, so the reactive runner can
  // never perform a same-model system-key swap even when forced — only the
  // proactive AuthStep caller (which passes no `excludeRoutes`) benefits from
  // the `!forceSystemKey` escape.
  if (config === null || (!forceSystemKey && config.model === failingModel)) {
    return null;
  }
  const candidateProvider: string = config.provider ?? AIProvider.OpenRouter;
  if (isRouteAttempted({ provider: candidateProvider, model: config.model }, excludeRoutes)) {
    logger.debug(
      { targetModel: config.model, targetProvider: candidateProvider },
      'Retarget skipped: the target route was already attempted this job'
    );
    return null;
  }

  // Target viability runs under the TARGET's billing identity, never the
  // caller's capability tier. Non-user provenance (`keyProvenance !== 'user'`,
  // or the forced entity swap) executes on the system key, whose doom marks are
  // written under `system` — reading the caller's `user:<id>` bucket on a
  // forced swap would both miss the target's own marks (a forced retry's 429
  // lands under `system`) and re-attach the caller's (the exhaustion mark that
  // triggered the swap would always veto it), while a demoted BYOK user
  // (`keyProvenance === 'user'`, `tier === 'free'`) staying on their own key
  // checks their own `user:<id>` bucket. With billing identity right, the full
  // viability check is coherent on every path: a `system` exhaustion mark
  // genuinely describes the account the system-key retarget would bill.
  const targetCacheKeyId =
    forceSystemKey || keyProvenance !== 'user' ? SYSTEM_CACHE_KEY_ID : cacheKeyId;
  const viability = await checkModelViability({
    model: config.model,
    cacheKeyId: targetCacheKeyId,
    caches,
  });
  if (!viability.viable) {
    return null;
  }

  // Gate to OpenRouter-bound targets: the catalog only describes OpenRouter,
  // so a z.ai-direct (or other provider) target's absence from it is
  // meaningless. Mirrors the provider defaulting in `applyConfigToPersonality`
  // — a config predating the provider field is OpenRouter-routed.
  // `ResolvedLlmConfig.provider` is a plain string, so the enum side is widened
  // for the comparison — the same shape `resolveRetryCredentials` uses.
  const targetProvider: string = config.provider ?? AIProvider.OpenRouter;
  if (
    targetProvider === (AIProvider.OpenRouter as string) &&
    (await isVetoedAsUnlistedTarget({ model: config.model, caches }))
  ) {
    return null;
  }

  return { config, forceSystemKey };
}

/**
 * Rewrite a personality to run the target config COHERENTLY: the target's
 * model, its provider, and its FULL parameter set. A key the target config
 * leaves unset is explicitly cleared (provider-default semantics for the new
 * model), never inherited from the primary preset — those params were tuned
 * for a different model. The one exception is `contextWindowTokens`: it is the
 * input-token budget, not a sampling knob, and the floor/retarget configs are
 * synthesized with only {model, provider}. Clearing it would leave the window
 * undefined, so the target config's window wins when it is a finite number > 0;
 * otherwise the preset's window is kept (capped at
 * AI_DEFAULTS.CONTEXT_WINDOW_TOKENS), or the default when the preset has no
 * usable window. The resolver then clamps it to the new model.
 *
 * The provider rewrite is load-bearing: a personality auto-promoted to
 * z.ai-direct carries provider='zai-coding', and a model string is only
 * meaningful relative to its provider's catalog — leaving the stale provider
 * would send the admin default's OpenRouter model to z.ai's endpoint. Admin
 * default configs are OpenRouter-routed, so OpenRouter is the safe fallback
 * when the config predates the provider field.
 */
export function applyConfigToPersonality(
  personality: LoadedPersonality,
  config: ResolvedLlmConfig
): LoadedPersonality {
  // clearAbsent: the fallback config REPLACES the preset wholesale — a key it
  // doesn't set must clear the personality's value, not inherit it (the
  // preset's sampling params must not survive onto the fallback model).
  const retargeted = applyLlmOverrideParams(
    {
      ...personality,
      model: config.model,
      provider: config.provider ?? AIProvider.OpenRouter,
    },
    config,
    { clearAbsent: true }
  );
  // contextWindowTokens is the input budget, not a sampling param, so
  // clearAbsent keeps the preset's window whenever the target has no usable one
  // (see applyLlmOverrideParams). The preset's window was tuned for the primary
  // model, so a retarget with no window of its own is capped at the schema
  // default rather than carried over unclamped; a target window is used as-is.
  if (!isUsableContextWindow(config.contextWindowTokens)) {
    retargeted.contextWindowTokens = isUsableContextWindow(personality.contextWindowTokens)
      ? Math.min(personality.contextWindowTokens, AI_DEFAULTS.CONTEXT_WINDOW_TOKENS)
      : AI_DEFAULTS.CONTEXT_WINDOW_TOKENS;
  }
  return retargeted;
}

/** One structured audit line per fire — "why did I get this model" answerable from logs. */
export function logQuotaFallbackAudit(
  info: QuotaFallbackInfo,
  context: { jobId: string | undefined; requestId?: string; cacheKeyId: string }
): void {
  logger.info(
    {
      jobId: context.jobId,
      requestId: context.requestId,
      fromModel: info.fromModel,
      toModel: info.toModel,
      category: info.category,
      mode: info.mode,
      cacheKeyId: context.cacheKeyId,
    },
    // Two event classes share this carrier; "retarget fired" would misname the
    // non-failure guest substitution in log greps.
    info.category === GUEST_MODE_CATEGORY
      ? 'Guest-mode substitution applied'
      : 'Quota fallback retarget fired'
  );
}

/**
 * Extract the quota-class category from a caught generation error, unwrapping
 * the retry machinery's wrapper first (classification must run on the
 * provider's actual error, not the generic RetryError message). An `ApiError`
 * instance's own `.info.category` is authoritative — the constructor encoded
 * a deliberate classification (e.g. the cache short-circuits' synthetic
 * errors), and re-parsing its message could flip it.
 */
export function classifyQuotaFailure(error: unknown): QuotaFallbackCategory | null {
  const unwrapped = error instanceof RetryError ? error.lastError : error;
  const category = resolveApiErrorInfo(unwrapped).category;
  return isQuotaFallbackCategory(category) ? category : null;
}

/**
 * Warn once per failed invocation that OpenRouter's provider routing found no
 * eligible host for `model` (a no-op for every other category). Usually a
 * transient host outage (see ApiErrorCategory.ROUTING_EXHAUSTED for when it is
 * not); the warn makes a misconfigured pin/deny visible in the logs (category
 * + model only; never message content or body).
 */
export function warnRoutingExhaustedIfNeeded(category: ApiErrorCategory, modelName: string): void {
  if (category !== ApiErrorCategory.ROUTING_EXHAUSTED) {
    return;
  }
  logger.warn(
    { category, model: modelName },
    'OpenRouter routing exhausted: no eligible host for model'
  );
}

/**
 * `warnRoutingExhaustedIfNeeded` for a caught invocation error: unwraps the
 * retry wrapper first so the category comes from the provider's actual error.
 */
export function warnRoutingExhaustedForError(error: unknown, modelName: string): void {
  const unwrapped = error instanceof RetryError ? error.lastError : error;
  warnRoutingExhaustedIfNeeded(resolveApiErrorInfo(unwrapped).category, modelName);
}
