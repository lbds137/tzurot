/**
 * Personality Route Helpers
 * Shared utility functions for personality CRUD operations
 */

import type { Response } from 'express';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { isBotOwner } from '@tzurot/common-types/utils/ownerMiddleware';
import { resolveProvisionedUserId } from '../../../utils/resolveProvisionedUserId.js';
import type { ProvisionedRequest } from '../../../types.js';
import { sendError } from '../../../utils/responseHelpers.js';
import { ErrorResponses } from '../../../utils/errorResponses.js';

/**
 * Options for checking if user can view a personality
 */
interface CanUserViewPersonalityOptions {
  /** Prisma client instance */
  prisma: PrismaClient;
  /** Internal database user ID (null if not found) */
  userId: string | null;
  /** Personality ID to check */
  personalityId: string;
  /** Whether the personality is public */
  isPublic: boolean;
  /** Whether the personality is closed to new users (retained on holding account) */
  closedToNewUsers: boolean;
  /** Owner ID of the personality */
  ownerId: string;
  /** Discord user ID (for bot owner check) */
  discordUserId: string;
}

/**
 * Options for checking if user can edit a personality
 */
interface CanUserEditPersonalityOptions {
  /** Prisma client instance */
  prisma: PrismaClient;
  /** Internal database user ID */
  userId: string;
  /** Personality ID to check */
  personalityId: string;
  /** Owner ID the caller already loaded; when omitted the row is fetched by id */
  ownerId?: string;
  /** Discord user ID (for bot owner check) */
  discordUserId?: string;
}

/**
 * Check if user can edit a personality (owns it directly or via PersonalityOwner)
 * Bot owner can edit any personality.
 *
 * Passing an `ownerId` the caller already loaded skips the personality row read;
 * omitting it makes this helper fetch the row by id. The skip is pinned by the
 * "skips the personality fetch when ownerId is supplied" tests in helpers.test.ts.
 */
export async function canUserEditPersonality(
  options: CanUserEditPersonalityOptions
): Promise<boolean> {
  const { prisma, userId, personalityId, ownerId, discordUserId } = options;

  // Bot owner bypass - can edit any personality
  if (discordUserId !== undefined && isBotOwner(discordUserId)) {
    return true;
  }

  let resolvedOwnerId = ownerId;
  if (resolvedOwnerId === undefined) {
    // Single query to check both direct ownership and PersonalityOwner table
    const personality = await prisma.personality.findUnique({
      where: { id: personalityId },
      select: { ownerId: true },
      // Note: We can't nest relations in select, so we do a separate check
    });

    if (personality === null) {
      return false;
    }

    resolvedOwnerId = personality.ownerId;
  }

  // Check direct ownership first (most common case)
  if (resolvedOwnerId === userId) {
    return true;
  }

  // Check PersonalityOwner table for co-ownership
  const ownerEntry = await prisma.personalityOwner.findUnique({
    where: {
      personalityId_userId: {
        personalityId,
        userId,
      },
    },
  });

  return ownerEntry !== null;
}

/**
 * Check whether `userId` already has any data (memories, conversation history,
 * or extracted facts) with `personalityId` under any of their personas.
 * Single-source rule matching `crossUserReach.ts` and `PersonalityLoader.buildAccessFilter`.
 */
export async function hasUserDataWithPersonality(
  prisma: PrismaClient,
  userId: string,
  personalityId: string
): Promise<boolean> {
  const where = { personalityId, persona: { ownerId: userId } };
  const [memory, history, fact] = await Promise.all([
    prisma.memory.findFirst({ where, select: { id: true } }),
    prisma.conversationHistory.findFirst({ where, select: { id: true } }),
    prisma.memoryFact.findFirst({ where, select: { id: true } }),
  ]);
  return memory !== null || history !== null || fact !== null;
}

