/**
 * GET    /api/user/personality/:slug/delete-preview
 * DELETE /api/user/personality/:slug
 *
 * Preview and delete a personality (primary owner or bot owner only; co-owners
 * cannot delete).
 * Shared characters (with cross-user data) deleted by their primary owner are
 * retained on the Orphaned Characters holding account and closed to new users
 * while the former owner's own data and channel activations are wiped. Unused
 * characters and bot-owner moderation/held-character deletes hard-delete
 * completely.
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import {
  DeletePersonalityResponseSchema,
  PersonalityDeletePreviewResponseSchema,
} from '@tzurot/common-types/schemas/api/personality';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import {
  type CacheInvalidationService,
  type ChannelActivationCacheInvalidationService,
} from '@tzurot/cache-invalidation';
import { deletePendings } from '@tzurot/conversation-history';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { resolveProvisionedUserId } from '../../../utils/resolveProvisionedUserId.js';
import { sendCustomSuccess, sendError } from '../../../utils/responseHelpers.js';
import { ErrorResponses } from '../../../utils/errorResponses.js';
import { deleteAllAvatarVersions } from '../../../utils/avatarPaths.js';
import { enqueueVoiceCleanup } from '../../../utils/voiceCleanupQueue.js';
import { DELETION_TX_TIMEOUT_MS } from '../../../services/AccountDeletionService.js';
import { ensureOrphanSentinel } from '../../../services/OrphanSentinelBootstrap.js';
import { countCrossUserReach } from '../../../services/retention/crossUserReach.js';
import type { ProvisionedRequest } from '../../../types.js';
import { getParam } from '../../../utils/requestParams.js';
import type { RouteDeps } from '../../routeDeps.js';

const logger = createLogger('user-personality-delete');

interface DeletedCounts {
  conversationHistory: number;
  memories: number;
  pendingMemories: number;
  channelSettings: number;
  aliases: number;
}

interface DeleteTransactionOutcome {
  retained: boolean;
  deletedCounts: DeletedCounts;
  clearedChannelIds: string[];
}

// --- Helper Functions ---

/**
 * Look up a personality by slug and verify DELETE authorization.
 * Only the primary owner (`personality.ownerId`) or the bot owner may delete;
 * `PersonalityOwner` co-owners are explicitly denied (403).
 */
async function resolvePersonalityForDelete<T extends { id: string; ownerId: string }>(params: {
  prisma: PrismaClient;
  req: ProvisionedRequest;
  slug: string;
  res: Response;
  select: Prisma.PersonalitySelect & { id: true; ownerId: true };
}): Promise<{ personality: T; callerUserId: string; callerIsOwner: boolean } | null> {
  const { prisma, req, slug, res, select } = params;
  const callerUserId = resolveProvisionedUserId(req);

  const personality = await prisma.personality.findUnique({ where: { slug }, select });
  if (personality === null) {
    sendError(res, ErrorResponses.notFound('Personality'));
    return null;
  }

  const callerIsOwner = callerUserId === (personality as { ownerId: string }).ownerId;
  const callerIsBotOwner = isBotOwner(req.userId);
  if (!callerIsOwner && !callerIsBotOwner) {
    sendError(
      res,
      ErrorResponses.forbidden('You do not have permission to delete this personality')
    );
    return null;
  }

  // Cast through unknown: Prisma's full model type doesn't structurally overlap with T,
  // but the select clause ensures only the requested fields are present at runtime.
  return {
    personality: personality as unknown as T,
    callerUserId,
    callerIsOwner,
  };
}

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

async function invalidateChannelActivationsSafely(
  channelActivationInvalidation: ChannelActivationCacheInvalidationService | undefined,
  channelIds: string[]
): Promise<void> {
  if (channelActivationInvalidation === undefined || channelIds.length === 0) {
    return;
  }

  await Promise.all(
    channelIds.map(async channelId => {
      try {
        await channelActivationInvalidation.invalidateChannel(channelId);
      } catch (error) {
        logger.warn({ err: error, channelId }, 'Channel-activation cache broadcast failed');
      }
    })
  );
}

/**
 * Wipe only the deleting primary owner's own data and channel activations with
 * a shared character, then re-home the character to the Orphaned Characters
 * holding account closed to new users. Runs inside the delete transaction so
 * partial wipes roll back.
 */
