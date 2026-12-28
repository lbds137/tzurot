/**
 * Release-broadcast recipient resolution + enqueue orchestration.
 *
 * Owns the level→threshold eligibility mapping and the announcement /
 * delivery-log bookkeeping the DM worker's ledger depends on. Every blast
 * trigger (/admin/broadcast, the release webhook, the reconcile sweep)
 * funnels through the same functions so idempotency lives in exactly one
 * place.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  NotifyLevelSchema,
  type NotifyLevelValue,
} from '@tzurot/common-types/schemas/api/notifications';
import type { Queue } from 'bullmq';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  generateReleaseAnnouncementUuid,
  generateReleaseDeliveryLogUuid,
} from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getOutboundDmAllowlist } from '@tzurot/common-types/utils/outboundDmAllowlist';
import type { BroadcastCompletionSummary } from '@tzurot/common-types/schemas/api/broadcast';
import { addValidatedJob } from '../utils/validatedQueue.js';
import { isPrismaUniqueConstraintError } from '@tzurot/common-types/utils/prismaErrors';
import { NON_DELIVERY_ERROR_CODES } from './releaseSupersession.js';

const logger = createLogger('ReleaseBroadcast');

/** Page size for the eligible-recipient sweep (cursor-paginated, never clips). */
const RECIPIENT_PAGE_SIZE = 500;

/** Max recipients per DM batch job (mirrors the job schema's cap). */
export const BROADCAST_BATCH_SIZE = 50;

/**
 * Users notified for a release of weight `level`: everyone whose threshold
 * sits at the release's weight or further down the declaration order (a
 * `patch`-threshold user accepts everything; a `major`-threshold user only
 * the heaviest). Declaration order (major < minor < patch) is load-bearing —
 * see the NotifyLevel schema doc.
 */
export function eligibleThresholds(level: NotifyLevelValue): NotifyLevelValue[] {
  // NotifyLevelSchema.options carries the declaration order (major < minor <
  // patch) — single source, no second hand-maintained copy of the ordering.
  const ordered: readonly NotifyLevelValue[] = NotifyLevelSchema.options;
  return ordered.slice(ordered.indexOf(level));
}

export interface EligibleRecipient {
  userId: string;
  discordUserId: string;
  username: string;
}

/**
 * Cursor-paginated sweep over every opted-in user at or above the level's
 * threshold. Bounded per page (03-database take rule) but never clips the
 * total — a broadcast must reach the whole eligible set.
 *
 * `notifyOptedInAt: { not: null }` is the blast-radius gate: a `users` row
 * means "the bot has SEEN this person" (extended-context participants get a
 * provisioned row + default persona), NOT "used it". Only a deliberate
 * interaction stamps notifyOptedInAt, so passive bystanders are excluded even
 * though their row defaults to notifyEnabled=true.
 */