/**
 * Prisma where-clause for all personalities visible to `userId` (open public,
 * owned/co-owned, or closed public with existing user data). Mirrors
 * `PersonalityLoader.buildAccessFilter` so alias shadow probes agree with the
 * resolver's visibility rules.
 */
export function buildUserVisiblePersonalityWhere(userId: string): Prisma.PersonalityWhereInput {
  return {
    OR: [
      { isPublic: true, closedToNewUsers: false },
      { ownerId: userId },
      { owners: { some: { userId } } },
      {
        isPublic: true,
        closedToNewUsers: true,
        OR: [
          { memories: { some: { persona: { ownerId: userId } } } },
          { conversationHistory: { some: { persona: { ownerId: userId } } } },
          { memoryFacts: { some: { persona: { ownerId: userId } } } },
        ],
      },
    ],
  };
}

/**
 * Check if user has view access to a personality
 * Access is granted if:
 * - User is bot owner (admin bypass)
 * - Personality is open public (isPublic && !closedToNewUsers)
 * - User owns the personality directly
 * - User is in PersonalityOwner table
 * - Personality is closed public (isPublic && closedToNewUsers) and user already has data with it
 */
export async function canUserViewPersonality(
  options: CanUserViewPersonalityOptions
): Promise<boolean> {
  const { prisma, userId, personalityId, isPublic, closedToNewUsers, ownerId, discordUserId } =
    options;

  // Bot owner can view any personality
  if (isBotOwner(discordUserId)) {
    return true;
  }

  // Open public personalities are viewable by everyone
  if (isPublic && !closedToNewUsers) {
    return true;
  }

  // Closed public and private personalities require an existing user
  if (userId === null) {
    return false;
  }

  // Check direct ownership
  if (ownerId === userId) {
    return true;
  }

  // Check PersonalityOwner table
  const ownerEntry = await prisma.personalityOwner.findUnique({
    where: {
      personalityId_userId: {
        personalityId,
        userId,
      },
    },
  });
  if (ownerEntry !== null) {
    return true;
  }

  // Closed public personalities remain visible to users who already have data with them.
  // Private personalities are owner/co-owner only (never data-holder).
  if (isPublic && closedToNewUsers) {
    return hasUserDataWithPersonality(prisma, userId, personalityId);
  }

  return false;
}

/**
 * A personality row as `requireVisiblePersonality` returns it: the fields the
 * visibility check needs plus `slug` and `name` for callers that log or key
 * on them.
 */
export interface VisiblePersonality {
  id: string;
  slug: string;
  name: string;
  ownerId: string;
  isPublic: boolean;
  closedToNewUsers: boolean;
}

/**
 * Load a personality by `where` (`{ id }` or `{ slug }`) and gate the caller
 * on VISIBILITY. Missing and invisible both 404 with the same shape so
 * existence never leaks; this function sends the 404 response itself and
 * returns null after doing so — the caller returns early on null.
 *
 * `where` must be a UNIQUE field: the lookup goes through `findUnique`,
 * which requires it. `{ id }` and `{ slug }` are both unique, so both are
 * accepted; a non-unique filter shape is a type error here.
 */
export async function requireVisiblePersonality(
  prisma: PrismaClient,
  req: ProvisionedRequest,
  res: Response,
  where: { id: string } | { slug: string }
): Promise<VisiblePersonality | null> {
  const personality = await prisma.personality.findUnique({
    where,
    select: {
      id: true,
      slug: true,
      name: true,
      ownerId: true,
      isPublic: true,
      closedToNewUsers: true,
    },
  });
  if (personality === null) {
    sendError(res, ErrorResponses.notFound('Personality'));
    return null;
  }

  const visible = await canUserViewPersonality({
    prisma,
    userId: resolveProvisionedUserId(req),
    personalityId: personality.id,
    isPublic: personality.isPublic,
    closedToNewUsers: personality.closedToNewUsers,
    ownerId: personality.ownerId,
    discordUserId: req.userId ?? '',
  });
  if (!visible) {
    sendError(res, ErrorResponses.notFound('Personality'));
    return null;
  }

  return personality;
}

