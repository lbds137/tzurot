/**
 * Internal owner-channel feedback message routes:
 * - POST /api/internal/feedback/:feedbackId/owner-message
 * - POST /api/internal/feedback/delete-owner-messages
 *
 * Service-only endpoints (X-Service-Auth enforced upstream in index.ts).
 */

import { type Response, type RequestHandler } from 'express';
import { z } from 'zod';
import {
  RecordFeedbackOwnerMessageInputSchema,
  RecordFeedbackOwnerMessageResponseSchema,
  DeleteFeedbackOwnerMessagesInputSchema,
  DeleteFeedbackOwnerMessagesResponseSchema,
} from '@tzurot/common-types/schemas/api/feedback';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { enqueueOwnerChannelDelete } from '../../utils/ownerChannelDeleteQueue.js';
import { sendContractSuccess } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('internal-feedback-owner-messages');

const FeedbackIdParamSchema = z.string().uuid();

/**
 * POST /api/internal/feedback/:feedbackId/owner-message
 * Write-once stamp of `user_feedback.owner_channel_message_id` when currently NULL.
 */
export const handleRecordFeedbackOwnerMessage = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const paramResult = FeedbackIdParamSchema.safeParse(req.params.feedbackId);
    if (!paramResult.success) {
      sendZodError(res, paramResult.error);
      return;
    }

    const bodyResult = RecordFeedbackOwnerMessageInputSchema.safeParse(req.body);
    if (!bodyResult.success) {
      sendZodError(res, bodyResult.error);
      return;
    }

    const feedbackId = paramResult.data;
    const { messageId } = bodyResult.data;

    const result = await deps.prisma.userFeedback.updateMany({
      where: { id: feedbackId, ownerChannelMessageId: null },
      data: { ownerChannelMessageId: messageId },
    });

    const updated = result.count > 0;
    logger.debug({ feedbackId, updated }, 'Recorded feedback owner-channel message id');
    sendContractSuccess(res, RecordFeedbackOwnerMessageResponseSchema, { updated });
  });
};

/**
 * POST /api/internal/feedback/delete-owner-messages
 * Enqueues deletion of owner-channel feedback messages on BullMQ.
 */
export const handleDeleteFeedbackOwnerMessages = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const parseResult = DeleteFeedbackOwnerMessagesInputSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const { messageIds } = parseResult.data;
    const enqueued = await enqueueOwnerChannelDelete(deps.ownerChannelDeleteQueue, messageIds);

    logger.debug(
      { count: messageIds.length, enqueued },
      'Enqueued owner-channel feedback message deletions'
    );
    sendContractSuccess(res, DeleteFeedbackOwnerMessagesResponseSchema, {
      enqueued,
      count: messageIds.length,
    });
  });
};