async function retainSharedPersonality(
  tx: Prisma.TransactionClient,
  personalityId: string,
  callerUserId: string,
  sentinelId: string
): Promise<{ deletedCounts: DeletedCounts; clearedChannelIds: string[] }> {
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

  // Intentionally unbounded (exception to the bounded-findMany rule): every
  // channel activation created by the former owner on this character must be
  // cleared; activations created by other users stay intact.
  const ownedActivations = await tx.channelSettings.findMany({
    where: { activatedPersonalityId: personalityId, createdBy: callerUserId },
    select: { channelId: true },
  });
  if (ownedActivations.length > 0) {
    await tx.channelSettings.updateMany({
      where: { activatedPersonalityId: personalityId, createdBy: callerUserId },
      data: { activatedPersonalityId: null },
    });
  }

  await tx.personality.update({
    where: { id: personalityId },
    data: {
      ownerId: sentinelId,
      originalOwnerDiscordId: null,
      closedToNewUsers: true,
    },
  });

  return {
    deletedCounts: {
      conversationHistory,
      memories,
      pendingMemories,
      channelSettings: ownedActivations.length,
      aliases: aliasResult.count,
    },
    clearedChannelIds: ownedActivations.map(row => row.channelId),
  };
}

// --- Handler Factories ---

function createPreviewHandler(prisma: PrismaClient) {
  return async (req: ProvisionedRequest, res: Response) => {
    const slug = getParam(req.params.slug);
    if (slug === undefined || slug === '') {
      return sendError(res, ErrorResponses.validationError('slug is required'));
    }

    const resolved = await resolvePersonalityForDelete<{
      id: string;
      name: string;
      ownerId: string;
    }>({
      prisma,
      req,
      slug,
      res,
      select: { id: true, name: true, ownerId: true },
    });
    if (resolved === null) {
      return;
    }
    const { personality, callerIsOwner } = resolved;
    // Read-only route (`safeRead`): derive the deterministic sentinel UUID in
    // memory without invoking the write-side sentinel bootstrap CTE.
    const sentinelId = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);
    const reach = await countCrossUserReach(prisma, personality.ownerId, [personality.id]);
    const otherUsersWithData = reach.get(personality.id) ?? 0;
    const willRetain =
      callerIsOwner && personality.ownerId !== sentinelId && otherUsersWithData > 0;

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
 * Execute the transactional half of personality delete: for primary-owner
 * deletes of non-held characters, re-check cross-user reach inside the
 * transaction and either retain+close on the holding account or hard-delete
 * the character completely. Bot-owner moderation/held deletes hard-delete.
 */
async function executeDeleteTransaction(params: {
  prisma: PrismaClient;
  personality: DeletePersonalityRow;
  callerUserId: string;
  callerIsOwner: boolean;
  sentinelId: string;
}): Promise<DeleteTransactionOutcome> {
  const { prisma, personality, callerUserId, callerIsOwner, sentinelId } = params;
  const baseTxOptions = mainPoolTransactionOptions();
  const txOptions = {
    ...baseTxOptions,
    timeout: Math.max(baseTxOptions.timeout, DELETION_TX_TIMEOUT_MS),
  };

  return prisma.$transaction(async tx => {
    if (callerIsOwner && personality.ownerId !== sentinelId) {
      // Re-checking reach inside the transaction closes the preview-to-confirm
      // gap. Under Postgres READ COMMITTED, a concurrent write committed
      // between this reach query and `personality.delete` remains a narrow
      // accepted window.
      const reach = await countCrossUserReach(tx, personality.ownerId, [personality.id]);
      const otherUsersWithData = reach.get(personality.id) ?? 0;

      if (otherUsersWithData > 0) {
        const { deletedCounts, clearedChannelIds } = await retainSharedPersonality(
          tx,
          personality.id,
          callerUserId,
          sentinelId
        );
        return { retained: true, deletedCounts, clearedChannelIds };
      }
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
      clearedChannelIds: [],
    };
  }, txOptions);
}

function createDeleteHandler(deps: RouteDeps) {
  const { prisma, cacheInvalidationService, channelActivationInvalidation } = deps;
  return async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const slug = getParam(req.params.slug);
    if (slug === undefined || slug === '') {
      return sendError(res, ErrorResponses.validationError('slug is required'));
    }

    const resolved = await resolvePersonalityForDelete<DeletePersonalityRow>({
      prisma,
      req,
      slug,
      res,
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
    });
    if (resolved === null) {
      return;
    }
    const { personality, callerUserId, callerIsOwner } = resolved;

    // Only bootstrap the holding account when the caller can enter the retain
    // path; bot-owner moderation/held hard-deletes derive the UUID in memory.
    const sentinelId = callerIsOwner
      ? await ensureOrphanSentinel(prisma)
      : generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);

    const outcome = await executeDeleteTransaction({
      prisma,
      personality,
      callerUserId,
      callerIsOwner,
      sentinelId,
    });

    if (!outcome.retained) {
      await deleteAllAvatarVersions(slug, 'Personality delete');
      await enqueueVoiceCleanup(deps.aiQueue, [slug]);
    }
    await invalidateCacheSafely(cacheInvalidationService, personality.id);
    await invalidateChannelActivationsSafely(
      channelActivationInvalidation,
      outcome.clearedChannelIds
    );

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
  asyncHandler(createDeleteHandler(deps));
