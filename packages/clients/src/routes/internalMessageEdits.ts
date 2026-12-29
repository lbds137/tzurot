/**
 * Internal route manifest — live Discord message-edit sync route.
 *
 * Split out of `internal.ts` purely for the max-lines budget; semantically
 * part of the internal manifest merged in `internal.ts` (matching
 * `internalRetention.ts` and `internalModeEnded.ts`).
 */

import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import {
  ReportEditedMessagesRequestSchema,
  ReportEditedMessagesResponseSchema,
} from '@tzurot/common-types/schemas/api/internal';
import type { RouteDef } from './types.js';

export const internalMessageEditsRoutes = {
  /**
   * POST /api/internal/conversation/messages-edited
   * Live Discord message edit report: bot-client forwards batched user-message
   * MESSAGE_UPDATE edits so stored history and linked memories update without
   * waiting for the next opportunistic channel sync.
   */
  reportEditedMessages: {
    audience: 'internal',
    method: 'post',
    path: '/conversation/messages-edited',
    id: 'reportEditedMessages',
    input: ReportEditedMessagesRequestSchema,
    output: ReportEditedMessagesResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
  },
} as const satisfies Record<string, RouteDef>;
