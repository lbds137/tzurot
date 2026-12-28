/**
 * Vision fallback loop.
 *
 * Wraps the single-model `describeImage` with a runtime retry-down-the-chain: when the
 * chosen vision model FAILS on a RETRYABLE category, try the next fallback tier (the
 * gateway-stamped `visionFallbackModels`, then the hardcoded floor) before surfacing a
 * terminal placeholder. Terminate immediately only when the ATTACHMENT itself can't be
 * fetched — no model on any tier could ever see it. A provider/model refusal (content
 * policy, censorship, a filter) is tier-specific, so those advance to the next tier
 * instead.
 *
 * All DB resolution stays gateway-side (the tiers are stamped on the personality); this
 * loop only picks the next model + resolves its per-tier auth via `resolveVisionAuth`.
 * It NEVER throws `VisionModelError` — the loop is the boundary that turns a failure into
 * the prompt-facing `[Image … couldn't be processed …]` placeholder.
 */

import {
  AIProvider,
  isFreeModel,
  isRouterAliasModel,
  isZaiFreeTierModel,
  MODEL_DEFAULTS,
  ZAI_FREE_TIER_MODEL,
} from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type AttachmentDescriptionAttribution } from '@tzurot/common-types/types/diagnostic';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { getFreeVisionFloor } from '../freeFloors.js';
import { EncryptionMisconfiguredError } from '../ApiKeyResolver.js';
import { zaiFreeTierFailureReactor } from '../../redis.js';
import { describeImage, selectVisionModel, type DescribeImageOptions } from './VisionProcessor.js';
import {
  buildFailureFallback,
  isTransientVisionFailure,
  VisionModelError,
  VISION_TERMINATE_CATEGORIES,
} from './visionDescribeGates.js';
import {
  resolveVisionAuth,
  visionAuthFailFastDescription,
  type ResolveVisionConfigOptions,
  type VisionConfig,
} from './visionAuthResolver.js';
import { type VisionQuotaTracker } from './visionQuotaTracker.js';
import {
  createWalkQuotaTracker,
  isOwnPlanFallbackTier,
  readCachedWalkResult,
} from './visionWalkPolicy.js';

const logger = createLogger('VisionFallbackLoop');

/**
 * Cap on the primary + stamped fallbacks per attachment — each tier is a ~1-3s + $ API
 * call. The paid/free floor is appended after this cap and never trimmed by it (see
 * `composeVisionTiers`). A non-guest composed chain is at most this cap + 2: the floor,
 * then the concrete terminal when the floor is a router alias (the default). The guest
 * hoist (below) can add a tier on top of that for guests. Not an absolute ceiling on the
 * walk: further cases can add a tier, with the loop's resolved-model dedup bounding the
 * actually-attempted calls either way.
 *
 * 1. The guest piggyback hoist (see `composeWalkTiers`).
 * 2. A non-guest chain whose tail is a router alias (`ROUTER_ALIAS_MODELS`:
 *    `openrouter/auto` or `openrouter/free`) gets the concrete
 *    `MODEL_DEFAULTS.VISION_FALLBACK` appended after it, so the chain never ends
 *    on a router (see `appendConcreteTerminal`).
 */
const MAX_VISION_FALLBACK_TIERS = 3;

/**
 * Outcome of a single resolved tier:
 * - `resolved` — return this string (a real description, OR a terminate-category placeholder
 *   for an attachment no tier could ever fetch).
 * - `advance` — this tier failed on a retryable category; try the next one.
 */
type TierOutcome =
  | { kind: 'resolved'; description: string }
  | { kind: 'advance'; category: ApiErrorCategory; routedModel?: string };

/**
 * Run one already-resolved tier: describe, or classify its failure into terminate-vs-advance.
 * `onTierFailure` is invoked with the underlying provider error before classification —
 * used only for the z.ai piggyback tier, whose account/window failures must arm the
 * free-tier kill switch (the text path arms it through `quotaFallbackRunner` instead).
 */
