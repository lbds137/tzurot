/**
 * History Context Resolver
 * Resolves user, personality, and persona context for history operations.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { getOrCreatePersonaResolver } from '@tzurot/identity';

const logger = createLogger('history-context');

interface HistoryContext {
  userId: string;
  personalityId: string;
  personaId: string;
  personaName: string;
  /** The character's display name (falls back to its name) — titles history views. */
  personalityName: string;
}

/**
 * Resolves history context from Discord user ID and personality slug.
 * Returns user, personality, and persona IDs for history operations.
 *
 * @param prisma - Prisma client
 * @param discordUserId - Discord user ID
 * @param personalitySlug - Personality slug
 * @param explicitPersonaId - Optional explicit persona ID (overrides resolution)
 * @returns History context or null if not found
 */
export async function resolveHistoryContext(
  prisma: PrismaClient,
  discordUserId: string,
  personalitySlug: string,
  explicitPersonaId?: string
): Promise<HistoryContext | null> {
  // Find user
  const user = await prisma.user.findFirst({
    where: { discordId: discordUserId },
  });

  if (!user) {
    return null;
  }

  // Find personality by slug
  const personality = await prisma.personality.findUnique({
    where: { slug: personalitySlug },
  });

  if (!personality) {
    return null;
  }

  // Resolve persona: use explicit ID or resolve via PersonaResolver
  let personaId: string;
  let personaName: string;
  if (
    explicitPersonaId !== undefined &&
    explicitPersonaId !== null &&
    explicitPersonaId.length > 0
  ) {
    // Verify the persona exists and belongs to this user
    const persona = await prisma.persona.findFirst({
      where: {
        id: explicitPersonaId,
        ownerId: user.id,
      },
    });
    if (!persona) {
      logger.warn(
        { discordUserId, explicitPersonaId },
        'Explicit persona not found or not owned by user'
      );
      return null;
    }
    personaId = explicitPersonaId;
    personaName = persona.name;
  } else {
    // Resolve persona using the resolver (considers personality override + user default).
    // Shares the process-wide, per-PrismaClient resolver instance (previously
    // a fresh one per call, so this path never served a cached persona) — now
    // correct because the gateway's persona cache-invalidation subscription
    // evicts this same shared instance on a persona change.
    const personaResolver = getOrCreatePersonaResolver(prisma);
    const resolved = await personaResolver.resolve(discordUserId, personality.id);
    if (resolved.source === 'system-default' || !resolved.config.personaId) {
      logger.warn({ discordUserId }, 'No persona found for user');
      return null;
    }
    personaId = resolved.config.personaId;
    personaName = resolved.config.personaName ?? 'Unknown';
  }

  return {
    userId: user.id,
    personalityId: personality.id,
    personaId,
    personaName,
    personalityName: personality.displayName ?? personality.name,
  };
}
