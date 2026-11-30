/**
 * Provider Router
 *
 * Resolves the effective routing decision for an LLM generation request based
 * on the configured provider in `LlmConfig.provider`, the model name, and the
 * API keys the user has stored.
 *
 * Routing rules (evaluated in order):
 *
 * - **Auto-promotion** (`provider === 'openrouter'` + model is `z-ai/<model>`
 *   in z.ai's coding-plan catalog + user has zai-coding key):
 *   Promote the OpenRouter request to z.ai-direct. Strips the `z-ai/` prefix
 *   so z.ai's API receives the bare model name (`z-ai/glm-5.1` → `glm-5.1`).
 *   Lets a single preset (configured for OpenRouter, the broadly-compatible
 *   default) automatically use the user's z.ai-coding subscription quota when
 *   they have one.
 *
 * - **Passthrough** (any other `provider !== 'zai-coding'`):
 *   Pass through to `ApiKeyResolver.resolveApiKey(provider)` — same behavior
 *   as before this layer existed.
 *
 * - **Direct z.ai** (`provider === 'zai-coding'` AND user has zai-coding key):
 *   Route directly to z.ai's coding endpoint with the configured model name.
 *
 * - **Auto-fallthrough** (`provider === 'zai-coding'` AND user has NO key):
 *   Rewrite the model name to OpenRouter's namespaced form (`glm-4.7` →
 *   `z-ai/glm-4.7`) and resolve via OpenRouter (user key OR system fallback).
 *   The inverse symmetric of auto-promotion — keeps the single-preset UX
 *   working when the preset is configured `provider: 'zai-coding'` instead.
 *
 * The router is the single seam where this decision lives — `AuthStep` calls
 * it for the LLM provider; downstream code (ModelFactory) receives the
 * `effectiveProvider`/`effectiveModel`/`apiKey` triple and routes
 * deterministically without needing to know about the routing logic.
 */

import {
  AIProvider,
  isFreeModel,
  isZaiCodingPlanModel,
  toZaiOpenRouterFallthroughId,
  ZAI_MODEL_PREFIX,
} from '@tzurot/common-types/constants/ai';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  ApiKeyLookupError,
  UndecryptableApiKeyError,
  type ApiKeyResolutionResult,
  type ApiKeyResolver,
  type ApiKeySource,
} from './ApiKeyResolver.js';
import type { QuotaFallbackCaches } from './quotaFallback.js';

const logger = createLogger('ProviderRouter');

/**
 * Pre-computed fallback route attached to `ResolvedRoute.fallback` (and
 * propagated as `ResolvedAuth.fallback`) when ProviderRouter auto-promotes a
 * request to z.ai-direct. If the promoted request fails, GenerationStep swaps
 * to this route and retries via OpenRouter.
 *
 * `provider` is typed as `string` rather than `AIProvider` to match the
 * downstream `ResolvedAuth.fallback.provider` shape — the value is always
 * `AIProvider.OpenRouter` at the producer site, but consumers receive it as
 * a free-form string after passing through GenerationContext.
 */
export interface FallbackRoute {
  apiKey: string;
  source: ApiKeySource;
  provider: string;
  model: string;
  isGuestMode: boolean;
}

/**
 * Resolved routing decision for a single LLM generation request.
 */
export interface ResolvedRoute {
  /**
   * The provider whose endpoint will actually receive the request after any
   * fallthrough has been applied. May differ from the configured provider
   * when fallthrough fires (e.g., configured `zai-coding` → effective
   * `openrouter` for users without a z.ai key).
   */
  effectiveProvider: AIProvider;

  /**
   * The model name as it should appear in the API request body. May differ
   * from the configured model when fallthrough fires (e.g., configured
   * `glm-4.7` → effective `z-ai/glm-4.7` when routing to OpenRouter).
   */
  effectiveModel: string;

  /** API key to use for the resolved endpoint. */
  apiKey: string;

  /** Origin of `apiKey` from `ApiKeyResolver` ('user' BYOK wallet vs 'system' operator key). */
  source: ApiKeySource;

  /**
   * Whether the resolution landed on a system fallback key (restricting the
   * request to free models). Always `false` for the z.ai-direct path since
   * z.ai has no system fallback.
   */
  isGuestMode: boolean;

  /**
   * `true` when the configured `zai-coding` provider was redirected to
   * OpenRouter because the user has no z.ai-coding key. Used by callers
   * (telemetry, log fields) to surface the fallthrough rate.
   *
   * Mutually exclusive with `wasAutoPromoted` — exactly one of these may be
   * true for a given route, never both.
   */
  fallthroughTriggered: boolean;