export async function resolveEligibleRecipients(
  prisma: PrismaClient,
  level: NotifyLevelValue
): Promise<EligibleRecipient[]> {
  const thresholds = eligibleThresholds(level);
  // Outbound gate at the SOURCE: dev's db-synced user table is prod-shaped
  // (a dev dry-run once resolved all 268 prod users). With the allowlist
  // set, eligibility itself narrows — no ledger rows, batches, or DM
  // attempts ever exist for out-of-scope users. Unset (prod) = everyone.
  const allowlist = getOutboundDmAllowlist();
  const recipients: EligibleRecipient[] = [];
  let cursor: string | undefined;

  for (;;) {
    const page = await prisma.user.findMany({
      where: {
        notifyEnabled: true,
        notifyOptedInAt: { not: null },
        notifyLevel: { in: thresholds },
        ...(allowlist !== null ? { discordId: { in: [...allowlist] } } : {}),
      },
      select: { id: true, discordId: true, username: true },
      orderBy: { id: 'asc' },
      take: RECIPIENT_PAGE_SIZE,
      ...(cursor !== undefined ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    for (const user of page) {
      recipients.push({ userId: user.id, discordUserId: user.discordId, username: user.username });
    }
    if (page.length < RECIPIENT_PAGE_SIZE) {
      return recipients;
    }
    cursor = page[page.length - 1].id;
  }
}

export interface EnqueueBroadcastOptions {
  version: string;
  level: NotifyLevelValue;
  body: string;
  githubReleaseId?: string;
}

export type EnqueueBroadcastResult =
  | { ok: true; releaseId: string; recipients: number; batches: number }
  | { ok: false; reason: 'already-announced' };

/**
 * Each recipient's most recent prior release DM still standing (sent, not
 * yet deleted) from a release created strictly before `releaseCreatedAt`. The
 * DM worker deletes it before sending the new one, so a user's DM channel
 * holds at most one release note and an older release never deletes a newer
 * release's note. One batched query — newest-first scan, first row per user
 * wins. Exported for the incomplete-broadcast sweep, which rebuilds batches
 * from ledger rows and must preserve the same one-standing-DM invariant on
 * retries.
 */
export async function resolvePreviousDms(
  prisma: PrismaClient,
  releaseId: string,
  releaseCreatedAt: Date,
  userIds: string[]
): Promise<Map<string, { deliveryLogId: string; messageId: string }>> {
  if (userIds.length === 0) {
    return new Map();
  }
  const rows = await prisma.releaseDeliveryLog.findMany({
    where: {
      userId: { in: userIds },
      releaseId: { not: releaseId },
      release: { createdAt: { lt: releaseCreatedAt } },
      sentMessageId: { not: null },
      messageDeletedAt: null,
    },
    select: { id: true, userId: true, sentMessageId: true },
    orderBy: { attemptedAt: 'desc' },
    // Newest row per user — distinct guards the take against a user with
    // several standing DMs (a previously failed delete) starving the rest.
    distinct: ['userId'],
    take: userIds.length,
  });

  const byUser = new Map<string, { deliveryLogId: string; messageId: string }>();
  for (const row of rows) {
    if (row.sentMessageId !== null) {
      byUser.set(row.userId, { deliveryLogId: row.id, messageId: row.sentMessageId });
    }
  }
  return byUser;
}

/**
 * Create the announcement + pending delivery-log rows and enqueue the DM
 * batches. Idempotent end-to-end: the unique version rejects a re-announce,
 * delivery-log ids are deterministic (skipDuplicates), and batch jobIds are
 * deterministic (BullMQ dedups same-id jobs).
 */
export async function enqueueBroadcast(
  prisma: PrismaClient,
  queue: Queue,
  options: EnqueueBroadcastOptions
): Promise<EnqueueBroadcastResult> {
  const { version, level, body } = options;
  const releaseId = generateReleaseAnnouncementUuid(version);

  const existing = await prisma.releaseAnnouncement.findUnique({
    where: { version },
    select: { id: true },
  });
  if (existing !== null) {
    return { ok: false, reason: 'already-announced' };
  }

  const recipients = await resolveEligibleRecipients(prisma, level);

  const createdAt = new Date();
  try {
    await prisma.releaseAnnouncement.create({
      data: {
        id: releaseId,
        version,
        level,
        githubReleaseId: options.githubReleaseId ?? 'adhoc',
        body,
        createdAt,
        // Nothing to deliver: the blast is complete at birth.
        ...(recipients.length === 0 ? { completedAt: createdAt } : {}),
      },
    });
  } catch (error) {
    // Two concurrent calls with the same version can both pass the findUnique
    // pre-check; the unique constraint is the real double-send protection, so
    // its violation resolves to the same friendly outcome as the pre-check.
    if (isPrismaUniqueConstraintError(error)) {
      return { ok: false, reason: 'already-announced' };
    }
    throw error;
  }

  if (recipients.length === 0) {
    logger.info({ version, level }, 'Broadcast created with zero eligible recipients');
    return { ok: true, releaseId, recipients: 0, batches: 0 };
  }

  await prisma.releaseDeliveryLog.createMany({
    data: recipients.map(recipient => ({
      id: generateReleaseDeliveryLogUuid(releaseId, recipient.userId),
      releaseId,
      userId: recipient.userId,
    })),
    skipDuplicates: true,
  });

  const previousDms = await resolvePreviousDms(
    prisma,
    releaseId,
    createdAt,
    recipients.map(recipient => recipient.userId)
  );

  let batches = 0;
  for (let start = 0; start < recipients.length; start += BROADCAST_BATCH_SIZE) {
    const slice = recipients.slice(start, start + BROADCAST_BATCH_SIZE);
    await addValidatedJob(
      queue,
      JobType.ReleaseBroadcastDm,
      {
        // Colons are fine HERE: requestId is payload data (logging correlation),
        // never a BullMQ custom id — only the jobId below must be colon-free.
        requestId: `${releaseId}:${batches}`,
        jobType: JobType.ReleaseBroadcastDm,
        responseDestination: { type: 'api' },
        releaseId,
        version,
        body,
        recipients: slice.map(recipient => ({
          deliveryLogId: generateReleaseDeliveryLogUuid(releaseId, recipient.userId),
          userId: recipient.userId,
          discordUserId: recipient.discordUserId,
          ...(previousDms.has(recipient.userId)
            ? { previousDm: previousDms.get(recipient.userId) }
            : {}),
        })),
      },
      // Dash-delimited: BullMQ bans ':' in custom ids (this exact 2-colon shape
      // rode a legacy compat window that BullMQ has announced removing).
      { jobId: `release-broadcast-${releaseId}-${batches}` }
    );
    batches += 1;
  }

  logger.info({ version, level, recipients: recipients.length, batches }, 'Broadcast enqueued');
  return { ok: true, releaseId, recipients: recipients.length, batches };
}

/**
 * Final tally for a completed blast — feeds the ops embed on the worker path
 * and the completion log on the resweep path (every completion route shares
 * this one computation). Grouped by (status, errorCode) so resweep
 * exclusions ('opted_out' and 'superseded') stay out of failedPermanent — that
 * number must mean "DM genuinely failed", both for the owner reading the tally
 * and because it shares vocabulary with the auto-disable streak.
 */
export async function computeCompletionSummary(
  prisma: PrismaClient,
  releaseId: string
): Promise<BroadcastCompletionSummary> {
  const [announcement, groups] = await Promise.all([
    prisma.releaseAnnouncement.findUnique({
      where: { id: releaseId },
      select: { version: true },
    }),
    prisma.releaseDeliveryLog.groupBy({
      by: ['status', 'errorCode'],
      where: { releaseId },
      _count: { _all: true },
    }),
  ]);
  const nonDeliveryCodes: readonly string[] = NON_DELIVERY_ERROR_CODES;
  const countWhere = (match: (group: (typeof groups)[number]) => boolean): number =>
    groups.filter(match).reduce((sum, group) => sum + group._count._all, 0);
  return {
    version: announcement?.version ?? 'unknown',
    sent: countWhere(group => group.status === 'sent'),
    failedPermanent: countWhere(
      group =>
        group.status === 'failed_permanent' &&
        (group.errorCode === null || !nonDeliveryCodes.includes(group.errorCode))
    ),
    failedTransient: countWhere(group => group.status === 'failed_transient'),
    failedBotLevel: countWhere(group => group.status === 'failed_bot_level'),
    optedOut: countWhere(
      group => group.status === 'failed_permanent' && group.errorCode === 'opted_out'
    ),
  };
}
