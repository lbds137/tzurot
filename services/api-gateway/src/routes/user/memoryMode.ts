/**
 * User Memory Mode Routes
 * The named privacy mode: normal, fresh, offRecord or incognito, per character
 * or for all characters.
 *
 * GET /api/user/memory/mode - Sessions per target, with the effective mode for
 *   the `personalityId` query when one is given
 * PUT /api/user/memory/mode - Set one target's mode
 *
 * Both read and write the fresh and incognito keys the /memory/fresh and
 * /memory/incognito routes use, so the old routes see the same state.
 */

import { type RequestHandler, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { SetSessionModeRequestSchema } from '@tzurot/common-types/types/memory-modes';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { userRoutes } from '@tzurot/clients';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { withManifestInput } from '../../utils/manifestInput.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import type { AuthenticatedRequest } from '../../types.js';
import {
  listSessionModes,
  readSessionModes,
  setSessionMode,
} from '../../services/sessionModeStore.js';
import { requireModeRedis, type MemoryModeDeps } from './memoryModeShared.js';

const logger = createLogger('user-memory-mode');

// ===== Handler factories ===================================================

/** GET /api/user/memory/mode */
export function handleGetSessionModes(deps: MemoryModeDeps): RequestHandler {
  return withManifestInput(
    userRoutes.getSessionModes,
    async (req: AuthenticatedRequest, res: Response, { query }) => {
      const redis = requireModeRedis(deps, res);
      if (redis === null) {
        return;
      }

      const { personalityId } = query;

      if (personalityId === undefined || personalityId === '') {
        const sessions = await listSessionModes(redis, req.userId);
        sendCustomSuccess(res, { sessions, effectiveMode: null }, StatusCodes.OK);
        return;
      }

      // Read the way the arrival read does, so the answer cannot depend on the scan bound
      const result = await readSessionModes(redis, req.userId, personalityId);
      sendCustomSuccess(res, result, StatusCodes.OK);
    }
  );
}

/** PUT /api/user/memory/mode */
export function handleSetSessionMode(deps: MemoryModeDeps): RequestHandler {
  return asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const redis = requireModeRedis(deps, res);
    if (redis === null) {
      return;
    }
    const discordUserId = req.userId;

    const parseResult = SetSessionModeRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendError(res, ErrorResponses.validationError(parseResult.error.message));
      return;
    }
    const { personalityId, mode, duration } = parseResult.data;

    let personalityName: string | null = null;
    if (personalityId !== 'all') {
      const personality = await deps.prisma.personality.findUnique({
        where: { id: personalityId },
        select: { id: true, name: true },
      });
      if (!personality) {
        sendError(res, ErrorResponses.notFound('Personality'));
        return;
      }
      personalityName = personality.name;
    }

    const result = await setSessionMode(redis, discordUserId, personalityId, mode, duration);

    logger.info({ discordUserId, personalityId, mode, duration }, 'Memory mode set');

    sendCustomSuccess(
      res,
      {
        personalityId,
        personalityName,
        previousMode: result.previousMode,
        entry: result.entry,
        effectiveMode: result.effectiveMode,
      },
      StatusCodes.OK
    );
  });
}