async function runVisionTier(
  config: VisionConfig,
  attachment: AttachmentMetadata,
  personality: LoadedPersonality,
  describeOptions: DescribeImageOptions,
  onTierFailure?: (error: unknown) => Promise<void>
): Promise<TierOutcome> {
  try {
    const description = await describeImage(
      attachment,
      personality,
      config.isGuestMode,
      config.apiKey,
      {
        ...describeOptions,
        model: config.model,
        provider: config.provider,
        // Per-tier key origin + opt-out: a fallback tier on the system key stays pinned.
        keyProvenance: config.source,
        providerRoutingOptOut: config.providerRoutingOptOut,
        // Retry-loop semantics: honor only ATTACHMENT-BOUND cached failures (a model
        // genuinely dead for this image); let transient cached failures re-attempt.
        skipNegativeCache: true,
        // The loop IS the boundary: make describeImage throw the typed error on BOTH a fresh
        // failure AND a negative-cache hit, so a cached placeholder isn't mistaken for success.
        throwOnFailure: true,
      }
    );
    return { kind: 'resolved', description };
  } catch (error) {
    if (onTierFailure !== undefined) {
      // `VisionModelError` wraps the provider error; the reactor classifies on the
      // provider's own business code, so hand it the cause when there is one.
      await onTierFailure(error instanceof VisionModelError ? (error.cause ?? error) : error);
    }
    if (!(error instanceof VisionModelError)) {
      // Non-vision throw raised OUTSIDE invokeVisionModel's try — e.g. createChatModel's
      // synchronous missing-key throw, or a malformed-URL TypeError. The loop is the
      // graceful-degradation boundary (callers rely on "never throws" for per-image
      // isolation), so advance to the next tier rather than propagate and fail the batch.
      logger.error(
        { err: error, model: config.model, attachmentId: attachment.id },
        'Vision tier threw a non-VisionModelError — advancing to the next fallback model'
      );
      return { kind: 'advance', category: ApiErrorCategory.UNKNOWN };
    }
    if (VISION_TERMINATE_CATEGORIES.has(error.category)) {
      logger.info(
        { attachmentId: attachment.id, model: config.model, category: error.category },
        'Vision terminate category — attachment unfetchable, not retrying other tiers'
      );
      return {
        kind: 'resolved',
        description: buildFailureFallback(error.category, config.source, attachment.name),
      };
    }
    logger.info(
      { attachmentId: attachment.id, model: config.model, category: error.category },
      'Vision tier failed on a retryable category — advancing to the next fallback model'
    );
    return { kind: 'advance', category: error.category, routedModel: error.routedModel };
  }
}

/**
 * Guarantee that a paid chain never ENDS on a router alias.
 *
 * A router alias (`ROUTER_ALIAS_MODELS`: `openrouter/auto` or `openrouter/free`)
 * resolves to some other model at call time, so when it is the last tier and it
 * fails there is nothing concrete left to try — the shape that exhausts a chain
 * with no description. Either alias can reach the tail on a non-guest chain: the
 * paid floor setting is schema-validated against `ROUTER_ALIAS_MODELS`, so an
 * operator may configure either one. The check runs on the final tail (after the floor
 * is appended), so it fires no matter which source put the alias there: the
 * system-setting floor, or a stamped `visionFallbackModels` entry left at the
 * capped tail when the floor is empty. The concrete
 * `MODEL_DEFAULTS.VISION_FALLBACK` is appended and is allowed to sit one tier
 * past the floor, which itself sits past `MAX_VISION_FALLBACK_TIERS`.
 *
 * An alias that is NOT the tail already has something concrete after it and
 * gets nothing. Guest chains get nothing either — the free floor is a billing
 * firewall (`freeFloors.ts`), and per-tier auth would force a paid successor
 * back to it anyway, adding a tier that always collapses. Pinned by the
 * `composeVisionTiers` router-alias tests.
 */
function appendConcreteTerminal(capped: string[], isGuestMode: boolean): string[] {
  if (isGuestMode || !isRouterAliasModel(capped[capped.length - 1])) {
    return capped;
  }
  if (capped.includes(MODEL_DEFAULTS.VISION_FALLBACK)) {
    return capped;
  }
  return [...capped, MODEL_DEFAULTS.VISION_FALLBACK];
}

