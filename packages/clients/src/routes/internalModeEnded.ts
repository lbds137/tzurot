/**
 * Internal route manifest — timed privacy-mode ended marker routes.
 *
 * Split out of `internal.ts` purely for the max-lines budget; semantically
 * part of the internal manifest merged in `internal.ts` (matching
 * `internalRetention.ts`).
 */

import { GATEWAY_TIMEOUTS } from '@tzurot/common-types/constants/discord';
import {
  ModeEndedAckRequestSchema,
  ModeEndedAckResponseSchema,
} from '@tzurot/common-types/schemas/api/internal';
import type { RouteDef } from './types.js';

export const internalModeEndedRoutes = {
  /**
   * POST /api/internal/mode-ended/ack
   * Compare-and-deletes the timed privacy-mode ended markers that were shown
   * on a delivered reply.
   */
  ackModeEndedNotices: {
    audience: 'internal',
    method: 'post',
    path: '/mode-ended/ack',
    id: 'ackModeEndedNotices',
    input: ModeEndedAckRequestSchema,
    output: ModeEndedAckResponseSchema,
    serviceOnly: true,
    timeoutMs: GATEWAY_TIMEOUTS.WRITE,
  },
} as const satisfies Record<string, RouteDef>;
