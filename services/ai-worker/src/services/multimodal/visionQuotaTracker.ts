/**
 * Per-walk one-shots for one image's vision tier walk: the daily-quota consume
 * for the system-key free-vision fallback, and the user's own-plan z.ai claim
 * and key lookup.
 */

import { visionFallbackQuota } from '../../redis.js';

/**
 * One-shot state for a single image's vision tier walk: the daily-quota consume
 * for the system-key free-vision fallback, the memoized own-plan key lookup
 * (`ownZaiPlanKey`), and the own-plan vision claim (`tryClaimOwnZaiVision`) so
 * the user's own z.ai coding plan is claimed at most once per walk; the walk
 * loop also spends the claim on any flash attempt (`attemptTier`), so flash is
 * tried at most once per walk whichever path resolved it. The "Quota" in the
 * name is historical: the tracker also carries the own-plan claim.
 *
 * The fallback LOOP (`describeImageWithFallback`) resolves auth across multiple
 * TIERS for ONE image, so the per-user daily cap (`VisionFallbackQuota`) is
 * checked at most once per tracker — a per-tier consume would multiply the
 * charge WITHIN a single image's tier walk and defeat the cap. Once consumed,
 * subsequent `tryConsume()` calls return false without touching the store.
 * Fail-open on the underlying quota error (a Redis blip shouldn't block
 * description).
 *
 * The loop creates a FRESH tracker per attachment, so the quota meters **per image** (each
 * image that downgrades onto the system key spends one unit) — see `VisionFallbackQuota`'s
 * docstring for why per-image accounting is deliberate.
 */
export interface VisionQuotaTracker {
  tryConsume(): Promise<boolean>;
  /** Whether the own-plan claim is still available. Does not consume it. */
  canClaimOwnZaiVision(): boolean;
  /** Consumes the own-plan claim: true on the first call, false afterwards. */
  tryClaimOwnZaiVision(): boolean;
  /**
   * Memoizes the per-walk own-plan z.ai key lookup: the first `lookup` passed
   * wins for the whole walk, and `lookup` must not reject (the memo would hold
   * the rejection for every subsequent call on this tracker).
   */
  ownZaiPlanKey(lookup: () => Promise<string | null>): Promise<string | null>;
}

/**
 * @param isDescribeAlreadySettled - Answers "will the metered call be skipped
 *   anyway?" (a cached failure the describe gates will honour). A `true` answer
 *   grants without charging and without latching. A throw is charged as usual.
 */
export function createVisionQuotaTracker(
  userId: string | undefined,
  isDescribeAlreadySettled?: () => Promise<boolean>
): VisionQuotaTracker {
  let consumedThisRequest = false;
  let claimedOwnZaiVision = false;
  let ownZaiPlanKeyPromise: Promise<string | null> | undefined;

  async function isSettled(): Promise<boolean> {
    try {
      return (await isDescribeAlreadySettled?.()) === true;
    } catch {
      return false; // unknown — charge as usual
    }
  }

  return {
    async tryConsume(): Promise<boolean> {
      if (consumedThisRequest) {
        return false;
      }
      if (userId === undefined) {
        return true; // no user to meter — fail-open (the caller's own guards apply)
      }
      if (await isSettled()) {
        return true;
      }
      let ok: boolean;
      try {
        ok = await visionFallbackQuota.tryConsume(userId);
      } catch {
        ok = true; // fail-open — a quota-store blip must not block image description
      }
      // Latch on ANY real check, not just success: an over-cap answer can't change
      // within one tracker's lifetime, so a later tier re-hitting Redis for an
      // already-denied user is pure waste (extra INCR+EXPIRE round-trips).
      consumedThisRequest = true;
      return ok;
    },
    canClaimOwnZaiVision(): boolean {
      return !claimedOwnZaiVision;
    },
    tryClaimOwnZaiVision(): boolean {
      if (claimedOwnZaiVision) {
        return false;
      }
      claimedOwnZaiVision = true;
      return true;
    },
    ownZaiPlanKey(lookup: () => Promise<string | null>): Promise<string | null> {
      ownZaiPlanKeyPromise ??= lookup();
      return ownZaiPlanKeyPromise;
    },
  };
}