/**
 * Compose the ordered, deduped tier list for one attachment: the resolved primary model
 * (the gateway-stamped `visionModel` or `selectVisionModel`, which already folds in the
 * native-main-model + hardcoded picks) → the stamped DB fallbacks (`visionFallbackModels`)
 * → the floor. The cap bounds the primary + stamped fallbacks to
 * `MAX_VISION_FALLBACK_TIERS`; the floor is appended after the cap, so the worst case for
 * a non-guest chain is cap + 2 (the capped tiers, the floor, then the concrete terminal,
 * below, when the floor is a router alias).
 *
 * INVARIANT: the floor is exempt from the tier cap. The cap never trims the floor. The
 * reason is the provider pool: on a z.ai capacity squeeze the primary and the stamped
 * fallbacks share one pool and can all rate-limit together, and for a user with an
 * OpenRouter key the floor is the only tier outside that pool. The free default alone does not survive a
 * burst, so a cap that dropped the floor would leave a squeezed chain with no tier to fall
 * back to. Pinned by the `composeVisionTiers` tests and the `visionFallbackChain` purpose
 * test.
 *
 * A ROUTER ALIAS must never be the last paid tier: when a router alias
 * (`ROUTER_ALIAS_MODELS`: `openrouter/auto` or `openrouter/free`) fails
 * there is nothing concrete left to try, which is how a two-tier chain exhausts
 * with no description. That rule is applied AFTER the cap, to whatever source
 * put the alias at the tail — the system-setting floor, or, when the floor is
 * empty, a stamped fallback at the capped tail. When the tail is the alias
 * on a non-guest walk, `MODEL_DEFAULTS.VISION_FALLBACK` is appended and the
 * chain is allowed to run one tier past the floor rather than lose its concrete
 * terminal. An alias mid-chain gets nothing (something concrete already follows
 * it), and guest composition is untouched — its free floor is a billing
 * firewall (`freeFloors.ts`). See {@link appendConcreteTerminal}; pinned by the
 * `composeVisionTiers` router-alias tests.
 *
 * That concrete default is a PAID model, but composition emits model NAMES
 * only: per-tier auth resolution is what keeps a guest or a keyless user off it
 * (`resolveVisionAuth` forces the free floor on every non-primary guest tier,
 * and `resolveBroadFreeFallback` downgrades an authenticated user with no
 * vision-provider key and no own-plan claim onto the free model on the system
 * key). Pinned for this exact model by the
 * `visionAuthResolver.test.ts` cases `forces the free model for a GUEST on the
 * concrete vision fallback tier` and `downgrades the concrete vision fallback
 * to the free model on the system key for a keyless user`.
 *
 * BYOK reordering is NOT this function's job — `walkFallbackChain` applies
 * `sinkFreeRouteFallbacks` lazily, only once the primary tier has already failed.
 *
 * The guest piggyback tier is NOT this function's job either: `composeWalkTiers`
 * derives the guest walk from this finished output, hoisting the piggyback tier
 * to the front and removing any flash member already present. A flash-free
 * chain here is therefore unchanged below the hoisted tier, while a
 * flash-bearing one has that member relocated rather than left in place.
 */
export function composeVisionTiers(
  primaryModel: string,
  personality: LoadedPersonality,
  isGuestMode: boolean
): string[] {
  // The floor is the paid model unless we KNOW this is a guest. Even a caller that
  // under-reports guest-ness here degrades safely: the paid floor is only a MODEL NAME at
  // this composition step; when the loop actually reaches it, resolveVisionAuth downgrades a
  // keyless user (no vision-provider key and no own-plan claim) onto the free model on the
  // system key anyway (broad-free-fallback). So a "wrong" isGuestMode picks a floor model
  // name that auth-time resolution converges to free.
  const floor = isGuestMode ? getFreeVisionFloor() : getSystemSetting('fallbackVisionModel');
  const ordered = [primaryModel, ...(personality.visionFallbackModels ?? [])];
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const model of ordered) {
    if (model.length > 0 && !seen.has(model)) {
      seen.add(model);
      deduped.push(model);
    }
  }
  // The cap applies to primary + stamped fallbacks only; the floor is kept outside it (see
  // the INVARIANT in the doc comment above).
  const capped = deduped.slice(0, MAX_VISION_FALLBACK_TIERS);
  // A floor already inside the capped list keeps its first position (dedup keeps the first
  // occurrence) and is not moved to the tail.
  if (floor.length > 0 && !capped.includes(floor)) {
    capped.push(floor);
  }
  return appendConcreteTerminal(capped, isGuestMode);
}

