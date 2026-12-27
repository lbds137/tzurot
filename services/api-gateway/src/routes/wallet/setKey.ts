/**
 * POST /api/user/wallet/set
 * Store encrypted API key for a user
 *
 * Security:
 * - Validates key with provider before storage
 * - Encrypts key using AES-256-GCM
 * - Never logs or returns the actual key
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { API_ERROR_SUBCODE } from '@tzurot/common-types/constants/error';
import { WALLET_ERROR_MESSAGES } from '@tzurot/common-types/constants/wallet';
import { SetWalletKeySchema } from '@tzurot/common-types/schemas/api/wallet';
import { generateUserApiKeyUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { encryptApiKey } from '@tzurot/common-types/utils/encryption';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { stampNotifyOptedIn, liftNotifyAutoDisable } from '../../services/notifyOptIn.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { sendError, sendCustomSuccess } from '../../utils/responseHelpers.js';
import { ErrorResponses, type ErrorResponse } from '../../utils/errorResponses.js';
import { sendZodError } from '../../utils/zodHelpers.js';
import { validateApiKey, type ApiKeyValidationResult } from '../../utils/apiKeyValidation.js';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

type WalletSetDeps = Pick<RouteDeps, 'prisma' | 'apiKeyCacheInvalidation'>;

const logger = createLogger('wallet-set-key');

/**
 * Map API key validation error to HTTP error response
 */
function mapValidationErrorToResponse(validation: ApiKeyValidationResult): ErrorResponse {
  switch (validation.errorCode) {
    case 'INVALID_KEY':
      return ErrorResponses.unauthorized(validation.error ?? WALLET_ERROR_MESSAGES.INVALID_API_KEY);
    case 'MISSING_PERMISSIONS':
      // Scoped key with insufficient permissions — use 400 so bot-client shows
      // the descriptive message instead of the hardcoded "Invalid API Key" text
      return ErrorResponses.validationError(
        validation.error ?? 'API key is missing required permissions'
      );
    case 'ACCOUNT_PROBLEM':
      // Account billing/status issue — attach ACCOUNT_PROBLEM subcode so
      // bot-client renders the approved account copy without "check your API key" framing.
      return {
        ...ErrorResponses.validationError(
          validation.error ?? WALLET_ERROR_MESSAGES.VALIDATION_FAILED
        ),
        code: API_ERROR_SUBCODE.ACCOUNT_PROBLEM,
      };
    case 'QUOTA_EXCEEDED':
      return ErrorResponses.paymentRequired(
        validation.error ?? WALLET_ERROR_MESSAGES.INSUFFICIENT_CREDITS
      );
    default:
      return ErrorResponses.validationError(
        validation.error ?? WALLET_ERROR_MESSAGES.VALIDATION_FAILED
      );
  }
}

/** POST /api/user/wallet/set — store a validated API key for the current user. */
export const handleSetWalletKey = (deps: WalletSetDeps): RequestHandler => {
  const { prisma, apiKeyCacheInvalidation } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const parseResult = SetWalletKeySchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendZodError(res, parseResult.error);
    }

    const { provider, apiKey } = parseResult.data;
    const discordUserId = req.userId;

    logger.info({ provider, discordUserId }, 'Validating API key');

    // Validate the API key with the provider
    const validation = await validateApiKey(apiKey, provider);
    if (!validation.valid) {
      logger.warn(
        { provider, discordUserId, errorCode: validation.errorCode },
        'API key validation failed'
      );
      return sendError(res, mapValidationErrorToResponse(validation));
    }

    const userId = resolveProvisionedUserId(req);

    // Encrypt and store the API key
    const encrypted = encryptApiKey(apiKey);
    const now = new Date();
    // Stamped: this key was just validated against the provider, so "Last
    // validated" stays true from the moment of set.
    await prisma.userApiKey.upsert({
      where: { userId_provider: { userId, provider } },
      update: {
        iv: encrypted.iv,
        content: encrypted.content,
        tag: encrypted.tag,
        isActive: true,
        lastValidatedAt: now,
        // A replaced key goes back to pinned routing; the opt-out is a per-key choice.
        providerRoutingOptOut: false,
      },
      create: {
        id: generateUserApiKeyUuid(userId, provider),
        userId,
        provider,
        iv: encrypted.iv,
        content: encrypted.content,
        tag: encrypted.tag,
        isActive: true,
        lastValidatedAt: now,
      },
    });

    logger.info(
      { provider, discordUserId, hasCredits: validation.credits !== undefined },
      'API key stored successfully'
    );

    // Publish cache invalidation event for ai-worker instances
    if (apiKeyCacheInvalidation !== undefined) {
      await apiKeyCacheInvalidation.invalidateUserApiKeys(discordUserId);
      logger.debug({ discordUserId }, 'Published API key cache invalidation event');
    }

    // BYOK setup is deliberate use — the same evidence class the eligibility
    // backfill accepts (release-DM gate; see services/notifyOptIn.ts).
    // Best-effort: a miss self-heals on the user's first generation (ai-worker
    // stamps too), and bookkeeping must never fail a stored key or suppress
    // the cache invalidation above. Contrast the /notifications PATCH, where
    // the stamp is load-bearing and deliberately propagates.
    try {
      await stampNotifyOptedIn(prisma, userId);
      await liftNotifyAutoDisable(prisma, userId);
    } catch (error) {
      logger.warn({ err: error, discordUserId }, 'Failed to stamp notify opt-in state');
    }

    sendCustomSuccess(
      res,
      {
        success: true,
        provider,
        credits: validation.credits,
        timestamp: new Date().toISOString(),
      },
      StatusCodes.OK
    );
  });
};
