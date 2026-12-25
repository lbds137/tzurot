/**
 * GET    /api/user/personality/:slug/delete-preview
 * DELETE /api/user/personality/:slug
 *
 * Preview and delete a personality (owned personalities only).
 * Shared characters (with cross-user data) are retained on the Orphaned
 * Characters holding account and closed to new users while the former owner's
 * own data is wiped. Unused characters and bot-owner deletes of held
 * characters hard-delete completely.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  DeletePersonalityResponseSchema,
  PersonalityDeletePreviewResponseSchema,
} from '@tzurot/common-types/schemas/api/personality';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import { type CacheInvalidationService } from '@tzurot/cache-invalidation';
import { deletePendings } from '@tzurot/conversation-history';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { resolveProvisionedUserId } from '../../../utils/resolveProvisionedUserId.js';
import { sendCustomSuccess, sendError } from '../../../utils/responseHelpers.js';
import { ErrorResponses } from '../../../utils/errorResponses.js';
import { deleteAllAvatarVersions } from '../../../utils/avatarPaths.js';
import { ensureOrphanSentinel } from '../../../services/OrphanSentinelBootstrap.js';
import { countCrossUserReach } from '../../../services/retention/crossUserReach.js';
import type { ProvisionedRequest } from '../../../types.js';
import { getParam } from '../../../utils/requestParams.js';
import { resolvePersonalityForEdit } from './helpers.js';
import type { RouteDeps } from '../../routeDeps.js';

const logger = createLogger('user-personality-delete');

interface DeletedCounts {
  conversationHistory: number;
  memories: number;
  pendingMemories: number;
  channelSettings: number;
  aliases: number;
}

// --- Helper Functions ---

async function invalidateCacheSafely(
  cacheInvalidationService: CacheInvalidationService | undefined,
  personalityId: string
): Promise<void> {
  if (!cacheInvalidationService) {
    return;
  }

  try {
    await cacheInvalidationService.invalidatePersonality(personalityId);
    logger.debug({ personalityId }, 'Invalidated cache after deletion');
  } catch (error) {
    logger.warn({ err: error, personalityId }, 'Failed to invalidate cache');
  }
}

/**
 * Wipe only the deleting caller's own data with a shared character, then
 * re-home the character to the Orphaned Characters holding account closed to
 * new users. Runs inside the delete transaction so partial wipes roll back.
 */
async function retainSharedPersonality(
  tx: Prisma.TransactionClient,
  personalityId: string,
  callerUserId: string,
  sentinelId: string
): Promise<DeletedCounts> {
  // Intentionally unbounded (exception to the bounded-findMany rule): every
  // persona belonging to the former owner must be wiped so no orphaned rows
  // survive under the retained character.
  const callerPersonas = await tx.persona.findMany({
    where: { ownerId: callerUserId },
    select: { id: true },
  });
  const personaIds = callerPersonas.map(persona => persona.id);

  let pendingMemories = 0;
  let conversationHistory = 0;
  let memories = 0;

  if (personaIds.length > 0) {
    const pendingResult = await deletePendings(tx, {
      personalityId,
      personaId: { in: personaIds },
    });
    pendingMemories = pendingResult.count;

    const historyResult = await tx.conversationHistory.deleteMany({
      where: { personalityId, personaId: { in: personaIds } },
    });
    conversationHistory = historyResult.count;

    // eslint-disable-next-line @tzurot/no-direct-memory-retire -- hard-erasing former owner's memories during shared-character re-home after deletePendings runs in the same transaction
    const memoryResult = await tx.memory.deleteMany({
      where: { personalityId, personaId: { in: personaIds } },
    });
    memories = memoryResult.count;

    await tx.memoryFact.deleteMany({
      where: { personalityId, personaId: { in: personaIds } },
    });

    await tx.personaPersonalityDigest.deleteMany({
      where: { personalityId, personaId: { in: personaIds } },
    });
  }

  await tx.userPersonalityConfig.deleteMany({
    where: { userId: callerUserId, personalityId },
  });
  await tx.userPersonaHistoryConfig.deleteMany({
    where: { userId: callerUserId, personalityId },
  });
  const aliasResult = await tx.personalityAlias.deleteMany({
    where: { userId: callerUserId, personalityId },
  });
  await tx.personalityOwner.deleteMany({
    where: { userId: callerUserId, personalityId },
  });

  await tx.personality.update({
    where: { id: personalityId },
    data: {
      ownerId: sentinelId,
      originalOwnerDiscordId: null,
      closedToNewUsers: true,
    },
  });

  return {
    conversationHistory,
    memories,
    pendingMemories,
    channelSettings: 0,
    aliases: aliasResult.count,
  };
}

// --- Handler Factories ---

