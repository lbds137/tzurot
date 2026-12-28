/**
 * BatchResolvers - Batch database resolution for user references.
 *
 * Resolves multiple user IDs in single database queries to avoid N+1 patterns.
 * Supports two lookup strategies: shapes.inc user IDs and Discord IDs.
 *
 * Extracted from UserReferenceResolver to reduce file size.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { ResolvedPersona } from './UserReferencePatterns.js';

const logger = createLogger('UserReferenceResolver');

/**
 * Batch resolve personas by shapes.inc user IDs
 *
 * Looks up multiple shapes user IDs in a single query and returns a map.
 */
export async function batchResolveByShapesUserIds(
  prisma: PrismaClient,
  shapesUserIds: string[]
): Promise<Map<string, ResolvedPersona>> {
  const result = new Map<string, ResolvedPersona>();
  if (shapesUserIds.length === 0) {
    return result;
  }

  try {
    const mappings = await prisma.shapesPersonaMapping.findMany({
      where: { shapesUserId: { in: shapesUserIds } },
      include: {
        persona: {
          select: {
            id: true,
            name: true,
            preferredName: true,
            pronouns: true,
            content: true,
          },
        },
      },
      take: shapesUserIds.length, // Bounded by input size
    });

    for (const mapping of mappings) {
      if (mapping.persona !== null) {
        result.set(mapping.shapesUserId, {
          personaId: mapping.persona.id,
          personaName: mapping.persona.preferredName ?? mapping.persona.name,
          preferredName: mapping.persona.preferredName,
          pronouns: mapping.persona.pronouns,
          content: mapping.persona.content ?? '',
        });
      }
    }
  } catch (error) {
    logger.error(
      { err: error, count: shapesUserIds.length },
      'Error batch resolving shapes user IDs'
    );
  }

  return result;
}

/**
 * Batch resolve personas by Discord user IDs
 *
 * Looks up multiple Discord user IDs in a single query and returns a map.
 */
export async function batchResolveByDiscordIds(
  prisma: PrismaClient,
  discordIds: string[]
): Promise<Map<string, ResolvedPersona>> {
  const result = new Map<string, ResolvedPersona>();
  if (discordIds.length === 0) {
    return result;
  }

  try {
    const users = await prisma.user.findMany({
      where: { discordId: { in: discordIds } },
      include: {
        defaultPersona: {
          select: {
            id: true,
            name: true,
            preferredName: true,
            pronouns: true,
            content: true,
          },
        },
      },
      take: discordIds.length, // Bounded by input size
    });

    for (const user of users) {
      if (user.defaultPersona !== null) {
        result.set(user.discordId, {
          personaId: user.defaultPersona.id,
          personaName: user.defaultPersona.preferredName ?? user.defaultPersona.name,
          preferredName: user.defaultPersona.preferredName,
          pronouns: user.defaultPersona.pronouns,
          content: user.defaultPersona.content ?? '',
        });
      }
    }
  } catch (error) {
    logger.error({ err: error, count: discordIds.length }, 'Error batch resolving Discord IDs');
  }

  return result;
}