  /**
   * `true` when an OpenRouter `z-ai/<model>` request was auto-promoted to
   * z.ai-direct because the user has a zai-coding key. Used by callers to
   * decide whether to retry-with-fallback on a 404 from z.ai (catalog drift
   * defense in depth) and for telemetry on the auto-promotion rate.
   *
   * Mutually exclusive with `fallthroughTriggered` — exactly one of these
   * may be true for a given route, never both.
   */
  wasAutoPromoted: boolean;

  /**
   * Pre-computed OpenRouter passthrough route, populated when
   * `wasAutoPromoted` is true unless the OpenRouter catalog confirms the
   * model is absent (or OpenRouter key resolution fails). Contains the
   * apiKey/provider/model triple that GenerationStep should swap to if the
   * promoted z.ai request fails — defense in depth against catalog drift
   * (the whitelist may go stale if z.ai deprecates a model without us
   * noticing).
   *
   * Pre-computing here rather than re-resolving on retry keeps the retry
   * path synchronous + decoupled from ProviderRouter; the cost is one
   * extra `apiKeyResolver.resolveApiKey('openrouter')` call per promoted
   * request, which is cheap (cached after first hit per user).
   */
  fallback?: FallbackRoute;

  /**
   * The user's provider-routing opt-out for their own OpenRouter key: a
   * user-level fact, resolved once per route and independent of which key this
   * route landed on (a z.ai-promoted primary can later hop onto the user's
   * OpenRouter key). Consumers must gate on the per-attempt key provenance
   * rather than reading this alone. `false` when `userId` is unknown.
   */
  providerRoutingOptOut: boolean;
}

/** A routing decision before the user-level opt-out is attached by `resolveRoute`. */
type RouteDecision = Omit<ResolvedRoute, 'providerRoutingOptOut'>;

export class ProviderRouter {
  constructor(
    private readonly apiKeyResolver: ApiKeyResolver,
    private readonly catalogPresence?: QuotaFallbackCaches['catalogPresence']
  ) {}

  /**
   * Resolve the effective routing decision for a request.
   *
   * @param configuredProvider - String value from `LlmConfig.provider` (typed
   *   as string because the DB column is permissive; routing only branches on
   *   the known `'zai-coding'` value).
   * @param configuredModel - Model name from `LlmConfig.model` (e.g., `glm-4.7`,
   *   `anthropic/claude-sonnet-4.5`).
   * @param userId - Discord user ID, if known.
   */
  async resolveRoute(
    configuredProvider: string,
    configuredModel: string,
    userId: string | undefined
  ): Promise<ResolvedRoute> {
    const decision = await this.resolveRouteDecision(configuredProvider, configuredModel, userId);
    return {
      ...decision,
      providerRoutingOptOut:
        userId === undefined
          ? false
          : await this.apiKeyResolver.resolveProviderRoutingOptOut(userId),
    };
  }

  private async resolveRouteDecision(
    configuredProvider: string,
    configuredModel: string,
    userId: string | undefined
  ): Promise<RouteDecision> {
    // The `as string` cast on enum compares is required by
    // @typescript-eslint/no-unsafe-enum-comparison: configuredProvider is
    // typed as string (DB column carries free-form values that may exceed the
    // AIProvider enum), so a direct enum compare would lint-error.

    // Auto-promotion: an OpenRouter `z-ai/<model>` request, if the user has a
    // zai-coding key AND the bare model is on z.ai's coding-plan catalog,
    // promotes to z.ai-direct (strip the `z-ai/` prefix). The whitelist guards
    // against catalog drift — if z.ai ships a `z-ai/foo` to OpenRouter that
    // isn't on the coding plan, promoting would 404 silently, so we skip it.
    if (configuredProvider === (AIProvider.OpenRouter as string)) {
      const promoted = await this.tryAutoPromoteToZai(configuredModel, userId);
      if (promoted !== null) {
        return promoted;
      }
      // Whitelist miss or no key → fall through to OpenRouter passthrough below.
    }

    // Default path — pass through for any provider that doesn't have a
    // routing rule defined here. Preserves existing behavior for OpenRouter
    // and any future providers that don't need fallthrough.
    if (configuredProvider !== (AIProvider.ZaiCoding as string)) {
      const result = await this.apiKeyResolver.resolveApiKey(
        userId,
        configuredProvider as AIProvider
      );
      return this.assertResolvedRouteInvariant({
        effectiveProvider: configuredProvider as AIProvider,
        effectiveModel: configuredModel,
        apiKey: result.apiKey,
        source: result.source,
        isGuestMode: result.isGuestMode,
        fallthroughTriggered: false,
        wasAutoPromoted: false,
      });
    }

    // z.ai-coding path: prefer user's key, fall back to OpenRouter on absence.
    const userZaiKey = await this.apiKeyResolver.tryResolveUserKey(userId, AIProvider.ZaiCoding);
    if (userZaiKey !== null) {
      logger.debug(
        { userId, model: configuredModel },
        'Routing direct to z.ai coding plan with user key'
      );
      return this.assertResolvedRouteInvariant({
        effectiveProvider: AIProvider.ZaiCoding,
        effectiveModel: configuredModel,
        apiKey: userZaiKey,
        source: 'user',
        isGuestMode: false,
        fallthroughTriggered: false,
        wasAutoPromoted: false,
      });
    }

    // Auto-fallthrough: rewrite model name and resolve via OpenRouter
    // (toZaiOpenRouterFallthroughId guards against double-prefixing).
    const fallthroughModel = toZaiOpenRouterFallthroughId(configuredModel);
    const fallthroughResult = await this.apiKeyResolver.resolveApiKey(
      userId,
      AIProvider.OpenRouter
    );
    logger.info(
      {
        userId,
        configuredModel,
        fallthroughModel,
        source: fallthroughResult.source,
        isGuestMode: fallthroughResult.isGuestMode,
      },
      'z.ai-coding fallthrough → OpenRouter (no user z.ai key)'
    );
    return this.assertResolvedRouteInvariant({
      effectiveProvider: AIProvider.OpenRouter,
      effectiveModel: fallthroughModel,
      apiKey: fallthroughResult.apiKey,
      source: fallthroughResult.source,
      isGuestMode: fallthroughResult.isGuestMode,
      fallthroughTriggered: true,
      wasAutoPromoted: false,
    });
  }