function createPreviewHandler(prisma: PrismaClient) {
  return async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const slug = getParam(req.params.slug);
    if (slug === undefined || slug === '') {
      return sendError(res, ErrorResponses.validationError('slug is required'));
    }

    const resolved = await resolvePersonalityForEdit<{
      id: string;
      name: string;
      ownerId: string;
    }>({
      prisma,
      req,
      slug,
      res,
      options: {
        select: { id: true, name: true, ownerId: true },
        action: 'delete',
      },
    });
    if (resolved === null) {
      return;
    }
    const { personality } = resolved;
    const callerUserId = resolveProvisionedUserId(req);
    const sentinelId = await ensureOrphanSentinel(prisma);
    const isBotOwnerDeletingHeld = isBotOwner(discordUserId) && personality.ownerId === sentinelId;
    const reach = await countCrossUserReach(prisma, callerUserId, [personality.id]);
    const otherUsersWithData = reach.get(personality.id) ?? 0;
    const willRetain = otherUsersWithData > 0 && !isBotOwnerDeletingHeld;

    const validated = PersonalityDeletePreviewResponseSchema.parse({
      slug,
      name: personality.name,
      otherUsersWithData,
      willRetain,
    });
    sendCustomSuccess(res, validated, StatusCodes.OK);
  };
}

interface DeletePersonalityRow {
  id: string;
  name: string;
  ownerId: string;
  _count: {
    conversationHistory: number;
    memories: number;
    channelSettings: number;
    aliases: number;
  };
}

/**
 * Execute the transactional half of personality delete: re-check cross-user
 * reach inside the transaction and either retain+close on the holding account
 * or hard-delete the character completely.
 */
async function executeDeleteTransaction(
  prisma: PrismaClient,
  personality: DeletePersonalityRow,
  callerUserId: string,
  discordUserId: string,
  sentinelId: string
): Promise<{ retained: boolean; deletedCounts: DeletedCounts }> {
  return prisma.$transaction(async tx => {
    const isBotOwnerDeletingHeld = isBotOwner(discordUserId) && personality.ownerId === sentinelId;
    // Re-compute cross-user reach inside the transaction so a user arriving
    // between preview and confirm is protected.
    const reach = await countCrossUserReach(tx, callerUserId, [personality.id]);
    const otherUsersWithData = reach.get(personality.id) ?? 0;

    if (!isBotOwnerDeletingHeld && otherUsersWithData > 0) {
      const deletedCounts = await retainSharedPersonality(
        tx,
        personality.id,
        callerUserId,
        sentinelId
      );
      return { retained: true, deletedCounts };
    }

    const { count: pendingMemories } = await deletePendings(tx, {
      personalityId: personality.id,
    });
    await tx.personality.delete({ where: { id: personality.id } });
    return {
      retained: false,
      deletedCounts: {
        conversationHistory: personality._count.conversationHistory,
        memories: personality._count.memories,
        pendingMemories,
        channelSettings: personality._count.channelSettings,
        aliases: personality._count.aliases,
      },
    };
  });
}

function createDeleteHandler(
  prisma: PrismaClient,
  cacheInvalidationService?: CacheInvalidationService
) {
  return async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const slug = getParam(req.params.slug);
    if (slug === undefined || slug === '') {
      return sendError(res, ErrorResponses.validationError('slug is required'));
    }

    const resolved = await resolvePersonalityForEdit<DeletePersonalityRow>({
      prisma,
      req,
      slug,
      res,
      options: {
        select: {
          id: true,
          name: true,
          ownerId: true,
          _count: {
            select: {
              conversationHistory: true,
              memories: true,
              channelSettings: true,
              aliases: true,
            },
          },
        },
        action: 'delete',
      },
    });
    if (resolved === null) {
      return;
    }
    const { personality } = resolved;
    const callerUserId = resolveProvisionedUserId(req);

    // Ensure the holding account exists BEFORE the transaction (its circular-FK
    // bootstrap CTE runs as its own statement outside the delete tx).
    const sentinelId = await ensureOrphanSentinel(prisma);

    const outcome = await executeDeleteTransaction(
      prisma,
      personality,
      callerUserId,
      discordUserId,
      sentinelId
    );

    if (!outcome.retained) {
      await deleteAllAvatarVersions(slug, 'Personality delete');
    }
    await invalidateCacheSafely(cacheInvalidationService, personality.id);

    logger.info(
      {
        discordUserId,
        slug,
        personalityId: personality.id,
        retained: outcome.retained,
        deletedCounts: outcome.deletedCounts,
      },
      outcome.retained
        ? 'Retained shared personality on holding account and erased former owner data'
        : 'Successfully deleted personality and all related data'
    );

    const validated = DeletePersonalityResponseSchema.parse({
      success: true as const,
      deletedSlug: slug,
      deletedName: personality.name,
      retained: outcome.retained,
      deletedCounts: outcome.deletedCounts,
    });
    sendCustomSuccess(res, validated, StatusCodes.OK);
  };
}

// --- Exported Handler Factories ---

export const handleGetPersonalityDeletePreview = (deps: RouteDeps): RequestHandler =>
  asyncHandler(createPreviewHandler(deps.prisma));

export const handleDeletePersonality = (deps: RouteDeps): RequestHandler =>
  asyncHandler(createDeleteHandler(deps.prisma, deps.cacheInvalidationService));
