import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';

/**
 * Null the digest text and re-queue it for regeneration, for a deletion of rows
 * that may have produced it (a history purge, or a sync that finds messages
 * deleted). Used twice around the delete: once BEFORE it, to invalidate any
 * generation already in flight against rows about to be removed, and once AFTER
 * it resolves, to invalidate a sweep tick that selected the pair between the
 * first stamp and the delete's commit (a purge commits per batch, not
 * atomically end to end), whose `requestedAt` guard would otherwise pass and
 * let it write a digest built from rows that are gone. The two writes race
 * harmlessly: whichever tick's write lands, the later stamp's `requestedAt`
 * bump is meant to invalidate it under the digest store's `requested_at IS NOT
 * DISTINCT FROM` guard (not verified here: that guard lives in the store).
 */
export function markDigestsPending(
  prisma: Pick<PrismaClient, 'personaPersonalityDigest'>,
  where: { personalityId: string } | { personaId: string; personalityId: string }
): Promise<{ count: number }> {
  return prisma.personaPersonalityDigest.updateMany({
    where,
    data: {
      digestText: null,
      digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
      requestedAt: new Date(),
    },
  });
}
