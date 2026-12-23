import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('digestPending');

/** What re-queues a digest: no text, pending, and a fresh request stamp. */
function pendingDigestData(): {
  digestText: null;
  digestStatus: typeof RECENT_DAYS_DIGEST_STATUS.PENDING;
  requestedAt: Date;
} {
  return {
    digestText: null,
    digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
    requestedAt: new Date(),
  };
}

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
    data: pendingDigestData(),
  });
}

/**
 * Clear the digests built from rows whose text has just been changed or
 * replaced (an edit, a sync-found edit, a reroll). Call it after the history
 * write has committed. It catches and logs its own errors, because the change
 * it follows is already committed.
 *
 * Only digests whose `sourceRowIds` include one of `rowIds` are stamped: a
 * stamp skips the minimum regeneration interval, so stamping every digest of
 * the personality would buy a billed generation on each reroll. A generation
 * still in flight holds no row ids yet; the digest store's source-row check
 * covers that (recentDaysDigestStore.component.test.ts).
 */
export async function clearDigestsUsingRows(
  prisma: Pick<PrismaClient, 'personaPersonalityDigest'>,
  { personalityId, rowIds }: { personalityId: string; rowIds: string[] }
): Promise<void> {
  if (rowIds.length === 0) {
    return;
  }
  try {
    await prisma.personaPersonalityDigest.updateMany({
      where: { personalityId, sourceRowIds: { hasSome: rowIds } },
      data: pendingDigestData(),
    });
  } catch (err) {
    logger.error({ err, personalityId, rowIds }, 'Failed to clear the digests using changed rows');
  }
}