/**
 * BYOK ordering: with a user OpenRouter key on file, paid fallbacks outrank free
 * routes — a free-route tier 429ing before the user's own paid route is ever tried is
 * the 7da570d8 incident shape. Stable partition of the FALLBACKS only (membership and
 * the cap are settled by `composeVisionTiers` first); the primary always stays first,
 * because an explicitly configured primary wins even when it is a free route.
 *
 * The sink is provider-agnostic while the key evidence is OpenRouter-only — a mixed
 * z.ai-paid + openrouter/free tail gets its z.ai tier promoted on the strength of an
 * unrelated OpenRouter key. Accepted slop: per-tier auth resolution still fail-fasts
 * a provider the user has no key for, and the broad free fallback catches the rest.
 * Exported for the ordering unit tests; production reaches it via `maybeReorderFallbacks`.
 */
export function sinkFreeRouteFallbacks(tiers: string[]): string[] {
  const [primary, ...rest] = tiers;
  return [primary, ...rest.filter(model => !isFreeModel(model)), ...rest.filter(isFreeModel)];
}

/**
 * Lazily apply the BYOK reorder once the walk is past the primary tier: probe the
 * wallet only when the fallback tail contains BOTH a free route and a paid one
 * (otherwise the reorder is a no-op), and only for authenticated users — the resolver
 * deliberately does not cache negative key lookups, so a probe that cannot change the
 * order would cost keyless users a guaranteed DB read.
 *
 * Accepted double-read: when tier 0 was OpenRouter-routed off the fast path, its own
 * `resolveVisionAuth` already asked the resolver for this same (userId, OpenRouter) key,
 * and for a keyless user that negative wasn't cached — so this probe re-reads the DB once
 * beyond the 4 per-tier + 1 one-time z.ai lookup in that shape. Threading tier 0's auth
 * result here would couple the walk to resolver internals to save one SELECT on an
 * already-failing multi-call path; pinned by the wiring test's 4 + 1 + 1 = 6 call-count
 * assertion (`visionFallbackChain.test.ts`, scenario 5).
 */
async function maybeReorderFallbacks(
  tiers: string[],
  authOptions: ResolveVisionConfigOptions
): Promise<string[]> {
  // A prepended piggyback tier only exists for guests (composeWalkTiers), and for them
  // `tiers[0]` is the piggyback model, not the primary tier this reorder assumes it's
  // sinking free routes AROUND — the boundary the function hardcodes below no longer
  // holds. Guests also never carry the wallet OpenRouter key this reorder exists to
  // honor, so skipping it costs a genuine guest nothing (userHasOpenRouterKey's own
  // `authOptions.isGuestMode` guard already returns false for them independently).
  if (authOptions.isGuestMode) {
    return tiers;
  }
  const fallbackTail = tiers.slice(1);
  const reorderCouldMatter =
    fallbackTail.some(isFreeModel) && fallbackTail.some(model => !isFreeModel(model));
  if (!reorderCouldMatter) {
    return tiers;
  }
  if (!(await userHasOpenRouterKey(authOptions))) {
    return tiers;
  }
  return sinkFreeRouteFallbacks(tiers);
}

/** Outcome of one full fallback-chain walk: the description plus its producing model. */
export interface DescribeImageWithFallbackResult {
  description: string;
  /** `null` for a terminate-category or chain-exhausted placeholder. */
  attribution: AttachmentDescriptionAttribution | null;
  /** Set when the walk produced a placeholder instead of a description. */
  failureKind?: 'transient' | 'permanent';
}

