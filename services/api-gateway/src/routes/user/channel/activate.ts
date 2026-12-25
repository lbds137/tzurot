/**
 * POST /api/user/channel/activate
 * Activate a personality in a Discord channel
 *
 * Activating a personality means it will respond to ALL messages in the channel,
 * not just @mentions. Only ONE personality can be active per channel.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  ActivateChannelRequestSchema,
  ActivateChannelResponseSchema,
} from '@tzurot/common-types/schemas/api/channel';
import { generateChannelSettingsUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { sendCustomSuccess, sendError } from '../../../utils/responseHelpers.js';
import { ErrorResponses } from '../../../utils/errorResponses.js';
import { sendZodError } from '../../../utils/zodHelpers.js';
import type { ProvisionedRequest } from '../../../types.js';
import { getOrCreateInternalUser } from '../userHelpers.js';
import { canUserViewPersonality } from '../personality/helpers.js';
import type { RouteDeps } from '../../routeDeps.js';

const logger = createLogger('channel-activate');

/**
 * Broadcast a channel-activation cache eviction. Swallowed on failure: the
 * write already committed, so the request must still succeed. Blast radius of
 * a failed broadcast is one resolver TTL of staleness in other processes.
 */
async function broadcastChannelActivationInvalidation(
  deps: RouteDeps,
  channelId: string
): Promise<void> {
  if (deps.channelActivationInvalidation === undefined) {
    return;
  }
  try {
    await deps.channelActivationInvalidation.invalidateChannel(channelId);
  } catch (error) {
    logger.warn({ err: error }, 'Channel-activation cache broadcast failed');
  }
}

/** Channel settings select type for upsert */
interface ChannelSettingsResult {
  id: string;
  channelId: string;
  guildId: string | null;
  activatedPersonalityId: string | null;
  autoRespond: boolean;
  createdBy: string | null;
  createdAt: Date;
  activatedPersonality: { slug: string; displayName: string | null } | null;
}

/** Activation response type */
interface ActivationResponse {
  activation: {
    id: string;
    channelId: string;
    guildId: string | null;
    activatedPersonalityId: string | null;
    personalitySlug: string | null;
    personalityName: string | null;
    autoRespond: boolean;
    activatedBy: string | null;
    createdAt: string;
  };
  replaced: boolean;
}

/**
 * Build activation response from channel settings
 */
function buildActivationResponse(
  settings: ChannelSettingsResult,
  wasReplaced: boolean
): ActivationResponse {
  const response: ActivationResponse = {
    activation: {
      id: settings.id,
      channelId: settings.channelId,
      guildId: settings.guildId,
      activatedPersonalityId: settings.activatedPersonalityId,
      personalitySlug: settings.activatedPersonality?.slug ?? null,
      personalityName: settings.activatedPersonality?.displayName ?? null,
      autoRespond: settings.autoRespond,
      activatedBy: settings.createdBy,
      createdAt: settings.createdAt.toISOString(),
    },
    replaced: wasReplaced,
  };

  // Validate response matches schema
  ActivateChannelResponseSchema.parse(response);
  return response;
}

/**
 * POST /api/user/channel/activate — activate personality in a channel.
 */
export const handleActivateChannel = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;

    // Validate request body
    const parseResult = ActivateChannelRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      sendZodError(res, parseResult.error);
      return;
    }

    const { channelId, personalitySlug, guildId } = parseResult.data;

    // Look up personality by slug
    const personality = await prisma.personality.findUnique({
      where: { slug: personalitySlug },
      select: {
        id: true,
        displayName: true,
        isPublic: true,
        closedToNewUsers: true,
        ownerId: true,
      },
    });

    if (personality === null) {
      sendError(res, ErrorResponses.notFound(`Personality "${personalitySlug}"`));
      return;
    }

    // Get or create internal user and check access
    const user = getOrCreateInternalUser(req);
    const canView = await canUserViewPersonality({
      prisma,
      userId: user.id,
      personalityId: personality.id,
      isPublic: personality.isPublic,
      closedToNewUsers: personality.closedToNewUsers,
      ownerId: personality.ownerId,
      discordUserId,
    });

    if (!canView) {
      sendError(res, ErrorResponses.forbidden('You do not have access to this personality'));
      return;
    }

    // Check for existing settings to determine if we're replacing
    const existingSettings = await prisma.channelSettings.findUnique({
      where: { channelId },
      select: { activatedPersonalityId: true },
    });
    const wasReplaced =
      existingSettings !== null && existingSettings.activatedPersonalityId !== personality.id;

    // Upsert channel settings (create or update)
    const settings = await prisma.channelSettings.upsert({
      where: { channelId },
      create: {
        id: generateChannelSettingsUuid(channelId),
        channelId,
        guildId,
        activatedPersonalityId: personality.id,
        autoRespond: true,
        createdBy: user.id,
      },
      update: { activatedPersonalityId: personality.id, guildId },
      select: {
        id: true,
        channelId: true,
        guildId: true,
        activatedPersonalityId: true,
        autoRespond: true,
        createdBy: true,
        createdAt: true,
        activatedPersonality: { select: { slug: true, displayName: true } },
      },
    });

    logger.info(
      { discordUserId, channelId, personalitySlug, replaced: wasReplaced },
      'Activated personality in channel'
    );

    await broadcastChannelActivationInvalidation(deps, channelId);

    sendCustomSuccess(res, buildActivationResponse(settings, wasReplaced), StatusCodes.CREATED);
  });
};
