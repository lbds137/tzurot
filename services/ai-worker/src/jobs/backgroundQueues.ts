/**
 * Background-queue assembly wrapper (fact extraction, memory-archive
 * summarizer, owner-alert publisher).
 *
 * Extracted out of `index.ts` to stay under the `max-lines` limit. It owns
 * the `setup*` calls, the owner-alert queue and publisher, and the dispose
 * ordering.
 */

import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { BullMQRedisConfig } from '@tzurot/common-types/utils/redis';
import type { LocalEmbeddingService } from '@tzurot/embeddings';
import { Queue } from 'bullmq';
import { OWNER_ALERT_QUEUE_NAME, QUEUE_CONFIG } from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { setupFactExtraction, type FactExtractionAssembly } from './factExtractionSetup.js';
import { setupArchiveSummary, type ArchiveSummaryAssembly } from './archiveSummarySetup.js';
import { createOwnerAlertPublisher, type OwnerAlertPublisher } from './ownerAlertPublisher.js';

export interface OwnerAlertAssembly {
  queue: Queue;
  publisher: OwnerAlertPublisher;
}

export interface BackgroundQueues {
  factExtraction: FactExtractionAssembly | undefined;
  archiveSummary: ArchiveSummaryAssembly;
  ownerAlerts: OwnerAlertAssembly;
}

/**
 * Producer side of the owner-alert queue (consumed by bot-client). Same
 * defaultJobOptions as the gateway-fed sibling queues: options are
 * per-Queue-instance, so this block repeats rather than inherits.
 */
function setupOwnerAlerts(
  cacheRedis: Redis,
  bullmqConnection: BullMQRedisConfig
): OwnerAlertAssembly {
  const queue = new Queue(OWNER_ALERT_QUEUE_NAME, {
    connection: bullmqConnection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: 'exponential', delay: TIMEOUTS.QUEUE_RETRY_DELAY },
      removeOnComplete: { count: QUEUE_CONFIG.COMPLETED_HISTORY_LIMIT },
      removeOnFail: { count: QUEUE_CONFIG.FAILED_HISTORY_LIMIT },
    },
  });
  return { queue, publisher: createOwnerAlertPublisher({ redis: cacheRedis, queue }) };
}

export function setupBackgroundQueues(
  prisma: PrismaClient,
  cacheRedis: Redis,
  bullmqConnection: BullMQRedisConfig,
  embeddingService: LocalEmbeddingService | undefined
): BackgroundQueues {
  const factExtraction = setupFactExtraction(
    prisma,
    cacheRedis,
    bullmqConnection,
    embeddingService
  );
  const archiveSummary = setupArchiveSummary(prisma, cacheRedis, bullmqConnection);
  const ownerAlerts = setupOwnerAlerts(cacheRedis, bullmqConnection);
  return { factExtraction, archiveSummary, ownerAlerts };
}

export async function disposeBackgroundQueues(queues: BackgroundQueues): Promise<void> {
  if (queues.factExtraction !== undefined) {
    await queues.factExtraction.worker.close();
    await queues.factExtraction.queue.close();
  }
  await queues.archiveSummary.worker.close();
  await queues.archiveSummary.queue.close();
  await queues.ownerAlerts.queue.close();
}
