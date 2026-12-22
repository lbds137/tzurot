/**
 * Hop-1 floor promotion for the reactive quota-fallback runner.
 *
 * Picks the configured floor as the first retarget when no tier-aware target
 * exists, keyed on the turn's effective tier (which floor) and key provenance
 * (which doom-cache bucket), plus the retry-credential helpers the runner uses
 * to carry that provenance into the retry.
 */

import { AIProvider } from '@tzurot/common-types/constants/ai';
import { ApiErrorCategory } from '@tzurot/common-types/constants/error';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { payerIdOf } from '@tzurot/common-types/utils/payerId';
import { getFreeTextFloor } from '../../../../services/freeFloors.js';
import {
  authCacheKeyId,
  resolveEffectiveTier,
  type EffectiveTier,
  type KeyProvenance,
} from '../../../../services/effectiveTier.js';
import {
  isRouteAttempted,
  selectFloorTarget,
  type AttemptedRoute,
  type classifyQuotaFailure,
  type QuotaFallbackCaches,
  type QuotaFallbackTarget,
} from '../../../../services/quotaFallback.js';
import type { GenerateAttemptOpts } from './autoPromotionFallback.js';

const logger = createLogger('QuotaFallbackRunner');

export interface RetryCredentials {
  apiKey: string | undefined;
  isGuestMode: boolean;
  keyProvenance: KeyProvenance;
  effectiveTier: EffectiveTier;
}

export function systemCredentials(apiKey: string): RetryCredentials {
  const keyProvenance: KeyProvenance = 'system';
  return {
    apiKey,
    isGuestMode: true,
    keyProvenance,
    effectiveTier: resolveEffectiveTier({ keyProvenance }),
  };
}

export function credentialsFromAuth(auth: {
  apiKey: string | undefined;
  keyProvenance: KeyProvenance;
  effectiveTier: EffectiveTier;
  isGuestMode?: boolean;
}): RetryCredentials {
  const { apiKey, keyProvenance, effectiveTier } = auth;
  return {
    apiKey,
    isGuestMode: keyProvenance === 'user' ? false : (auth.isGuestMode ?? true),
    keyProvenance,
    effectiveTier,
  };
}

/**
 * The floor promoted to HOP 1, for the turns that have no tier-aware retarget
 * at all: `quotaFallbackRunner` calls this only when `selectQuotaFallbackTarget`
 * returned null — the failing model IS the tier's own default (a free-tier turn
 * already on the free default, or a user whose global default is the failing
 * model), or that default is a route this job already attempted. Such a turn
 * can never produce a hop-1 target, so without this the floor is unreachable
 * and the turn is terminal. The returned target flows through the SAME
 * downstream path a normal hop-1 target takes (credential resolution,
 * metering, the audit line, the retry); `attemptFloorHop` then self-excludes
 * because hop 2's `excludeModels` already carries this model as
 * `info.toModel`. Pinned by `quotaFallbackRunner.test.ts` › "hop-1 floor
 * promotion".
 *
 * Routing keys on the turn's key provenance and effective tier, never on
 * `isGuestMode` (which only labels the log lines):
 * - **Which floor** — `opts.effectiveTier`: `'free'` selects the free floor,
 *   `'paid'` the `fallbackTextModel` floor (`selectFloorTarget`). Pinned by
 *   `hopOneFloorTarget.test.ts` › "returns the paid floor when nothing
 *   excludes it" and › "D10 firewall".
 * - **Which doom-cache bucket** — `opts.keyProvenance` via `authCacheKeyId`:
 *   any provenance other than `'user'` is checked under the system bucket. A
 *   `'user'` key is checked under its own `user:<id>` bucket, but an absent or
 *   empty key falls back to the system bucket, and an empty `userId` (with a
 *   present key) yields `''`. This is the same identity
 *   `quotaFallbackRunner` hands `selectQuotaFallbackTarget`. Pinned by
 *   `hopOneFloorTarget.test.ts` › "D10 firewall" (system provenance with
 *   `isGuestMode` both true and false), `quotaFallbackRunner.test.ts` ›
 *   "the floor viability check for a guest runs under the SYSTEM bucket",
 *   and the `'user'` routing by `quotaFallbackRunner.test.ts` › "a NON-guest
 *   whose global default is the failing model rescues to the paid floor on
 *   their own key".
 *   The demoted-BYOK combination (`'user'` provenance on the `'free'` tier,
 *   so the free floor under the user's own bucket) follows from the two keys
 *   above but is not verified by a floor-specific test.
 *
 * Category-agnostic on purpose: ANY retargetable category that dead-ends on
 * a same-model tiered selection gets the floor (a dead end is a dead end,
 * whatever produced it) — pinned by `quotaFallbackRunner.test.ts` › "promotes
 * the floor for a non-rate-limit category too (SERVER_ERROR)" — with one
 * carve-out.
 *
 * Deliberately NOT extended to CREDIT_EXHAUSTION, whose terminal selection is
 * a policy, not an oversight: on a system-provenance turn the system key
 * itself is broke and no different billing entity exists, and a BYOK user's
 * floor would run on that same broke account. The early return is gated on
 * the category alone, not on provenance — pinned by
 * `hopOneFloorTarget.test.ts` › "is terminal on credit exhaustion" and
 * `quotaFallbackRunner.test.ts` › "NON-guest CREDIT_EXHAUSTION stays terminal
 * too". Whether OpenRouter still serves `:free` routes on a credit-exhausted
 * key is an unverified external claim, so this arm stays terminal.
 *
 * Routes the primary already attempted (`excludeRoutes`) are excluded, so the
 * floor does not re-run a route that already failed this job — pinned by
 * `hopOneFloorTarget.test.ts` › "returns null and names the cause when the
 * floor is an OpenRouter route already attempted".
 *
 * A floor-selection failure degrades to null (logged as a warning) and the
 * pristine original propagates — pinned by `hopOneFloorTarget.test.ts` ›
 * "degrades to null and warns when floor selection throws, never rejecting".
 */
