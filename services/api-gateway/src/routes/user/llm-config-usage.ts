/**
 * User LLM Config Delete Usage Route
 *
 * - GET /api/user/llm-config/:id/delete-usage — what deleting this preset would clear
 *
 * A preset is readable by people who may not delete it, so the 403 below keeps
 * `otherPeople` from everyone except those who could delete the preset.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { computeLlmConfigPermissions } from '@tzurot/common-types/utils/permissions';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { getRequiredParam } from '../../utils/requestParams.js';
import { findConfigOrSendNotFound } from '../../utils/configRouteHelpers.js';
import type { ProvisionedRequest } from '../../types.js';
import { LlmConfigService } from '../../services/LlmConfigService.js';
import { getLlmConfigDeleteUsage } from '../../services/llmConfigUsage.js';
import { type RouteDeps } from '../routeDeps.js';

/** Common error message for config not found */
const CONFIG_RESOURCE = 'Config';

function createDeleteUsageHandler(service: LlmConfigService, prisma: PrismaClient) {
  return async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const configId = getRequiredParam(req.params.id, 'id');

    const userId = resolveProvisionedUserId(req);

    const config = await findConfigOrSendNotFound(
      res,
      () => service.getById(configId),
      CONFIG_RESOURCE
    );
    if (config === null) {
      return;
    }

    // Same permission gate as the delete itself: only someone who may delete the
    // preset learns whether other people use it.
    const permissions = computeLlmConfigPermissions(
      { ownerId: config.ownerId, isGlobal: config.isGlobal },
      userId,
      discordUserId
    );
    if (!permissions.canDelete) {
      return sendError(res, ErrorResponses.forbidden('You can only delete your own configs'));
    }

    const usage = await getLlmConfigDeleteUsage(prisma, {
      configId,
      userId,
      // Only the bot owner's bypass on another user's preset lets the delete proceed
      // past the in-use blocker; for the owner's own preset that blocker refuses, so
      // chat overrides would clear nothing and are not reported.
      includeChatOverrides: config.ownerId !== userId,
    });
    sendCustomSuccess(res, { usage }, StatusCodes.OK);
  };
}

export const handleGetUserLlmConfigDeleteUsage = (deps: RouteDeps): RequestHandler =>
  asyncHandler(
    createDeleteUsageHandler(
      new LlmConfigService(deps.prisma, deps.llmConfigCacheInvalidation),
      deps.prisma
    )
  );
