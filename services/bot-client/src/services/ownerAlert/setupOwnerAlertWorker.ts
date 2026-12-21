/**
 * Owner-alert worker — bot-client's BullMQ consumer for the generic
 * owner-alert queue. Any service can enqueue one validated alert (title,
 * description, a few name/value fields); this worker renders it as ONE
 * owner-channel embed.
 *
 * Delivery discipline matches the catalog-drift worker (shared plumbing in
 * `ownerChannelAlertWorker.ts`): a malformed payload is skipped (it can never
 * succeed on retry), a failed post throws when FEEDBACK_CHANNEL_ID is set so
 * the queue retries, and an unset channel stays a silent no-op.
 */

import type { Worker, Job } from 'bullmq';
import { EmbedBuilder, escapeMarkdown, type Client } from 'discord.js';
import { DISCORD_COLORS } from '@tzurot/common-types/constants/discord';
import { OWNER_ALERT_QUEUE_NAME } from '@tzurot/common-types/constants/queue';
import { ownerAlertJobDataSchema, type OwnerAlertJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  buildOwnerChannelAlertWorker,
  postOwnerChannelEmbedOrThrow,
} from '../ownerChannelAlertWorker.js';

const logger = createLogger('OwnerAlertWorker');

/** Discord embed title cap. */
const MAX_TITLE_LENGTH = 256;
/** Discord embed description cap. */
const MAX_DESCRIPTION_LENGTH = 4096;
/** Discord embed field-name cap — discord.js throws at build time over it. */
const MAX_FIELD_NAME_LENGTH = 256;
/** Discord embed field-value cap — same build-time validation as the name cap. */
const MAX_FIELD_VALUE_LENGTH = 1024;

/** One embed per alert; every text is escaped and clamped to Discord's caps. Exported for seam tests. */
export function buildOwnerAlertEmbed(
  data: Pick<OwnerAlertJobData, 'title' | 'description' | 'fields'>
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setTitle(`⚠️ ${escapeMarkdown(data.title)}`.slice(0, MAX_TITLE_LENGTH))
    .setColor(DISCORD_COLORS.WARNING)
    .setDescription(escapeMarkdown(data.description).slice(0, MAX_DESCRIPTION_LENGTH))
    .setTimestamp();
  for (const field of data.fields) {
    embed.addFields({
      name: escapeMarkdown(field.name).slice(0, MAX_FIELD_NAME_LENGTH),
      value: escapeMarkdown(field.value).slice(0, MAX_FIELD_VALUE_LENGTH),
      inline: false,
    });
  }
  return embed;
}

export interface OwnerAlertWorkerDeps {
  client: Client;
}

/** The processor body — exported for direct seam-testing without a real queue. */
export function createOwnerAlertProcessor(deps: OwnerAlertWorkerDeps) {
  return async (job: Job): Promise<{ posted: boolean; alertKey: string | null }> => {
    const parsed = ownerAlertJobDataSchema.safeParse(job.data);
    if (!parsed.success) {
      // Fail-to-skip: a malformed payload can never succeed on retry.
      logger.error(
        { jobId: job.id, issueCount: parsed.error.issues.length },
        'Invalid owner alert payload'
      );
      return { posted: false, alertKey: null };
    }
    const posted = await postOwnerChannelEmbedOrThrow(
      deps.client,
      buildOwnerAlertEmbed(parsed.data),
      'Owner alert'
    );
    logger.info({ jobId: job.id, alertKey: parsed.data.alertKey, posted }, 'Owner alert processed');
    return { posted, alertKey: parsed.data.alertKey };
  };
}

/**
 * Constructs the worker NOT running (`autorun: false`); the caller starts it
 * via `startWorkersOnClientReady` and owns close().
 */
export function setupOwnerAlertWorker(deps: OwnerAlertWorkerDeps): Worker {
  return buildOwnerChannelAlertWorker({
    queueName: OWNER_ALERT_QUEUE_NAME,
    label: 'Owner alert',
    processor: createOwnerAlertProcessor(deps),
  });
}
