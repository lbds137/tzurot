/**
 * Shared Prisma visibility where-clauses for personalities.
 *
 * Single source of truth for closed-character access gating across
 * `PersonalityLoader`, alias shadow probes, and personality list routes.
 */

import type { Prisma } from '@tzurot/common-types/services/prisma';

/**
 * Prisma where-clause for closed public personalities (`isPublic: true,
 * closedToNewUsers: true`) that `userId` may still access: direct owner,
 * co-owner, or a user who already has memories, conversation history, or
 * extracted facts with the character.
 */
export function buildClosedPublicUserAccessWhere(userId: string): Prisma.PersonalityWhereInput {
  return {
    isPublic: true,
    closedToNewUsers: true,
    OR: [
      { ownerId: userId },
      { owners: { some: { userId } } },
      { memories: { some: { persona: { ownerId: userId } } } },
      { conversationHistory: { some: { persona: { ownerId: userId } } } },
      { memoryFacts: { some: { persona: { ownerId: userId } } } },
    ],
  };
}

/**
 * Prisma where-clause for all personalities visible to `userId`:
 * open public, owned/co-owned (public or private), or closed public with
 * existing user data.
 */
export function buildUserVisiblePersonalityWhere(userId: string): Prisma.PersonalityWhereInput {
  return {
    OR: [
      { isPublic: true, closedToNewUsers: false },
      { ownerId: userId },
      { owners: { some: { userId } } },
      buildClosedPublicUserAccessWhere(userId),
    ],
  };
}
