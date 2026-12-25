/**
 * POST /api/internal/conversation/sync
 *
 * Opportunistic edit/delete sync. bot-client ships the Discord snapshot it
 * fetched for a channel+personality; the gateway runs the diff against DB
 * state and applies the writes (content updates, soft-deletes).
 *
 * The algorithm lives in ConversationSyncService.runSync
 * (@tzurot/conversation-history); this endpoint is its only caller.
 * Idempotent: re-posting an already-applied snapshot finds zero work, so
 * at-least-once delivery of the same snapshot is harmless.
 *
 * **Authentication**: `X-Service-Auth` enforcement happens upstream via the
 * global `requireServiceAuth()` on `/internal/*` in api-gateway's index.
 */

import { randomUUID } from 'node:crypto';
import { type Response, type RequestHandler } from 'express';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import {
  ConversationSyncRequestSchema,
  ConversationSyncResponseSchema,
  type ConversationSyncResponse,
} from '@tzurot/common-types/schemas/api/internal';
import { lookupPluralKitMessage } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { getSystemSetting } from '@tzurot/common-types/services/SystemSettingsService';
import { type FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  ConversationSyncService,
  type ConversationSyncEditHooks,
} from '@tzurot/conversation-history';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { sendContractSuccess } from '../../utils/responseHelpers.js';
import { addValidatedJob } from '../../utils/validatedQueue.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import type { RouteDeps } from '../routeDeps.js';
import { writeMemoryContent } from '../user/memorySingle.js';

const logger = createLogger('internal-conversation-sync');

function buildConversationSyncEditHooks(deps: RouteDeps): ConversationSyncEditHooks {
  return {
    writeMemoryContent: async (memoryId, content) => {
      await writeMemoryContent(deps.prisma, memoryId, content, { clearFactsExtractedAt: true });
    },
    enqueueFactExtraction: async ({ channelId, personalityId, sourceMemoryIds }) => {
      if (sourceMemoryIds.length === 0) {
        return;
      }
      if (deps.factExtractionQueue === undefined) {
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
      await addValidatedJob(deps.factExtractionQueue, JobType.FactExtraction, jobData, {
        jobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
        removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
      });
    },
  };
}

/** POST /api/internal/conversation/sync — apply edit/delete sync from a Discord snapshot. */
export const handleSyncConversation = (deps: RouteDeps): RequestHandler => {
  const editHooks = buildConversationSyncEditHooks(deps);
  // One service for the route's lifetime: it remembers settled lookups between requests.
  const syncService = new ConversationSyncService(deps.prisma, lookupPluralKitMessage, editHooks);

  return asyncHandler(async (req, res: Response) => {
    const parseResult = ConversationSyncRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }
    const { channelId, personalityId, observedMessages, observedBefore } = parseResult.data;

    // runSync logs nonzero results itself ('Opportunistic sync completed',
    // with channelId + personalityId) — no handler-side log needed.
    const result = await syncService.runSync(
      channelId,
      personalityId,
      observedMessages.map(m => ({
        id: m.discordMessageId,
        content: m.content,
        createdAt: new Date(m.createdAt),
        ...(m.foreignWebhook !== undefined && { foreignWebhook: m.foreignWebhook }),
      })),
      observedBefore
    );

    sendContractSuccess(
      res,
      ConversationSyncResponseSchema,
      result satisfies ConversationSyncResponse
    );
  });
};
