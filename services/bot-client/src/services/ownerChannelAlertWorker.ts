/**
 * Shared plumbing for bot-client's owner-channel alert workers (catalog drift,
 * generic owner alerts): the not-yet-running BullMQ worker with its failure
 * logging, and the post-or-throw delivery rule.
 *
 * Delivery discipline: a failed post when FEEDBACK_CHANNEL_ID is configured
 * throws so the queue retries, while an unset channel stays a silent no-op
 * (`postOwnerChannelEmbed` degrades on its own).
 */

import { Worker, type Job } from 'bullmq';
import type { Client, EmbedBuilder } from 'discord.js';
import { getConfig } from '@tzurot/common-types/config/config';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { parseRedisUrl, createBullMQRedisConfig } from '@tzurot/common-types/utils/redis';
import { postOwnerChannelEmbed } from '../utils/ownerChannel.js';

const logger = createLogger('OwnerChannelAlertWorker');

export interface OwnerChannelAlertWorkerConfig {
  /** BullMQ queue this worker consumes. */
  queueName: string;
  /** Human label used as the prefix of every log line (e.g. "Catalog drift alert"). */
  label: string;
  /** Job processor; owns payload validation and embed construction. */
  processor: (job: Job) => Promise<unknown>;
}

/** Post the embed to the owner channel; throws when the post fails and a channel is configured. */
export async function postOwnerChannelEmbedOrThrow(
  client: Client,
  embed: EmbedBuilder,
  label: string
): Promise<boolean> {
  const posted = await postOwnerChannelEmbed(client, embed);
  if (!posted && getConfig().FEEDBACK_CHANNEL_ID !== undefined) {
    throw new Error(`${label} post failed`);
  }
  return posted;
}

/**
 * Constructs the worker NOT running (`autorun: false`); the caller starts it
 * via `startWorkersOnClientReady` and owns close().
 */
export function buildOwnerChannelAlertWorker(config: OwnerChannelAlertWorkerConfig): Worker {
  const { queueName, label, processor } = config;
  const envConfig = getConfig();
  if (envConfig.REDIS_URL === undefined || envConfig.REDIS_URL.length === 0) {
    throw new Error('REDIS_URL environment variable is required');
  }
  const connection = createBullMQRedisConfig(parseRedisUrl(envConfig.REDIS_URL));

  const worker = new Worker(queueName, processor, {
    connection,
    // One embed per job — nothing here benefits from concurrency.
    concurrency: 1,
    lockDuration: TIMEOUTS.WORKER_LOCK_DURATION,
    // One stall-recovery re-run; a duplicate embed is the accepted
    // at-least-once cost, same trade as the retention worker.
    maxStalledCount: 1,
    // The worker is started by the ready gate once the Discord client is
    // ready; autorunning at construction would post with a token-less
    // client during boot.
    autorun: false,
  });

  worker.on('failed', (job, err) => {
    if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      logger.error(
        { jobId: job.id, attemptsMade: job.attemptsMade, err },
        `${label} dropped after final attempt`
      );
      return;
    }
    logger.warn({ jobId: job?.id, err }, `${label} failed (BullMQ will retry)`);
  });
  worker.on('stalled', (jobId: string) => {
    logger.warn({ jobId }, `${label} stalled (owning process died) — re-queued`);
  });
  worker.on('error', err => {
    logger.error({ err }, `${label} worker error`);
  });

  return worker;
}
