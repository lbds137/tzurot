/**
 * Supersession invariant for release-broadcast retries and resweeps.
 *
 * A user is superseded for release R when they already have ANY
 * ReleaseDeliveryLog row on a release created strictly after R.createdAt,
 * regardless of that newer row's status. Retrying or resweeping an older
 * release for a superseded user would deliver stale notes after a newer
 * release (and could delete a newer standing DM).
 */

import type { Prisma, PrismaClient } from '@tzurot/common-types/services/prisma';

/**
 * Error code written when the incomplete-broadcast sweep terminalizes a
 * pending row whose user already has a row for a newer release.
 */
export const SUPERSEDED_ERROR_CODE = 'superseded';

/**
 * Error codes recorded on failed_permanent rows by administrative resweep
 * exclusions rather than real DM delivery failures. Both the auto-disable
 * streak and the completion summary exclude them from delivery-failure counts.
 */
export const NON_DELIVERY_ERROR_CODES = ['opted_out', SUPERSEDED_ERROR_CODE] as const;

export interface PendingRecipientRow {
  id: string;
  userId: string;
  user: { discordId: string };
}

/**
 * Prisma filter matching only delivery rows whose user has no delivery row on
 * any release created strictly after `releaseCreatedAt`.
 */
export function notSupersededDeliveryFilter(
  releaseCreatedAt: Date
): Prisma.ReleaseDeliveryLogWhereInput {
  return {
    user: {
      releaseDeliveries: {
        none: {
          release: { createdAt: { gt: releaseCreatedAt } },
        },
      },
    },
  };
}

export interface ReopenSupersededSafeOptions {
  /** Which release announcements to inspect (queried newest first). */
  candidateWhere: Prisma.ReleaseAnnouncementWhereInput;
  /** Which delivery rows on a candidate release qualify before supersession filtering. */
  owed: Prisma.ReleaseDeliveryLogWhereInput;
  /** Update payload applied to eligible (owed and unsuperseded) rows. */
  rowUpdateData: Prisma.ReleaseDeliveryLogUpdateManyMutationInput;
  /** Maximum number of candidate releases to consider in one run. */
  take: number;
}

export interface ReopenSummary {
  announcementsReopened: number;
  rowsReopened: number;
}

/**
 * Re-open eligible delivery rows per candidate release while skipping any row
 * whose user already has a delivery row for a newer release.
 *
 * Updates each announcement BEFORE its rows (crash-ordering): a crash between
 * the writes leaves an incomplete announcement with no pending rows (which the
 * wedge sweep stamps and the next run re-opens), whereas the reverse order
 * would strand pending rows under a completed announcement.
 */
export async function reopenSupersededSafeDeliveries(
  prisma: PrismaClient,
  options: ReopenSupersededSafeOptions
): Promise<ReopenSummary> {
  const candidates = await prisma.releaseAnnouncement.findMany({
    where: options.candidateWhere,
    select: { id: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: options.take,
  });

  let announcementsReopened = 0;
  let rowsReopened = 0;
  for (const candidate of candidates) {
    const eligible: Prisma.ReleaseDeliveryLogWhereInput = {
      ...options.owed,
      ...notSupersededDeliveryFilter(candidate.createdAt),
    };
    const announcements = await prisma.releaseAnnouncement.updateMany({
      where: { id: candidate.id, completedAt: { not: null }, deliveries: { some: eligible } },
      data: { completedAt: null },
    });
    const rows = await prisma.releaseDeliveryLog.updateMany({
      where: { releaseId: candidate.id, ...eligible },
      data: options.rowUpdateData,
    });
    announcementsReopened += announcements.count;
    rowsReopened += rows.count;
  }

  return { announcementsReopened, rowsReopened };
}

/**
 * Partition pending rows into unsuperseded recipients and rows to terminalize
 * because a newer release already has a delivery row for that user. Superseded
 * rows are terminalized (with a pending-only guard) rather than skipped so the
 * announcement can still complete.
 */
export async function terminalizeSupersededRows(
  prisma: PrismaClient,
  releaseCreatedAt: Date,
  pendingRows: PendingRecipientRow[]
): Promise<{ stillEligible: PendingRecipientRow[]; supersededCount: number }> {
  if (pendingRows.length === 0) {
    return { stillEligible: [], supersededCount: 0 };
  }
  const userIds = pendingRows.map(row => row.userId);
  const newerRows = await prisma.releaseDeliveryLog.findMany({
    where: {
      userId: { in: userIds },
      release: { createdAt: { gt: releaseCreatedAt } },
    },
    select: { userId: true },
    distinct: ['userId'],
    take: userIds.length,
  });
  const supersededUsers = new Set(newerRows.map(row => row.userId));
  const stillEligible = pendingRows.filter(row => !supersededUsers.has(row.userId));
  const supersededRowIds = pendingRows
    .filter(row => supersededUsers.has(row.userId))
    .map(row => row.id);
  if (supersededRowIds.length === 0) {
    return { stillEligible, supersededCount: 0 };
  }
  // Report the update's real count: a live worker may have transitioned a row
  // between the SELECT above and this UPDATE, in which case the pending guard
  // leaves it alone.
  const terminalized = await prisma.releaseDeliveryLog.updateMany({
    where: { id: { in: supersededRowIds }, status: 'pending' },
    data: {
      status: 'failed_permanent',
      errorCode: SUPERSEDED_ERROR_CODE,
      attemptedAt: new Date(),
    },
  });
  return { stillEligible, supersededCount: terminalized.count };
}