/**
 * Options for resolvePersonalityForEdit.
 *
 * The generic type parameter T on the function must exactly match the shape
 * produced by `select`. Callers are on the honor system for this — TypeScript
 * can't infer T from a Prisma select clause, so the cast uses `as unknown as T`.
 */
interface ResolvePersonalityOptions {
  /** Prisma select clause — must include `id` and `ownerId` */
  select: Prisma.PersonalitySelect & { id: true; ownerId: true };
  /** Verb for the permission error message (default: 'edit') */
  action?: string;
}

interface ResolvePersonalityForEditParams {
  prisma: PrismaClient;
  req: ProvisionedRequest;
  slug: string;
  res: Response;
  options: ResolvePersonalityOptions;
}

/**
 * Resolve the current user's internal UUID, look up a personality by slug,
 * and verify edit permission. Sends appropriate error responses and returns
 * null if any check fails.
 *
 * Callers specify a Prisma select clause; the result personality is cast to T.
 * The select MUST include `id` and `ownerId` — enforced at the type level.
 *
 * This helper used to return a deliberate
 * HTTP 403 ("User not found") when the caller's Discord ID didn't resolve to
 * a users row. Every user-scoped route now runs behind
 * `requireProvisionedUser`, which either attaches `req.provisionedUserId`
 * directly or (during the shadow-mode window) delegates to
 * `getOrCreateUserShell` — both of which guarantee the user exists by the
 * time this helper runs. The only remaining path where `resolveProvisionedUserId`
 * could throw is infrastructure (DB down, $executeRaw failure during shell
 * creation). Those correctly surface as HTTP 500 via `asyncHandler`, which
 * is the right shape for infra errors; a 403 would misrepresent them as an
 * auth problem. If this guarantee ever changes (e.g., `requireProvisionedUser`
 * is loosened), this helper must grow its own try/catch again.
 */
export async function resolvePersonalityForEdit<T extends { id: string; ownerId: string }>(
  params: ResolvePersonalityForEditParams
): Promise<{ personality: T } | null> {
  const { prisma, req, slug, res, options } = params;
  const { select, action = 'edit' } = options;
  const discordUserId = req.userId;

  const userId = resolveProvisionedUserId(req);

  const personality = await prisma.personality.findUnique({ where: { slug }, select });
  if (personality === null) {
    sendError(res, ErrorResponses.notFound('Personality'));
    return null;
  }

  const canEdit = await canUserEditPersonality({
    prisma,
    userId,
    personalityId: (personality as { id: string }).id,
    ownerId: (personality as { ownerId: string }).ownerId,
    discordUserId,
  });
  if (!canEdit) {
    sendError(
      res,
      ErrorResponses.forbidden(`You do not have permission to ${action} this personality`)
    );
    return null;
  }

  // Cast through unknown: Prisma's full model type doesn't structurally overlap with T,
  // but the select clause ensures only the requested fields are present at runtime.
  return { personality: personality as unknown as T };
}

/**
 * GLOBAL alias rows (user_id IS NULL) that a character's name/slug shadows.
 * The resolver checks names/slugs before aliases, so any global alias equal
 * to either stops resolving — for everyone. Powers the warn-don't-block
 * `shadowedAliases` response field on create and rename. Personal aliases
 * are deliberately excluded: they belong to other users (privacy), and
 * their owners see the shadowed state in their own alias browse instead.
 */
export async function findShadowedGlobalAliases(
  prisma: PrismaClient,
  name: string,
  slug: string
): Promise<string[]> {
  const rows = await prisma.personalityAlias.findMany({
    where: {
      userId: null,
      alias: { in: [name, slug], mode: 'insensitive' },
    },
    select: { alias: true },
    orderBy: { alias: 'asc' },
    take: 25,
  });
  return rows.map(row => row.alias);
}