export async function selectHopOneFloorTarget(params: {
  category: NonNullable<ReturnType<typeof classifyQuotaFailure>>;
  opts: GenerateAttemptOpts;
  caches: QuotaFallbackCaches;
  excludeRoutes?: readonly AttemptedRoute[];
}): Promise<QuotaFallbackTarget | null> {
  const { category, opts, caches, excludeRoutes } = params;
  const failingModel = opts.personality.model;
  if (category === ApiErrorCategory.CREDIT_EXHAUSTION) {
    logger.debug(
      { jobId: opts.jobId, failingModel, isGuestMode: opts.isGuestMode, category },
      'No hop-1 retarget and the floor is not attempted: credit exhaustion leaves no solvent billing entity'
    );
    return null;
  }
  const { keyProvenance, effectiveTier: tier } = opts;
  const floorTarget = await selectFloorTarget({
    tier,
    excludeModels: [failingModel],
    excludeRoutes,
    cacheKeyId: authCacheKeyId({ keyProvenance }, opts.apiKey, payerIdOf(opts.conversationContext)),
    caches,
  }).catch((err: unknown) => {
    // A selection failure is not a veto — log it as itself so it can't hide
    // under the "unavailable" message below.
    logger.warn(
      { err, jobId: opts.jobId, failingModel, isGuestMode: opts.isGuestMode },
      'Floor selection threw — treating the floor as unavailable'
    );
    return null;
  });
  if (floorTarget === null) {
    // Which unavailability cause applies is diagnosable from the floor id
    // itself: empty = unconfigured, equal to the failing model = excluded,
    // already attempted = the primary ran that route, anything else = the doom
    // caches or the catalog vetoed a configured floor (the label names only
    // the doom caches).
    const floor = tier === 'free' ? getFreeTextFloor() : getSystemSetting('fallbackTextModel');
    let cause: string;
    if (floor.length === 0) {
      cause = 'no floor model is configured';
    } else if (floor === failingModel) {
      cause = 'the floor IS the failing model';
    } else if (isRouteAttempted({ provider: AIProvider.OpenRouter, model: floor }, excludeRoutes)) {
      cause = 'this job already attempted the floor route';
    } else {
      cause = 'the doom caches veto it';
    }
    logger.debug(
      {
        jobId: opts.jobId,
        failingModel,
        floorModel: floor,
        isGuestMode: opts.isGuestMode,
        category,
        cause,
      },
      'No hop-1 retarget and the floor is unavailable — terminal'
    );
    return null;
  }
  logger.info(
    {
      jobId: opts.jobId,
      failingModel,
      floorModel: floorTarget.config.model,
      isGuestMode: opts.isGuestMode,
      category,
    },
    'No hop-1 retarget available — promoting the floor to the hop-1 target'
  );
  return floorTarget;
}