  /**
   * Inspect an OpenRouter request and, if it's a `z-ai/<model>` in z.ai's
   * coding-plan catalog AND the user has a zai-coding key, return a promoted
   * route (z.ai-direct, bare model name). Returns `null` when promotion isn't
   * applicable — caller falls back to the OpenRouter passthrough path.
   *
   * Attaches a pre-computed OpenRouter fallback route unless the OpenRouter
   * catalog probe confirms the model is absent (`false`). A fallback forces a
   * single primary attempt on z.ai before hopping to OpenRouter, so attaching
   * an unservable fallback turns a transient z.ai overload into a hard failure;
   * omitting it keeps the normal retry budget on z.ai.
   *
   * Case-normalizes the bare model to lowercase before the whitelist lookup,
   * so user-typed variations (`z-ai/GLM-5.1` vs `z-ai/glm-5.1`) both promote
   * correctly. The promoted `effectiveModel` uses the lowercased form because
   * z.ai's documented model names are lowercase.
   */
  private async tryAutoPromoteToZai(
    configuredModel: string,
    userId: string | undefined
  ): Promise<RouteDecision | null> {
    if (!configuredModel.startsWith(ZAI_MODEL_PREFIX)) {
      return null;
    }
    const bareModel = configuredModel.slice(ZAI_MODEL_PREFIX.length).toLowerCase();
    if (!isZaiCodingPlanModel(bareModel)) {
      logger.debug(
        { userId, configuredModel, reason: 'whitelist-miss' },
        'Auto-promotion skipped — model not in z.ai coding-plan catalog'
      );
      return null;
    }
    // A probe, not the routed key: an undecryptable z.ai row, or a failed z.ai key
    // read, reads as absent ONLY when the user's own OpenRouter key will serve the
    // reply. With no OpenRouter key of their own (guest mode), the z.ai key was
    // their route, so the error propagates rather than silently demoting them to
    // free models. EncryptionMisconfiguredError (and anything else) always propagates.
    let userZaiKey: string | null;
    try {
      userZaiKey = await this.apiKeyResolver.tryResolveUserKey(userId, AIProvider.ZaiCoding);
    } catch (err) {
      if (!(err instanceof UndecryptableApiKeyError || err instanceof ApiKeyLookupError)) {
        throw err;
      }
      // The guest check is a probe too: if it throws (no system key, a failed
      // OpenRouter key read, or the user's own OpenRouter row will not decrypt),
      // the z.ai error is the one that matters. When both rows are bad, the user
      // sees the z.ai error first and the OpenRouter one on their next message.
      let orResult: ApiKeyResolutionResult;
      try {
        orResult = await this.apiKeyResolver.resolveApiKey(userId, AIProvider.OpenRouter);
      } catch {
        throw err;
      }
      if (orResult.isGuestMode) {
        throw err;
      }
      const lookupFailed = err instanceof ApiKeyLookupError;
      logger.warn(
        {
          userId,
          configuredModel,
          reason: lookupFailed ? 'key-read-failed' : 'undecryptable-key',
          err,
        },
        lookupFailed
          ? 'Auto-promotion skipped: z.ai-coding key read failed'
          : 'Auto-promotion skipped: stored z.ai-coding key will not decrypt'
      );
      return null;
    }
    if (userZaiKey === null) {
      logger.debug(
        { userId, configuredModel, reason: 'no-key' },
        'Auto-promotion skipped — user has no z.ai-coding key'
      );
      return null;
    }
    // Pre-compute the OpenRouter fallback route alongside the promotion
    // unless the OpenRouter catalog confirms the model is absent.
    // GenerationStep uses this to retry-with-fallback if the z.ai request
    // fails (catalog drift defense). A fallback forces a single primary
    // attempt on z.ai before hopping to OpenRouter, so an unservable
    // fallback turns a transient z.ai overload into a hard failure; omitting
    // it when confirmed absent preserves the full z.ai retry budget.
    //
    // Failure of the fallback resolution must NOT kill the promotion: the
    // z.ai route is independently viable (we already have userZaiKey), so
    // we proceed with promotion sans-fallback rather than throwing.
    const promotedRoute: RouteDecision = {
      effectiveProvider: AIProvider.ZaiCoding,
      effectiveModel: bareModel,
      apiKey: userZaiKey,
      source: 'user',
      isGuestMode: false,
      fallthroughTriggered: false,
      wasAutoPromoted: true,
    };
    await this.attachPromotedFallback(promotedRoute, configuredModel, userId);
    logger.info(
      {
        userId,
        configuredModel,
        promotedModel: bareModel,
        fallbackAvailable: promotedRoute.fallback !== undefined,
      },
      'Auto-promoting OpenRouter z-ai/ model to z.ai-direct (user has zai-coding key)'
    );
    return this.assertResolvedRouteInvariant(promotedRoute);
  }