/**
 * Describe an image, retrying down the vision fallback chain on a retryable failure.
 * Returns a description string on success, or a `[Image … couldn't be processed …]`
 * placeholder when a tier hits a terminate category or the whole chain is exhausted. **NEVER throws** — it is
 * the graceful-degradation boundary its callers rely on for per-image isolation, so any
 * unexpected error degrades to a generic placeholder rather than failing the whole batch.
 */
export async function describeImageWithFallback(
  attachment: AttachmentMetadata,
  personality: LoadedPersonality,
  authOptions: ResolveVisionConfigOptions,
  describeOptions: DescribeImageOptions = {}
): Promise<DescribeImageWithFallbackResult> {
  try {
    return await walkFallbackChain(attachment, personality, authOptions, describeOptions);
  } catch (error) {
    // Belt-and-suspenders for the "never throws" contract: anything the per-tier loop
    // doesn't catch (e.g. selectVisionModel's Redis call throwing) degrades to a generic
    // placeholder instead of propagating and failing the whole batch of attachments.
    logger.error(
      { err: error, attachmentId: attachment.id },
      'Vision fallback loop threw unexpectedly — rendering generic fallback'
    );
    return {
      description: buildFailureFallback(ApiErrorCategory.UNKNOWN, undefined, attachment.name),
      attribution: null,
      failureKind: 'permanent',
    };
  }
}

/**
 * Whether the user has their OWN OpenRouter key on file (not necessarily funded or
 * valid — a bad key still fails gracefully per tier and advances down the chain).
 * OpenRouter is the right wallet to probe because the free routes are all OpenRouter
 * routes and the stamped paid fallbacks are OpenRouter routes in practice; were one
 * not, the reorder is only a preference — per-tier auth resolution still failFasts
 * and advances. Any resolver error degrades to false (today's ordering). Called at
 * most once per chain walk; the resolver caches positive results but deliberately
 * not negatives, which is why the caller gates the probe on the reorder mattering.
 */
async function userHasOpenRouterKey(authOptions: ResolveVisionConfigOptions): Promise<boolean> {
  if (authOptions.isGuestMode || authOptions.userId === undefined) {
    return false;
  }
  try {
    const key = await authOptions.apiKeyResolver.tryResolveUserKey(
      authOptions.userId,
      AIProvider.OpenRouter
    );
    return key !== null;
  } catch (error) {
    if (error instanceof EncryptionMisconfiguredError) {
      logger.error(
        { err: error, userId: authOptions.userId },
        'OpenRouter key probe hit a server encryption misconfiguration — keeping the default vision tier order'
      );
      return false;
    }
    logger.debug(
      { err: error, userId: authOptions.userId },
      'OpenRouter key probe failed — keeping the default vision tier order'
    );
    return false;
  }
}

