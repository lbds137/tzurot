/**
 * POST /api/internal/conversation/sync
 * POST /api/internal/conversation/messages-deleted
 * POST /api/internal/conversation/messages-edited
 * POST /api/internal/conversation/settle-deferred-reposts
 *
 * Opportunistic edit/delete sync, live Discord delete/edit reporting, and hourly
 * deferred-repost settlement. All routes share a single
 * `ConversationSyncService` instance (passed on `RouteDeps`) so they share
 * `settledCopies` (PluralKit lookup cache), rate-limit cooldown, and `editHooks`.
 *
 * **Authentication**: `X-Service-Auth` enforcement happens upstream via the
 * global `requireServiceAuth()` on `/internal/*` in api-gateway's index.
 */

import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { type Response, type RequestHandler } from 'express';
import { FACT_EXTRACTION_RETENTION, JobType } from '@tzurot/common-types/constants/queue';
import {
  ConversationSyncRequestSchema,
  ConversationSyncResponseSchema,
  ReportDeletedMessagesRequestSchema,
  ReportDeletedMessagesResponseSchema,
  ReportEditedMessagesRequestSchema,
  ReportEditedMessagesResponseSchema,
  SettleDeferredRepostsResponseSchema,
  type ConversationSyncResponse,
  type ReportDeletedMessagesResponse,
  type ReportEditedMessagesResponse,
  type SettleDeferredRepostsResponse,
} from '@tzurot/common-types/schemas/api/internal';
import {
  lookupPluralKitMessage,
  type ProxyMessageLookup,
} from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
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
import { writeMemoryContentIfUnlocked } from '../user/memorySingle.js';

const logger = createLogger('internal-conversation-sync');

function buildConversationSyncEditHooks(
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

/**
 * Construct the gateway's shared `ConversationSyncService` wired with edit
 * hooks so `/internal/conversation/sync` and `/internal/conversation/messages-deleted`
 * share `settledCopies` and `editHooks`.
 */
export function createConversationSyncService(
  prisma: PrismaClient,
  factExtractionQueue?: Queue,
  lookup: ProxyMessageLookup = lookupPluralKitMessage
): ConversationSyncService {
  const editHooks = buildConversationSyncEditHooks(prisma, factExtractionQueue);
  return new ConversationSyncService(prisma, lookup, editHooks);
}

/** POST /api/internal/conversation/sync — apply edit/delete sync from a Discord snapshot. */
export const handleSyncConversation = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const parseResult = ConversationSyncRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }
    const { channelId, personalityId, observedMessages, observedBefore } = parseResult.data;

    // runSync logs nonzero results itself ('Opportunistic sync completed',
    // with channelId + personalityId) — no handler-side log needed.
    const result = await deps.conversationSync.runSync(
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

/** POST /api/internal/conversation/messages-deleted — forget live-deleted Discord messages. */
export const handleReportDeletedMessages = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const parseResult = ReportDeletedMessagesRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const result = await deps.conversationSync.applyLiveDeletes(parseResult.data);
    sendContractSuccess(
      res,
      ReportDeletedMessagesResponseSchema,
      result satisfies ReportDeletedMessagesResponse
    );
  });
};

/** POST /api/internal/conversation/messages-edited — apply live-edited user Discord messages. */
export const handleReportEditedMessages = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const parseResult = ReportEditedMessagesRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const result = await deps.conversationSync.applyLiveEdits(parseResult.data);
    sendContractSuccess(
      res,
      ReportEditedMessagesResponseSchema,
      result satisfies ReportEditedMessagesResponse
    );
  });
};

/** POST /api/internal/conversation/settle-deferred-reposts — settle deferred PluralKit-missing user rows. */
export const handleSettleDeferredReposts = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (_req, res: Response) => {
    const result = await deps.conversationSync.settleDeferredRows();
    sendContractSuccess(
      res,
      SettleDeferredRepostsResponseSchema,
      result satisfies SettleDeferredRepostsResponse
    );
  });
};
