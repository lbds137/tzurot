/**
 * Internal route manifest — owner-channel feedback message routes.
 *
 * Split out of `internal.ts` purely for the max-lines budget; semantically
 * part of the internal manifest merged in `internal.ts` (matching
 * `internalRetention.ts` and `internalModeEnded.ts`).
 */

import { z } from 'zod';
import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import {
  RecordFeedbackOwnerMessageInputSchema,
  RecordFeedbackOwnerMessageResponseSchema,
  DeleteFeedbackOwnerMessagesInputSchema,
  DeleteFeedbackOwnerMessagesResponseSchema,
} from '@tzurot/common-types/schemas/api/feedback';
import type { RouteDef } from './types.js';

export const internalFeedbackRoutes = {
  /**
   * POST /api/internal/feedback/:feedbackId/owner-message
   * Records the Discord message ID of the owner-channel copy for a stored
   * user_feedback row (write-once when currently NULL).
   */
  recordFeedbackOwnerMessage: {
    audience: 'internal',
    method: 'post',
    path: '/feedback/:feedbackId/owner-message',
    id: 'recordFeedbackOwnerMessage',
    params: { feedbackId: z.string().uuid() },
    input: RecordFeedbackOwnerMessageInputSchema,
    output: RecordFeedbackOwnerMessageResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
  },

  /**
   * POST /api/internal/feedback/delete-owner-messages
   * Enqueues deletion of owner-channel feedback messages on the BullMQ
   * owner-channel-delete queue (invoked by ai-worker's 90-day retention sweep).
   */
  deleteFeedbackOwnerMessages: {
    audience: 'internal',
    method: 'post',
    path: '/feedback/delete-owner-messages',
    id: 'deleteFeedbackOwnerMessages',
    input: DeleteFeedbackOwnerMessagesInputSchema,
    output: DeleteFeedbackOwnerMessagesResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
  },
} as const satisfies Record<string, RouteDef>;
