/**
 * POST /api/internal/mode-ended/ack
 *
 * Service-only endpoint. Compare-and-deletes the timed privacy-mode ended
 * markers named in the body, so a stale ack for an older expiry never clears
 * a newer timed session's marker.
 *
 * Authentication: X-Service-Auth is enforced upstream by the global
 * requireServiceAuth() in api-gateway/src/index.ts, which gates every
 * /internal/* route.
 */

import { type Response, type RequestHandler } from 'express';
import {
  ModeEndedAckRequestSchema,
  ModeEndedAckResponseSchema,
} from '@tzurot/common-types/schemas/api/internal';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { ackModeEndedMarkers } from '../../services/modeEndedStore.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendContractSuccess, sendError } from '../../utils/responseHelpers.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import type { RouteDeps } from '../routeDeps.js';

const logger = createLogger('internal-mode-ended-ack');

/** POST /api/internal/mode-ended/ack — compare-and-delete shown ended markers. */
export const handleAckModeEndedNotices = (deps: RouteDeps): RequestHandler => {
  return asyncHandler(async (req, res: Response) => {
    const parseResult = ModeEndedAckRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    if (deps.redis === undefined) {
      logger.error('No Redis client, cannot acknowledge mode-ended notices');
      sendError(res, ErrorResponses.serviceUnavailable('Privacy mode is temporarily unavailable'));
      return;
    }

    const { discordId, markers } = parseResult.data;
    const deleted = await ackModeEndedMarkers(deps.redis, discordId, markers);

    logger.debug({ discordId, requested: markers.length, deleted }, 'Acked mode-ended markers');
    sendContractSuccess(res, ModeEndedAckResponseSchema, { deleted });
  });
};