/**
 * Compose the tier list plus the index of the REAL primary tier for one walk.
 * Eligibility for the guest piggyback vision tier is deliberately NOT gated on
 * `zaiFreeTierAdmission.isEnabled()`: a disabled admission denies synchronously
 * inside `resolveVisionAuth` with no I/O, and keeping the gate to inputs the loop
 * already holds avoids a second Redis singleton dependency here. `userId` is
 * required to meter at all, and `requestId` is the idempotency anchor admission
 * counts by — without one the tier is skipped rather than admitted unanchored.
 *
 * Postcondition, for an ELIGIBLE walk: `tiers[0]` is always the bare
 * `ZAI_FREE_TIER_MODEL`, exactly one member of `tiers` satisfies
 * `isZaiFreeTierModel`, and the remainder is `composeVisionTiers`'s finished
 * output with every flash member (bare or `z-ai/`-prefixed) removed, order
 * otherwise preserved. This holds whether the chain arrived with no flash
 * member, a bare-flash primary, or a flash tier stamped anywhere in the DB
 * fallbacks — a chain-resident flash is normalized into the single hoisted
 * tier rather than left in place, which would otherwise send the walk through
 * admission twice for one image. An INELIGIBLE walk returns `composeVisionTiers`'s
 * output untouched, with `primaryTierIndex` 0.
 *
 * `primaryTierIndex` follows the model the chain actually SELECTED as primary,
 * not positionally: it is `isZaiFreeTierModel(base[0]) ? 0 : 1`. When the
 * chain's own primary already IS the piggyback id (an explicit
 * `describeOptions.model` override, in bare or prefixed form), that model keeps
 * index 0 even after hoisting — hoisting a tier that's already first is a no-op
 * on order. When flash was hoisted in front of a DIFFERENT primary, that
 * primary now sits at index 1. Primary-tier semantics (the same-provider fast
 * path, and exemption from the guest fallback-tier free-forcing) must travel
 * with the model the chain actually selected: reading `tiers[0]` unconditionally
 * would mark a possibly-PAID stamped fallback as primary and resolve the system
 * key for it. Pinned by the "bare-flash primary: the paid stamped fallback
 * stays a NON-primary guest tier" test.
 *
 * Because the tail is `base` minus its flash member(s), it can be one entry
 * SHORTER than `base`, so the hoisted tier can push the total back up to
 * `MAX_VISION_FALLBACK_TIERS` and, when `base` was already at its maximum length, one
 * over it — the loop's resolved-model dedup keeps the actually-attempted API calls
 * bounded regardless.
 *
 * Exported for the tier-composition unit tests; production reaches it via
 * `walkFallbackChain`.
 */
export function composeWalkTiers(
  primaryModel: string,
  personality: LoadedPersonality,
  authOptions: ResolveVisionConfigOptions
): { tiers: string[]; primaryTierIndex: number } {
  const isGuestMode = authOptions.isGuestMode;
  const piggybackEligible =
    isGuestMode && authOptions.userId !== undefined && authOptions.requestId !== undefined;
  const base = composeVisionTiers(primaryModel, personality, isGuestMode);
  if (!piggybackEligible) {
    return { tiers: base, primaryTierIndex: 0 };
  }
  const flashIsExplicitPrimary = base.length > 0 && isZaiFreeTierModel(base[0]);
  return {
    tiers: [ZAI_FREE_TIER_MODEL, ...base.filter(model => !isZaiFreeTierModel(model))],
    primaryTierIndex: flashIsExplicitPrimary ? 0 : 1,
  };
}

/**
 * Only the piggyback tier arms the z.ai free-tier reactor: a BYOK z.ai user's
 * own plan state is theirs, and only a system-key guest tier can be the shared
 * coding plan.
 */
function isPiggybackTierConfig(config: VisionConfig): boolean {
  return config.isGuestMode && config.source === 'system' && isZaiFreeTierModel(config.model);
}

/** Outcome of attempting ONE tier index, folding the failFast/dedup/run branching. */
type TierAttempt =
  | { kind: 'skip' }
  | { kind: 'resolved'; description: string; source: 'user' | 'system' }
  | {
      kind: 'advance';
      category: ApiErrorCategory;
      source: 'user' | 'system';
      routedModel?: string;
    };

/** Inputs for {@link attemptTier}, bundled to stay under the parameter-count limit. */
interface AttemptTierOptions {
  tierIndex: number;
  primaryTierIndex: number;
  tierModel: string;
  attempted: Set<string>;
  authOptions: ResolveVisionConfigOptions;
  quota: VisionQuotaTracker;
  attachment: AttachmentMetadata;
  personality: LoadedPersonality;
  describeOptions: DescribeImageOptions;
}

/**
 * Resolve + (maybe) run one tier index. `skip` covers both a failFast auth
 * result and a dedup hit — neither counts as an attempt, so the caller's
 * `lastAttempt` must not update for either.
 */