  /**
   * Pre-compute and attach the OpenRouter fallback route to `promotedRoute`.
   *
   * Skips the OpenRouter fallback only when the catalog probe returns exactly
   * `false`, and fails open otherwise (pinned by the `catalogPresence` cases in
   * `ProviderRouter.test.ts`). The decision follows the catalog's refresh lag
   * plus the presence memo TTL: a model OpenRouter starts listing keeps running
   * without a fallback (the safe direction: full z.ai retry budget), and a model
   * OpenRouter delists keeps a fallback that will 400 until the refresh lands
   * (today's behaviour before this probe existed).
   */
  private async attachPromotedFallback(
    promotedRoute: RouteDecision,
    configuredModel: string,
    userId: string | undefined
  ): Promise<void> {
    // Case folding happens inside the catalog probe (isModelListed).
    if (await this.isConfirmedUnlistedOnOpenRouter(configuredModel)) {
      logger.debug(
        { userId, configuredModel },
        'Skipping OpenRouter fallback for z.ai promotion: model not listed in the OpenRouter catalog'
      );
      return;
    }
    try {
      const orFallback = await this.apiKeyResolver.resolveApiKey(userId, AIProvider.OpenRouter);
      // The fallback sends the lowercased id — the casing the OpenRouter
      // catalog lists (every catalog id observed lowercase) — so a mixed-case
      // preset that the case-insensitive catalog check reads as listed is not
      // sent in a casing OpenRouter's chat endpoint was not verified to accept.
      promotedRoute.fallback = {
        apiKey: orFallback.apiKey,
        source: orFallback.source,
        provider: AIProvider.OpenRouter,
        model: configuredModel.toLowerCase(),
        isGuestMode: orFallback.isGuestMode,
      };
    } catch (err) {
      logger.warn(
        { userId, configuredModel, err },
        'Failed to pre-compute OpenRouter fallback during z.ai promotion — proceeding without retry-with-fallback safety net'
      );
    }
  }

  /**
   * Whether the OpenRouter catalog probe confirms `model` is absent (`false`).
   * Fail-open: returns `false` when the probe is unwired, returns `null`
   * (catalog unavailable), or throws.
   */
  private async isConfirmedUnlistedOnOpenRouter(model: string): Promise<boolean> {
    if (this.catalogPresence === undefined) {
      return false;
    }
    try {
      const listed = await this.catalogPresence(model);
      return listed === false;
    } catch (err: unknown) {
      logger.warn(
        { err, model },
        'Catalog presence probe threw — not skipping OpenRouter fallback'
      );
      return false;
    }
  }

