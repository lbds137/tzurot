/**
 * Notifications + feedback retention (daily scheduled job).
 *
 * 90-day handled-only purge — rows leave only once the system is done with
 * them:
 * - user_feedback: only status read/archived. Untriaged rows ('new') are
 *   kept indefinitely — the owner hasn't seen them yet. Before deleting each
 *   bounded batch, non-null ownerChannelMessageId values are collected and
 *   forwarded to api-gateway to enqueue owner-channel message deletion
 *   (best-effort: a trigger failure is logged and never blocks the sweep).
 * - release_delivery_log: only settled rows. Standing-DM rows (sent, message
 *   not yet deleted) back /notifications cleanup and the next blast's
 *   delete-previous; pending rows belong to the incomplete-broadcast sweep.
 *   Purging either class would break a live behavior, so both are exempt.
 * - release_announcements: NEVER purged — the unique version row is the
 *   re-announce idempotency backbone.
 */

import { getConfig } from '@tzurot/common-types/config/config';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('cleanupNotificationsRetention');

const DAY_MS = 24 * 60 * 60 * 1000;
const FEEDBACK_BATCH_SIZE = 500;
const DELETE_TRIGGER_TIMEOUT_MS = 35_000;

export type DeleteOwnerMessagesFn = (messageIds: string[]) => Promise<boolean>;

export interface NotificationsRetentionResult {
  feedbackDeleted: number;
  feedbackMessagesQueued: number;
  feedbackMessagesQueueFailed: number;
  deliveriesDeleted: number;
}

export interface NotificationsRetentionDeps {
  deleteOwnerMessages?: DeleteOwnerMessagesFn;
}

async function defaultDeleteOwnerMessages(messageIds: string[]): Promise<boolean> {
  const config = getConfig();
  const gatewayUrl = config.GATEWAY_URL;
  const serviceSecret = config.INTERNAL_SERVICE_SECRET;
  if (
    gatewayUrl === undefined ||
    gatewayUrl.length === 0 ||
    serviceSecret === undefined ||
    serviceSecret.length === 0
  ) {
    logger.warn(
      { count: messageIds.length },
      'Owner-channel feedback delete skipped: gateway URL or service secret not configured'
    );
    return false;
  }

  try {
    const response = await fetch(`${gatewayUrl}/api/internal/feedback/delete-owner-messages`, {
      method: 'POST',
      headers: { 'X-Service-Auth': serviceSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ messageIds }),
      signal: AbortSignal.timeout(DELETE_TRIGGER_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.warn(
        { status: response.status, count: messageIds.length },
        'Owner-channel feedback delete trigger failed'
      );
      return false;
    }
    const body = (await response.json()) as { enqueued?: unknown };
    if (body.enqueued !== true) {
      logger.warn(
        { count: messageIds.length },
        'Owner-channel feedback delete not enqueued by gateway'
      );
      return false;
    }
    return true;
  } catch (error) {
    logger.warn(
      {
        count: messageIds.length,
        errorName: error instanceof Error ? error.name : 'unknown',
      },
      'Owner-channel feedback delete trigger failed'
    );
    return false;
  }
}

async function enqueueDeletedFeedbackMessages(
  batch: readonly { ownerChannelMessageId: string | null }[],
  deleteOwnerMessages: DeleteOwnerMessagesFn
): Promise<{ queued: number; failed: number }> {
  const messageIds = batch
    .map(row => row.ownerChannelMessageId)
    .filter((id): id is string => id !== null);
  if (messageIds.length === 0) {
    return { queued: 0, failed: 0 };
  }
  let queued = false;
  try {
    queued = await deleteOwnerMessages(messageIds);
  } catch (error) {
    logger.warn(
      {
        count: messageIds.length,
        errorName: error instanceof Error ? error.name : 'unknown',
      },
      'Owner-channel feedback delete callback threw'
    );
  }
  return queued
    ? { queued: messageIds.length, failed: 0 }
    : { queued: 0, failed: messageIds.length };
}

export async function cleanupNotificationsRetention(
  prisma: PrismaClient,
  deps: NotificationsRetentionDeps = {}
): Promise<NotificationsRetentionResult> {
  const deleteOwnerMessages = deps.deleteOwnerMessages ?? defaultDeleteOwnerMessages;
  const feedbackCutoff = new Date(
    Date.now() - CLEANUP_DEFAULTS.DAYS_TO_KEEP_HANDLED_FEEDBACK * DAY_MS
  );
  const deliveriesCutoff = new Date(
    Date.now() - CLEANUP_DEFAULTS.DAYS_TO_KEEP_SETTLED_DELIVERIES * DAY_MS
  );

  let feedbackDeleted = 0;
  let feedbackMessagesQueued = 0;
  let feedbackMessagesQueueFailed = 0;

  for (;;) {
    const batch = await prisma.userFeedback.findMany({
      where: {
        status: { in: ['read', 'archived'] },
        createdAt: { lt: feedbackCutoff },
      },
      select: { id: true, ownerChannelMessageId: true },
      orderBy: { id: 'asc' },
      take: FEEDBACK_BATCH_SIZE,
    });
    if (batch.length === 0) {
      break;
    }

    const deleted = await prisma.userFeedback.deleteMany({
      where: { id: { in: batch.map(row => row.id) } },
    });
    feedbackDeleted += deleted.count;

    const messageResult = await enqueueDeletedFeedbackMessages(batch, deleteOwnerMessages);
    feedbackMessagesQueued += messageResult.queued;
    feedbackMessagesQueueFailed += messageResult.failed;

    if (batch.length < FEEDBACK_BATCH_SIZE) {
      break;
    }
  }

  const deliveries = await prisma.releaseDeliveryLog.deleteMany({
    where: {
      createdAt: { lt: deliveriesCutoff },
      // Settled only: pending rows are the incomplete-broadcast sweep's to
      // resolve, and a sent-but-undeleted row is the user's standing DM.
      status: { not: 'pending' },
      NOT: { sentMessageId: { not: null }, messageDeletedAt: null },
    },
  });

  if (feedbackDeleted > 0 || deliveries.count > 0) {
    logger.info(
      {
        feedbackDeleted,
        feedbackMessagesQueued,
        feedbackMessagesQueueFailed,
        deliveriesDeleted: deliveries.count,
      },
      'Purged aged notification/feedback rows'
    );
  }

  return {
    feedbackDeleted,
    feedbackMessagesQueued,
    feedbackMessagesQueueFailed,
    deliveriesDeleted: deliveries.count,
  };
}
