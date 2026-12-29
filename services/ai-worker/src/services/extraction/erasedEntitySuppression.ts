/**
 * Post-erasure fact suppression and TTL cleanup.
 *
 * When an account is deleted, `AccountDeletionService` writes a 90-day
 * per-erasure salted SHA-256 name-hash record (`erased_entity_suppressions`).
 * Extraction checks newly parsed facts against unexpired records whose
 * `erasedAt >= group.oldestSourceAt`, dropping matching `user:<name>` tags
 * everywhere and `person:<name>` tags on characters the deleted user talked
 * to, while honoring the same namesake guard as deletion itself.
 */

import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  buildNormalizedAccountNames,
  hashErasedEntityName,
  parseSuppressionEntityTag,
  type SuppressionEntityTagKind,
} from '@tzurot/common-types/utils/erasedEntityNames';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('erasedEntitySuppression');

/**
 * Defensive upper bound on active 90-day suppression rows read per group.
 * Hitting this cap logs a warning and fails open: the oldest matching rows
 * beyond the cap are truncated rather than blocking extraction.
 */
export const ACTIVE_SUPPRESSION_QUERY_CAP = 500;

export interface ActiveErasedEntitySuppression {
  salt: string;
  nameHashes: string[];
  talkedPersonalityIds: string[];
  erasedAt: Date;
}

export interface GroupSuppressionContext {
  suppressions: ActiveErasedEntitySuppression[];
  /** Lowercased username + persona names + preferred names of the holding persona's owner. */
  holderNames: Set<string>;
}

/**
 * Load unexpired suppression rows applicable to an episode group (where
 * `erasedAt >= oldestSourceAt`), plus the holding persona owner's names for
 * the namesake guard. Truncates at `ACTIVE_SUPPRESSION_QUERY_CAP` (fail-open
 * with a warning log).
 */
export async function loadSuppressionContextForGroup(
  prisma: PrismaClient,
  personaId: string | null,
  oldestSourceAt: Date,
  now: Date = new Date()
): Promise<GroupSuppressionContext> {
  const rows = await prisma.erasedEntitySuppression.findMany({
    where: { expiresAt: { gt: now }, erasedAt: { gte: oldestSourceAt } },
    select: {
      salt: true,
      nameHashes: true,
      talkedPersonalityIds: true,
      erasedAt: true,
    },
    orderBy: { erasedAt: 'desc' },
    take: ACTIVE_SUPPRESSION_QUERY_CAP,
  });

  if (rows.length === ACTIVE_SUPPRESSION_QUERY_CAP) {
    logger.warn(
      { cap: ACTIVE_SUPPRESSION_QUERY_CAP },
      'Active erased-entity suppression query hit row cap'
    );
  }

  if (rows.length === 0) {
    return { suppressions: [], holderNames: new Set() };
  }

  if (personaId === null) {
    return { suppressions: rows, holderNames: new Set() };
  }

  const holder = await prisma.persona.findUnique({
    where: { id: personaId },
    select: {
      owner: {
        select: {
          username: true,
          ownedPersonas: { select: { name: true, preferredName: true } },
        },
      },
    },
  });

  const holderNames = new Set(
    holder?.owner
      ? buildNormalizedAccountNames(holder.owner.username, holder.owner.ownedPersonas)
      : []
  );

  return { suppressions: rows, holderNames };
}

/**
 * Return the matched tag kind (`'user'` or `'person'`) if any tag in
 * `entityTags` matches an active erasure suppression for `personalityId` and
 * is not protected by the holding owner's namesake set; otherwise `null`.
 */
export function matchSuppressedTagKind(
  entityTags: readonly string[],
  personalityId: string,
  ctx: GroupSuppressionContext
): SuppressionEntityTagKind | null {
  if (ctx.suppressions.length === 0) {
    return null;
  }

  for (const tag of entityTags) {
    const parsed = parseSuppressionEntityTag(tag);
    if (parsed === null || ctx.holderNames.has(parsed.name)) {
      continue;
    }

    for (const entry of ctx.suppressions) {
      if (parsed.kind === 'person' && !entry.talkedPersonalityIds.includes(personalityId)) {
        continue;
      }
      if (entry.nameHashes.includes(hashErasedEntityName(entry.salt, parsed.name))) {
        return parsed.kind;
      }
    }
  }

  return null;
}

/**
 * Filter parsed facts against active 90-day erasure suppressions, logging each
 * dropped fact with its tag kind (never plaintext names or content).
 */
export async function filterUnsuppressedFacts<T extends { entityTags: readonly string[] }>(params: {
  prisma: PrismaClient;
  personalityId: string;
  personaId: string | null;
  oldestSourceAt: Date;
  episodeCount: number;
  facts: T[];
}): Promise<T[]> {
  const { prisma, personalityId, personaId, oldestSourceAt, episodeCount, facts } = params;
  if (facts.length === 0) {
    return facts;
  }
  const suppressionCtx = await loadSuppressionContextForGroup(prisma, personaId, oldestSourceAt);
  return facts.filter(fact => {
    const suppressedKind = matchSuppressedTagKind(fact.entityTags, personalityId, suppressionCtx);
    if (suppressedKind !== null) {
      logger.info(
        { personalityId, personaId, tagKind: suppressedKind, episodeCount },
        'Extracted fact dropped — subject matches a recently deleted account'
      );
      return false;
    }
    return true;
  });
}

/** Hard-delete expired suppression records (daily scheduled retention sweep). */
export async function cleanupExpiredErasedEntitySuppressions(
  prisma: PrismaClient,
  now: Date = new Date()
): Promise<{ deletedCount: number }> {
  const result = await prisma.erasedEntitySuppression.deleteMany({
    where: { expiresAt: { lt: now } },
  });
  if (result.count > 0) {
    logger.info({ deletedCount: result.count }, 'Purged expired erased-entity suppression rows');
  }
  return { deletedCount: result.count };
}