async function attemptTier(options: AttemptTierOptions): Promise<TierAttempt> {
  const {
    tierIndex,
    primaryTierIndex,
    tierModel,
    attempted,
    authOptions,
    quota,
    attachment,
    personality,
    describeOptions,
  } = options;
  const isPrimaryTier = tierIndex === primaryTierIndex;
  // Before auth resolution, so a skipped tier costs no wallet read or quota.
  if (isOwnPlanFallbackTier(authOptions, tierModel, isPrimaryTier)) {
    return { kind: 'skip' };
  }
  // Only the FIRST (real primary) tier may take the same-provider fast path
  // (reuse the upstream main key) — a fallback tier re-handing back the
  // identical key would retry the exact credential that just failed and
  // defeat the loop's resilience purpose.
  const auth = await resolveVisionAuth(tierModel, authOptions, quota, isPrimaryTier);
  if (auth.kind === 'failFast' || attempted.has(auth.config.model)) {
    return { kind: 'skip' };
  }
  attempted.add(auth.config.model);
  // Any flash attempt spends the walk's own-plan claim, so a later keyless tier
  // falls to the free floor instead of re-resolving to flash and dedup-skipping.
  if (isZaiFreeTierModel(auth.config.model)) {
    quota.tryClaimOwnZaiVision();
  }

  // `.catch` keeps the reactor fail-soft — the walk must proceed regardless.
  const onTierFailure = isPiggybackTierConfig(auth.config)
    ? (error: unknown) => zaiFreeTierFailureReactor(error).catch(() => undefined)
    : undefined;
  const outcome = await runVisionTier(
    auth.config,
    attachment,
    personality,
    describeOptions,
    onTierFailure
  );
  if (outcome.kind === 'resolved') {
    return { kind: 'resolved', description: outcome.description, source: auth.config.source };
  }
  return {
    kind: 'advance',
    category: outcome.category,
    source: auth.config.source,
    routedModel: outcome.routedModel,
  };
}

/**
 * Build the placeholder result when the fallback chain finishes without a real description.
 *
 * Classifies transient vs permanent from `lastAttempt` alone — the final tier that
 * actually ran — EXCEPT when any attempted tier hit `TIMEOUT` (`sawTimeout`), in which
 * case the walk is classified `'permanent'` so a chain that already spent 90 s+ timing
 * out never gets a second full walk even when a later fallback fails fast with 429.
 */
function buildExhaustedResult(
  attachmentName: string | undefined,
  lastAttempt: { category: ApiErrorCategory; source: 'user' | 'system' } | undefined,
  sawTimeout: boolean
): DescribeImageWithFallbackResult {
  if (lastAttempt === undefined) {
    return {
      description: visionAuthFailFastDescription(attachmentName),
      attribution: null,
      failureKind: 'permanent',
    };
  }
  return {
    description: buildFailureFallback(lastAttempt.category, lastAttempt.source, attachmentName),
    attribution: null,
    failureKind:
      !sawTimeout && isTransientVisionFailure(lastAttempt.category, lastAttempt.source)
        ? 'transient'
        : 'permanent',
  };
}

/** A caller-forced model wins over selection. */
async function resolvePrimaryModel(
  personality: LoadedPersonality,
  isGuestMode: boolean,
  forcedModel: string | undefined
): Promise<string> {
  return forcedModel !== undefined && forcedModel.length > 0
    ? forcedModel
    : selectVisionModel(personality, isGuestMode);
}

