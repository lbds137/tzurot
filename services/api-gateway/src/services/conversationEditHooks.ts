/**
 * Shared memory-edit and fact-re-extraction hooks for `@tzurot/conversation-history`
 * flows (`ConversationSyncService` and `AccountDeletionService`).
 *
 * Centralizes the allowlisted `memories.content` writer and BullMQ
 * `FactExtraction` enqueue logic so both live edit/delete sync and
 * account-deletion quote stripping rewrite memories and trigger fact
 * re-extraction identically. Pinned in `conversationEditHooks.test.ts`.
 */

import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { type FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type ConversationSyncEditHooks } from '@tzurot/conversation-history';
import { addValidatedJob } from '../utils/validatedQueue.js';
import { writeMemoryContentIfUnlocked } from '../routes/user/memorySingle.js';

const logger = createLogger('conversation-edit-hooks');

/**
 * Build edit hooks for conversation-history mutations that rewrite unlocked
 * memories (`writeMemoryContentIfUnlocked` with `clearFactsExtractedAt: true`)
 * and enqueue fact re-extraction when enabled and configured.
 */
export function buildConversationSyncEditHooks(
  prisma: PrismaClient,
  factExtractionQueue?: Queue
): ConversationSyncEditHooks {
  return {
    writeMemoryContent: (memoryId, content) =>
      writeMemoryContentIfUnlocked(prisma, memoryId, content, { clearFactsExtractedAt: true }),
    enqueueFactExtraction: async ({ channelId, personalityId, sourceMemoryIds }) => {
      if (sourceMemoryIds.length === 0) {
        return;
      }
      if (factExtractionQueue === undefined) {
        logger.debug(
          { channelId, personalityId, memoryCount: sourceMemoryIds.length },
          'Skipping fact re-extraction enqueue: factExtractionQueue not configured'
        );
        return;
      }
      if (!getSystemSetting('extractionEnabled')) {
        logger.debug(
          { channelId, personalityId, memoryCount: sourceMemoryIds.length },
          'Skipping fact re-extraction enqueue: extractionEnabled is false'
        );
        return;
      }
      const jobId = `fact-extract-edit-${randomUUID()}`;
      const jobData: FactExtractionJobData = {
        requestId: jobId,
        jobType: JobType.FactExtraction,
        responseDestination: { type: 'api' },
        version: 1,
        channelId,
        personalityId,
        sourceMemoryIds,
        windowStart: sourceMemoryIds[0],
      };
      await addValidatedJob(factExtractionQueue, JobType.FactExtraction, jobData, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
        removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
      });
    },
  };
}
