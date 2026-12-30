/**
 * BullMQ Queue Setup
 *
 * Configures the Redis-based job queue for AI generation requests.
 */

import { Queue, QueueEvents, FlowProducer, type QueueOptions } from 'bullmq';
import { getConfig } from '@tzurot/common-types/config/config';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
  FACT_EXTRACTION_QUEUE_NAME,
  FACT_EXTRACTION_RETENTION,
  QUEUE_CONFIG,
  RELEASE_BROADCAST_QUEUE_NAME,
  RETENTION_NOTIFY_QUEUE_NAME,
  CATALOG_DRIFT_ALERT_QUEUE_NAME,
  OWNER_CHANNEL_DELETE_QUEUE_NAME,
} from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { parseRedisUrl, createBullMQRedisConfig } from '@tzurot/common-types/utils/redis';

const logger = createLogger('Queue');
const config = getConfig();

// Get Redis connection config from environment
if (config.REDIS_URL === undefined || config.REDIS_URL.length === 0) {
  throw new Error('REDIS_URL environment variable is required');
}

const parsedUrl = parseRedisUrl(config.REDIS_URL);

const redisConfig = createBullMQRedisConfig({
  host: parsedUrl.host,
  port: parsedUrl.port,
  password: parsedUrl.password,
  username: parsedUrl.username,
  db: parsedUrl.db,
  // family: default (6) comes from the shared resolver — Railway's IPv6
  // private network; REDIS_IP_FAMILY overrides for IPv4-only dev hosts.
});

logger.info(
  {
    host: redisConfig.host,
    port: redisConfig.port,
    hasPassword: redisConfig.password !== undefined,
    connectTimeout: redisConfig.connectTimeout,
    commandTimeout: redisConfig.commandTimeout,
  },
  'Redis config:'
);

// Queue name
const QUEUE_NAME = config.QUEUE_NAME;

// Create the AI requests queue
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across all route handlers to ensure consistent job processing. Creating multiple instances would cause jobs to be processed multiple times or missed entirely.
export const aiQueue = new Queue(QUEUE_NAME, {
  connection: redisConfig,
  defaultJobOptions: {
    attempts: 3, // Retry failed jobs up to 3 times
    backoff: {
      type: 'exponential',
      delay: TIMEOUTS.QUEUE_RETRY_DELAY,
    },
    removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
    removeOnFail: AI_REPLY_FAILED_RETENTION,
  },
});

// Shared options factory for gateway-fed auxiliary queues (returns a fresh
// object per Queue instance so none share mutable options state).
function createStandardQueueOptions(): QueueOptions {
  return {
    connection: redisConfig,
    defaultJobOptions: {
      attempts: 3,
      backoff: {
        type: 'exponential' as const,
        delay: TIMEOUTS.QUEUE_RETRY_DELAY,
      },
      removeOnComplete: { count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT },
      removeOnFail: { count: QUEUE_CONFIG.FAILED_HISTORY_LIMIT },
    },
  };
}

// Release-broadcast DM queue — produced here, consumed by bot-client's DM
// worker. Separate from the AI queue so a blast never competes with
// user-facing generation.
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across route handlers; multiple instances against one queue name would fragment job bookkeeping.
export const releaseBroadcastQueue = new Queue(
  RELEASE_BROADCAST_QUEUE_NAME,
  createStandardQueueOptions()
);

// Retention warning-DM queue (Phase 3) — produced here, consumed by
// bot-client's notify worker. Deliberately its own queue: the release
// queue's at-least-once bound depends on staying single-purpose.
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across route handlers; multiple instances against one queue name would fragment job bookkeeping.
export const retentionNotifyQueue = new Queue(
  RETENTION_NOTIFY_QUEUE_NAME,
  createStandardQueueOptions()
);

// Catalog-drift owner-alert queue — produced here (CatalogDriftChecker, one
// batched job per catalog-refresh cycle with newly-detected drift), consumed
// by bot-client's owner-alert worker.
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across all producers; multiple instances against one queue name would fragment job bookkeeping.
export const catalogDriftAlertQueue = new Queue(
  CATALOG_DRIFT_ALERT_QUEUE_NAME,
  createStandardQueueOptions()
);

// Owner-channel message delete queue — produced here (account deletion and
// the internal feedback-retention trigger), consumed by bot-client's
// owner-channel-delete worker.
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across all producers; multiple instances against one queue name would fragment job bookkeeping.
export const ownerChannelDeleteQueue = new Queue(
  OWNER_CHANNEL_DELETE_QUEUE_NAME,
  createStandardQueueOptions()
);

// Fact-extraction queue — produced by ai-worker (live batching) and
// api-gateway (user-edit re-extraction), consumed by ai-worker.
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: BullMQ Queue must be shared across route handlers; multiple instances against one queue name would fragment job bookkeeping.
export const factExtractionQueue = new Queue(FACT_EXTRACTION_QUEUE_NAME, {
  connection: redisConfig,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
    removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
    removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
  },
});

// Create flow producer for job dependencies
// FlowProducer allows creating parent-child job relationships where parent waits for children
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: FlowProducer must be shared to maintain job dependency relationships. Multiple instances would break parent-child job tracking.
export const flowProducer = new FlowProducer({
  connection: redisConfig,
});

// Create queue events listener
// eslint-disable-next-line @tzurot/no-singleton-export -- Intentional: QueueEvents listener must be shared to avoid duplicate event handling. Multiple instances would cause events to fire multiple times.
export const queueEvents = new QueueEvents(QUEUE_NAME, {
  connection: redisConfig,
});

// Event handlers
queueEvents.on('completed', ({ jobId }) => {
  logger.info({ jobId }, 'Job completed');
});

queueEvents.on('failed', ({ jobId, failedReason }) => {
  logger.error({ failedReason }, `Job ${jobId} failed:`);
});

queueEvents.on('error', error => {
  logger.error({ err: error }, 'Queue error');
});

// Graceful shutdown
export async function closeQueue(): Promise<void> {
  logger.info('Closing queue connections...');
  await queueEvents.close();
  await flowProducer.close();
  await releaseBroadcastQueue.close();
  await retentionNotifyQueue.close();
  await catalogDriftAlertQueue.close();
  await ownerChannelDeleteQueue.close();
  await factExtractionQueue.close();
  await aiQueue.close();
  logger.info('Queue connections closed');
}

// Health check
export async function checkQueueHealth(): Promise<boolean> {
  try {
    const client = await aiQueue.getBackend().client;
    // BullMQ 6 exposes the underlying ioredis client on RedisQueueBackend as
    // IRedisClient, whose type omits `ping()`; narrow to the structural shape
    // we need.
    await (client as unknown as { ping(): Promise<string> }).ping();
    return true;
  } catch (error) {
    logger.error({ err: error }, 'Health check failed');
    return false;
  }
}