async function walkFallbackChain(
  attachment: AttachmentMetadata,
  personality: LoadedPersonality,
  authOptions: ResolveVisionConfigOptions,
  describeOptions: DescribeImageOptions
): Promise<DescribeImageWithFallbackResult> {
  const cachedResult = await readCachedWalkResult(attachment, describeOptions.skipCache === true);
  if (cachedResult !== null) {
    return cachedResult;
  }

  // Captured by the tier that actually produces (or cache-serves) the description;
  // stays null for a terminate-category or chain-exhausted placeholder, since
  // those returns never reach a tier that calls onAttribution.
  // The `as` on the initializer keeps TS from narrowing the declared type to `null`
  // at the read below — the callback's assignment is invisible to control-flow analysis.
  let attribution = null as AttachmentDescriptionAttribution | null;
  const describeOptionsWithAttribution: DescribeImageOptions = {
    ...describeOptions,
    onAttribution: a => {
      attribution = a;
    },
  };

  const primaryModel = await resolvePrimaryModel(
    personality,
    authOptions.isGuestMode,
    describeOptions.model
  );

  const walkTiers = composeWalkTiers(primaryModel, personality, authOptions);
  let tiers = walkTiers.tiers;
  const primaryTierIndex = walkTiers.primaryTierIndex;
  const quota = createWalkQuotaTracker(authOptions, attachment);
  // Dedup by the RESOLVED model: the broad-free-fallback can collapse several distinct
  // tiers onto the same free model, and re-invoking the same (model, attachment) is what
  // the negative cache already guards — skip it here to save the redundant call.
  const attempted = new Set<string>();
  // Track the last tier that was actually ATTEMPTED (a key resolved + describeImage ran) —
  // its category AND key source. A failFast (no key for the tier) is NOT an attempt, so it
  // never contributes here; that keeps a downstream failFast from clobbering a real failure.
  // `routedModel` rides along so the exhausted-chain log names the model that
  // actually served the last failure — for a router alias the tier's model
  // string is the alias, not the id that answered. Undefined when the attempt
  // failed before any response existed.
  let lastAttempt:
    { category: ApiErrorCategory; source: 'user' | 'system'; routedModel?: string } | undefined;
  const attemptedCategories = new Set<ApiErrorCategory>();

  for (let tierIndex = 0; tierIndex < tiers.length; tierIndex++) {
    if (tierIndex === primaryTierIndex + 1) {
      // The reorder never touches tiers[0], so its cost (a possible wallet probe — see
      // maybeReorderFallbacks) is deferred until the primary tier has actually failed:
      // the common primary-succeeds walk pays nothing. The offset keeps "past the
      // primary" correct when a piggyback tier was prepended (for a guest the reorder
      // is a no-op anyway — the wallet probe returns false).
      tiers = await maybeReorderFallbacks(tiers, authOptions);
    }
    const attempt = await attemptTier({
      tierIndex,
      primaryTierIndex,
      tierModel: tiers[tierIndex],
      attempted,
      authOptions,
      quota,
      attachment,
      personality,
      describeOptions: describeOptionsWithAttribution,
    });
    if (attempt.kind === 'skip') {
      continue; // no usable key for this tier's provider (and no free fallback), or a dedup hit — advance
    }
    if (attempt.kind === 'resolved') {
      // `attribution` is set by now for a genuine description (onAttribution fired
      // inside this same synchronous call chain); it stays null for a terminate-
      // category placeholder, which never reaches invokeVisionModel's attribution call.
      if (attribution !== null) {
        logger.info(
          {
            attachmentId: attachment.id,
            isSticker: attachment.isSticker === true,
            tierIndex,
            model: attribution.model,
            routedModel: attribution.routedModel,
            fromCache: attribution.fromCache,
            keySource: attempt.source,
          },
          'Vision fallback tier served the description'
        );
      }
      return {
        description: attempt.description,
        attribution,
        ...(attribution === null ? { failureKind: 'permanent' as const } : {}),
      };
    }
    lastAttempt = {
      category: attempt.category,
      source: attempt.source,
      routedModel: attempt.routedModel,
    };
    attemptedCategories.add(attempt.category);
  }

  logger.warn(
    { attachmentId: attachment.id, tiers, lastAttempt },
    'Vision fallback chain exhausted — all tiers failed'
  );
  // No tier ever resolved a key → genuine "no usable key anywhere" (incl. the system free
  // tier): the fixed "configure your key" guidance is right. Otherwise render the LAST
  // attempted failure honoring its key source — so a 401 on the SYSTEM key doesn't tell the
  // user to fix a key they don't own (buildFailureFallback maps system-source AUTH to a
  // non-blaming "temporarily unavailable" message).
  return buildExhaustedResult(
    attachment.name,
    lastAttempt,
    attemptedCategories.has(ApiErrorCategory.TIMEOUT)
  );
}
