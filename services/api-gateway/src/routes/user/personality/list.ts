/**
 * GET /api/user/personality
 * List all personalities visible to the user
 */

import { type Response, type RequestHandler } from 'express';
import { StatusCodes } from 'http-status-codes';
import {
  type PersonalitySummary,
  PERSONALITY_LIST_SELECT,
} from '@tzurot/common-types/schemas/api/personality';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import { computePersonalityPermissions } from '@tzurot/common-types/utils/permissions';
import { asyncHandler } from '../../../utils/asyncHandler.js';
import { resolveProvisionedUserId } from '../../../utils/resolveProvisionedUserId.js';
import { sendCustomSuccess } from '../../../utils/responseHelpers.js';
import type { ProvisionedRequest } from '../../../types.js';
import type { RouteDeps } from '../../routeDeps.js';

const logger = createLogger('user-personality-list');

/** Raw personality from database query */
interface RawPersonality {
  id: string;
  name: string;
  displayName: string | null;
  slug: string;
  ownerId: string;
  isPublic: boolean;
  tags: string[];
  owner: { discordId: string };
}

/**
 * Convert raw personality to PersonalitySummary
 *
 * @param p - Raw personality from database
 * @param requestingUserId - Internal user ID of the requester (null if not in DB)
 * @param discordUserId - Discord ID of the requester (for admin check)
 */
function toSummary(
  p: RawPersonality,
  requestingUserId: string | null,
  discordUserId: string
): PersonalitySummary {
  // isOwned is truthful: did this user create the personality?
  const isOwned = requestingUserId !== null && p.ownerId === requestingUserId;

  return {
    id: p.id,
    name: p.name,
    displayName: p.displayName,
    slug: p.slug,
    isOwned,
    isPublic: p.isPublic,
    ownerId: p.ownerId,
    ownerDiscordId: p.owner.discordId,
    tags: p.tags,
    permissions: computePersonalityPermissions(p.ownerId, requestingUserId, discordUserId),
  };
}

/**
 * Fetch all personalities for admin user
 * Admin sees all personalities with correct isOwned (truthful) but canEdit: true
 */
async function fetchAdminPersonalities(
  prisma: PrismaClient,
  requestingUserId: string,
  discordUserId: string
): Promise<PersonalitySummary[]> {
  const all = await prisma.personality.findMany({
    select: PERSONALITY_LIST_SELECT,
    orderBy: { name: 'asc' },
    take: 500, // Bounded query - Discord autocomplete shows max 25 anyway
  });
  return all.map(p => toSummary(p, requestingUserId, discordUserId));
}

/**
 * Fetch personalities visible to regular user
 */
async function fetchUserPersonalities(
  prisma: PrismaClient,
  userId: string,
  discordUserId: string
): Promise<PersonalitySummary[]> {
  // Get open public personalities
  const openPublicPersonalities = await prisma.personality.findMany({
    where: { isPublic: true, closedToNewUsers: false },
    select: PERSONALITY_LIST_SELECT,
    orderBy: { name: 'asc' },
    take: 500, // Bounded query - prevents OOM with large datasets
  });

  // Get closed public personalities this user already has access to (owner,
  // co-owner, or existing memories/history/facts)
  const closedPublicPersonalities = await prisma.personality.findMany({
    where: {
      isPublic: true,
      closedToNewUsers: true,
      OR: [
        { ownerId: userId },
        { owners: { some: { userId } } },
        { memories: { some: { persona: { ownerId: userId } } } },
        { conversationHistory: { some: { persona: { ownerId: userId } } } },
        { memoryFacts: { some: { persona: { ownerId: userId } } } },
      ],
    },
    select: PERSONALITY_LIST_SELECT,
    orderBy: { name: 'asc' },
    take: 500, // Bounded query - prevents OOM with large datasets
  });

  const ownedIds = await prisma.personalityOwner.findMany({
    where: { userId },
    select: { personalityId: true },
    take: 100, // Bounded query - users rarely own many personalities
  });

  const ownedIdSet = new Set(ownedIds.map(o => o.personalityId));

  const userOwnedPersonalities = await prisma.personality.findMany({
    where: {
      isPublic: false,
      OR: [{ ownerId: userId }, { id: { in: Array.from(ownedIdSet) } }],
    },
    select: PERSONALITY_LIST_SELECT,
    orderBy: { name: 'asc' },
    take: 100, // Bounded query - users rarely own many private personalities
  });

  // Combine, deduplicate by ID, and sort alphabetically by name
  const seenIds = new Set<string>();
  const combined: RawPersonality[] = [];
  for (const personality of [
    ...openPublicPersonalities,
    ...closedPublicPersonalities,
    ...userOwnedPersonalities,
  ]) {
    if (!seenIds.has(personality.id)) {
      seenIds.add(personality.id);
      combined.push(personality);
    }
  }
  combined.sort((a, b) => a.name.localeCompare(b.name));

  return combined.map(p => toSummary(p, userId, discordUserId));
}

/**
 * GET /api/user/personality — List all personalities visible to the user
 * (public + user-owned for regular users; all for admins).
 */
export const handleListPersonalities = (deps: RouteDeps): RequestHandler => {
  const { prisma } = deps;
  return asyncHandler(async (req: ProvisionedRequest, res: Response) => {
    const discordUserId = req.userId;
    const isAdmin = isBotOwner(discordUserId);

    const userId = resolveProvisionedUserId(req);

    if (isAdmin) {
      const personalities = await fetchAdminPersonalities(prisma, userId, discordUserId);
      logger.info(
        { discordUserId, isAdmin: true, totalCount: personalities.length },
        'Listed all personalities (admin)'
      );
      return sendCustomSuccess(res, { personalities }, StatusCodes.OK);
    }

    const personalities = await fetchUserPersonalities(prisma, userId, discordUserId);
    logger.info({ discordUserId, totalCount: personalities.length }, 'Listed personalities');
    sendCustomSuccess(res, { personalities }, StatusCodes.OK);
  });
};
