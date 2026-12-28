/**
 * What a vision fallback walk decides before it spends anything: whether an
 * existing description serves it, how its per-image quota tracker is set up,
 * and which tiers may not touch the user's own z.ai coding plan.
 */

import { AIProvider } from '@tzurot/common-types/constants/ai';
import { type AttachmentMetadata } from '@tzurot/common-types/types/schemas/discord';
import { type AttachmentDescriptionAttribution } from '@tzurot/common-types/types/diagnostic';
import { getFreeVisionFloor } from '../freeFloors.js';
import { detectVisionProvider } from '../ProviderRouter.js';
import { isOwnPlanBlocked, type ResolveVisionConfigOptions } from './visionAuthResolver.js';
import { hasHonouredCachedFailure } from './visionDescribeGates.js';
import { readValidCachedDescription } from './visionDescriptionValidity.js';
import { createVisionQuotaTracker, type VisionQuotaTracker } from './visionQuotaTracker.js';

/**
 * A cached description that serves the walk outright, so no tier resolves auth
 * (and nothing is metered) for an image already described. `skipCache` callers
 * get `null`.
 */
export async function readCachedWalkResult(
  attachment: AttachmentMetadata,
  skipCache: boolean
): Promise<{ description: string; attribution: AttachmentDescriptionAttribution } | null> {
  if (skipCache) {
    return null;
  }
  const cached = await readValidCachedDescription(
    { attachmentId: attachment.id, url: attachment.url },
    attachment
  );
  return cached === null
    ? null
    : {
        description: cached.description,
        attribution: { model: cached.model, fromCache: true },
      };
}

/**
 * The walk's quota tracker. The daily fallback cap is not charged when the free
 * floor model already has an honoured cached failure for this image, and a
 * blocked walk starts with the own-plan claim spent.
 */
export function createWalkQuotaTracker(
  authOptions: ResolveVisionConfigOptions,
  attachment: AttachmentMetadata
): VisionQuotaTracker {
  const tracker = createVisionQuotaTracker(authOptions.userId, () =>
    hasHonouredCachedFailure(attachment, getFreeVisionFloor())
  );
  if (isOwnPlanBlocked(authOptions)) {
    // Result discarded on purpose: this only spends the claim, so no tier can.
    tracker.tryClaimOwnZaiVision();
  }
  return tracker;
}

/**
 * Whether a tier must be skipped, before its auth is resolved, because it would
 * run on the user's own z.ai plan as a fallback. Judged on the tier's model
 * name; the primary tier is the configured model and still runs.
 */
export function isOwnPlanFallbackTier(
  authOptions: ResolveVisionConfigOptions,
  tierModel: string,
  isPrimaryTier: boolean
): boolean {
  return (
    !isPrimaryTier &&
    isOwnPlanBlocked(authOptions) &&
    detectVisionProvider(tierModel) === AIProvider.ZaiCoding
  );
}