  /**
   * Defensive runtime guard for the `fallthroughTriggered` / `wasAutoPromoted` mutual
   * exclusion documented on `ResolvedRoute`. The invariant is verified at the type
   * level only by tests for the four current routing paths; this catches future
   * regressions if a fifth routing path is added and the author forgets the
   * mutual-exclusion contract. Funneling all `resolveRoute` returns through this
   * helper means a violation throws immediately rather than producing a malformed
   * route that downstream consumers misinterpret.
   */
  private assertResolvedRouteInvariant(route: RouteDecision): RouteDecision {
    if (route.fallthroughTriggered && route.wasAutoPromoted) {
      throw new Error(
        'Invariant violation: ResolvedRoute cannot have both fallthroughTriggered and wasAutoPromoted set'
      );
    }
    return route;
  }
}

/**
 * Detect which provider a model name belongs to, based purely on its shape.
 *
 * Used by call sites that need to route a model to the correct provider
 * independently from the request's main-model provider — most notably vision
 * calls, where a personality may pair a z.ai-coding main model with an
 * OpenRouter vision model (or vice versa).
 *
 * Intentionally simpler than `ProviderRouter.resolveRoute` — no auto-promote,
 * no auto-fallthrough, no API key lookup. The personality has explicitly
 * chosen the model; we honor that choice.
 *
 * Detection rules (evaluated in order):
 * 1. `<model>:free` → OpenRouter (OpenRouter's free-variant suffix; a
 *    `z-ai/…:free` id names an OpenRouter-hosted model living in z.ai's
 *    namespace)
 * 2. `z-ai/<model>` → ZaiCoding (the auto-promote namespace)
 * 3. `glm-*` bare name → ZaiCoding (z.ai's direct format, e.g. `glm-5.1`, `glm-4.7`)
 * 4. Anything else → OpenRouter (the catch-all — `vendor/model` slash form,
 *    bare legacy names like `gpt-4-vision-preview`, future provider formats)
 *
 * The OpenRouter default reflects reality: OpenRouter is the broadest catalog,
 * routes most models, and is the safe fallthrough when a model name doesn't
 * match a known z.ai pattern. Adding a new provider requires inserting an
 * explicit case before the OpenRouter default.
 */
export function detectVisionProvider(modelName: string): AIProvider {
  // `:free` is OpenRouter's free-variant suffix and has no counterpart on
  // z.ai's own API, so a `z-ai/<model>:free` id names an OpenRouter-HOSTED
  // model that merely lives in z.ai's namespace. Checked before the prefix
  // rule because the prefix alone would send it to the coding-plan endpoint,
  // which has never heard of it. Reachable in guest mode: `selectVisionModel`
  // returns the main model when it has vision support, and a `:free` main
  // model skips the guest free-force because it already IS free.
  if (isFreeModel(modelName)) {
    return AIProvider.OpenRouter;
  }
  if (modelName.startsWith(ZAI_MODEL_PREFIX)) {
    return AIProvider.ZaiCoding;
  }
  // Bare GLM names (no slash). The `glm-` prefix is z.ai's direct API
  // namespace; anything else without a slash is more likely a legacy or
  // OpenRouter-shorthand name and routes via OpenRouter's catalog.
  if (!modelName.includes('/') && modelName.toLowerCase().startsWith('glm-')) {
    return AIProvider.ZaiCoding;
  }
  return AIProvider.OpenRouter;
}

/**
 * Resolve the effective vision model name for a personality.
 *
 * Mirrors the priority chain `selectVisionModel` uses for its first branch:
 * a non-empty `visionModel` override wins over `model`. Extracted so the
 * "use visionModel if set, else fall back to model" rule lives in one place
 * — the resolver and the upload-time job both need it before any I/O, and
 * inlining the expression in two locations risked one drifting from the
 * other (e.g., one accepting empty string as "set", the other rejecting it).
 *
 * The `visionModel` parameter is `string | null | undefined` deliberately:
 * the Zod schema for `LoadedPersonality` narrows it to `string | undefined`
 * but the upstream `LlmConfigResolver` shape is `string | null`, and tests
 * pass null directly to verify defensive behavior. The helper accepts all
 * three states and treats null/undefined/empty-string identically.
 *
 * Does NOT handle the `selectVisionModel` priority-2/3 branches (vision-support
 * detection via Redis, fallback model). Those involve I/O and live in
 * `selectVisionModel` itself; this helper is the cheap synchronous prefix.
 */
export function effectiveVisionModelName(personality: {
  model: string;
  visionModel?: string | null;
}): string {
  return personality.visionModel !== undefined &&
    personality.visionModel !== null &&
    personality.visionModel.length > 0
    ? personality.visionModel
    : personality.model;
}
