/**
 * Owner-channel delete worker — bot-client's BullMQ consumer for deleting
 * owner-channel feedback copies whose backing `user_feedback` rows were
 * deleted (account deletion or 90-day handled-feedback retention sweep).
 *
 * Failure discipline:
 *   - Malformed payload → log error & skip (cannot succeed on retry).
 *   - Unset FEEDBACK_CHANNEL_ID → silent debug no-op.
 *   - Permanent Discord API codes (10003 Unknown Channel, 50001 Missing Access,
 *     50013 Missing Permissions) or non-text channel → log warn, no retry.
 *   - Unknown Message (10008) → already gone (goal state reached).
 *   - Any other error → logged, remaining IDs still attempted, then throws so
 *     BullMQ retries the job (already-deleted IDs hit 10008 on retry).
 */

import type { Worker, Job } from 'bullmq';
import { DiscordAPIError, type Client } from 'discord.js';
import { getConfig } from '@tzurot/common-types/config/config';
import { OWNER_CHANNEL_DELETE_QUEUE_NAME } from '@tzurot/common-types/constants/queue';
import { ownerChannelDeleteJobDataSchema } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { buildOwnerChannelAlertWorker } from '../ownerChannelAlertWorker.js';

const logger = createLogger('OwnerChannelDeleteWorker');

/** Discord API "Unknown Message" — already deleted; goal state reached. */
const UNKNOWN_MESSAGE_CODE = 10008;
/** Permanent Discord API errors where retrying the same request cannot succeed. */
const PERMANENT_DISCORD_CODES = new Set<number>([10003, 50001, 50013]);

export interface OwnerChannelDeleteWorkerDeps {
  client: Client;
}

export interface OwnerChannelDeleteResult {
  deleted: number;
  alreadyGone: number;
  permanentFailed: number;
  skippedNoChannel: boolean;
}

interface DeletableMessageManager {
  delete: (messageId: string) => Promise<unknown>;
}

function getDiscordErrorCode(error: unknown): number | null {
  if (!(error instanceof DiscordAPIError)) {
    return null;
  }
  return typeof error.code === 'number' ? error.code : Number(error.code);
}

async function deleteMessagesInChannel(
  messages: DeletableMessageManager,
  channelId: string,
  messageIds: readonly string[]
): Promise<{
  deleted: number;
  alreadyGone: number;
  permanentFailed: number;
  transientFailed: number;
}> {
  let deleted = 0;
  let alreadyGone = 0;
  let permanentFailed = 0;
  let transientFailed = 0;

  for (const messageId of messageIds) {
    try {
      await messages.delete(messageId);
      deleted += 1;
    } catch (error) {
      const code = getDiscordErrorCode(error);
      if (code === UNKNOWN_MESSAGE_CODE) {
        alreadyGone += 1;
      } else if (code !== null && PERMANENT_DISCORD_CODES.has(code)) {
        logger.warn(
          { channelId, messageId, code },
          'Permanent error deleting owner-channel message'
        );
        permanentFailed += 1;
      } else {
        logger.warn(
          { channelId, messageId, err: error },
          'Transient error deleting owner-channel message'
        );
        transientFailed += 1;
      }
    }
  }

  return { deleted, alreadyGone, permanentFailed, transientFailed };
}

/** The processor body — exported for direct seam-testing without a real queue. */
export function createOwnerChannelDeleteProcessor(deps: OwnerChannelDeleteWorkerDeps) {
  return async (job: Job): Promise<OwnerChannelDeleteResult> => {
    const parsed = ownerChannelDeleteJobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      logger.error(
        { jobId: job.id, issueCount: parsed.error.issues.length },
        'Invalid owner channel delete payload'
      );
      return { deleted: 0, alreadyGone: 0, permanentFailed: 0, skippedNoChannel: false };
    }

    const channelId = getConfig().FEEDBACK_CHANNEL_ID;
    if (channelId === undefined) {
      logger.debug({ jobId: job.id }, 'FEEDBACK_CHANNEL_ID unset; skipping owner channel delete');
      return { deleted: 0, alreadyGone: 0, permanentFailed: 0, skippedNoChannel: true };
    }

    const { messageIds } = parsed.data;
    let channel: Awaited<ReturnType<Client['channels']['fetch']>>;
    try {
      channel = await deps.client.channels.fetch(channelId);
    } catch (error) {
      const code = getDiscordErrorCode(error);
      if (code !== null && PERMANENT_DISCORD_CODES.has(code)) {
        logger.warn(
          { jobId: job.id, channelId, code },
          'Permanent Discord error fetching owner channel for delete'
        );
        return {
          deleted: 0,
          alreadyGone: 0,
          permanentFailed: messageIds.length,
          skippedNoChannel: false,
        };
      }
      throw error;
    }

    if (channel === null || !channel.isTextBased() || !('messages' in channel)) {
      logger.warn({ jobId: job.id, channelId }, 'FEEDBACK_CHANNEL_ID is not a deletable channel');
      return {
        deleted: 0,
        alreadyGone: 0,
        permanentFailed: messageIds.length,
        skippedNoChannel: false,
      };
    }

    const outcome = await deleteMessagesInChannel(channel.messages, channelId, messageIds);
    if (outcome.transientFailed > 0) {
      throw new Error(
        `Owner channel delete failed transiently for ${outcome.transientFailed} message(s)`
      );
    }

    logger.info(
      {
        jobId: job.id,
        deleted: outcome.deleted,
        alreadyGone: outcome.alreadyGone,
        permanentFailed: outcome.permanentFailed,
      },
      'Owner channel delete processed'
    );
    return {
      deleted: outcome.deleted,
      alreadyGone: outcome.alreadyGone,
      permanentFailed: outcome.permanentFailed,
      skippedNoChannel: false,
    };
  };
}

/**
 * Constructs the worker NOT running (`autorun: false`); the caller starts it
 * via `startWorkersOnClientReady` and owns close().
 */
export function setupOwnerChannelDeleteWorker(deps: OwnerChannelDeleteWorkerDeps): Worker {
  return buildOwnerChannelAlertWorker({
    queueName: OWNER_CHANNEL_DELETE_QUEUE_NAME,
    label: 'Owner channel delete',
    processor: createOwnerChannelDeleteProcessor(deps),
  });
}
