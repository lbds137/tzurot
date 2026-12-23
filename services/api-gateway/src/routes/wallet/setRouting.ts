/**
 * PATCH /api/user/wallet/:provider/routing
 * Toggle whether requests on the user's OpenRouter key skip Tzurot's pinned
 * provider routing (the per-key BYOK opt-out).
 */

import { type Response, type RequestHandler } from 'express';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import {
  SetWalletKeyRoutingResponseSchema,
  SetWalletKeyRoutingSchema,
} from '@tzurot/common-types/schemas/api/wallet';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { isPrismaRecordNotFound } from '@tzurot/common-types/utils/prismaErrors';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { sendCustomSuccess, sendError } from '../../utils/responseHelpers.js';
import { ErrorResponses } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

type WalletRoutingDeps = Pick<RouteDeps, 'prisma' | 'apiKeyCacheInvalidation'>;

const logger = createLogger('wallet-set-routing');

/** PATCH /api/user/wallet/:provider/routing — set the key's provider-routing opt-out. */
export const handleSetWalletKeyRouting = (deps: WalletRoutingDeps): RequestHandler => {
  const { prisma, apiKeyCacheInvalidation } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const provider = req.params.provider;

    // Only OpenRouter requests carry the pinned routing block, so only that key has the toggle.
    if (provider !== AIProvider.OpenRouter) {
      sendError(
        res,
        ErrorResponses.validationError(
          `Provider routing can only be changed for ${AIProvider.OpenRouter} keys`
        )
      );
      return;
    }

    const parseResult = SetWalletKeyRoutingSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }
    const { optOut } = parseResult.data;

    const userId = resolveProvisionedUserId(req);

    const existingKey = await prisma.userApiKey.findFirst({
      where: { userId, provider },
      select: { id: true, isActive: true },
    });
    // An inactive key is not usable, so it is treated the same as no key.
    if (!existingKey || existingKey.isActive === false) {
      sendError(res, ErrorResponses.notFound(`API key for ${provider}`));
      return;
    }

    try {
      await prisma.userApiKey.update({
        where: { id: existingKey.id },
        data: { providerRoutingOptOut: optOut },
      });
    } catch (error) {
      // The key was deleted between the lookup and the update (Prisma P2025: record not found).
      if (isPrismaRecordNotFound(error)) {
        sendError(res, ErrorResponses.notFound(`API key for ${provider}`));
        return;
      }
      throw error;
    }

    logger.info({ provider, discordUserId, optOut }, 'Provider routing opt-out updated');

    // Publish cache invalidation event for ai-worker instances
    if (apiKeyCacheInvalidation !== undefined) {
      await apiKeyCacheInvalidation.invalidateUserApiKeys(discordUserId);
      logger.debug({ discordUserId }, 'Published API key cache invalidation event');
    }

    sendCustomSuccess(
      res,
      SetWalletKeyRoutingResponseSchema.parse({ provider, providerRoutingOptOut: optOut })
    );
  });
};
