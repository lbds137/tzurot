/**
 * Helpers for sweeping third-party facts about a deleted account and recording
 * temporary salted name-hash suppressions so late extraction of other users'
 * pre-deletion episodes does not recreate those facts.
 */

import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';
import { type Prisma } from '@tzurot/common-types/services/prisma';
import {
  generateErasedNameSalt,
  hashErasedEntityName,
} from '@tzurot/common-types/utils/erasedEntityNames';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Find surviving character (`personality_id`) IDs that the departing account
 * had talked to (memories, conversation_history, or memory_facts), excluding
 * unused owned characters being deleted with the account.
 */
export async function findTalkedPersonalityIds(
  tx: Prisma.TransactionClient,
  personaIds: readonly string[],
  deletedIds: readonly string[]
): Promise<string[]> {
  if (personaIds.length === 0) {
    return [];
  }
  const rows = await tx.$queryRaw<{ personalityId: string }[]>`
    SELECT DISTINCT personality_id AS "personalityId"
    FROM (
      SELECT m.personality_id FROM memories m WHERE m.persona_id = ANY(${[...personaIds]}::uuid[])
      UNION
      SELECT ch.personality_id FROM conversation_history ch WHERE ch.persona_id = ANY(${[...personaIds]}::uuid[])
      UNION
      SELECT f.personality_id FROM memory_facts f WHERE f.persona_id = ANY(${[...personaIds]}::uuid[])
    ) talked
    WHERE NOT (personality_id = ANY(${[...deletedIds]}::uuid[]))
  `;
  return rows.map(row => row.personalityId);
}

/**
 * Delete facts about the departing user under any scope:
 * - `user:<name>` across every character
 * - `person:<name>` only on characters in `talkedPersonalityIds`
 *
 * Per tag, a match does not count when the fact sits under another user's
 * persona and that user goes by the same name (username, persona name, or
 * preferred name); a fact is deleted when at least one matching tag counts.
 */
export async function sweepFactsByEntityTags(
  tx: Prisma.TransactionClient,
  args: {
    userId: string;
    normalizedNames: readonly string[];
    talkedPersonalityIds: readonly string[];
  }
): Promise<number> {
  const { userId, normalizedNames, talkedPersonalityIds } = args;
  if (normalizedNames.length === 0) {
    return 0;
  }
  const userTagList = normalizedNames.map(name => `user:${name}`);
  const personTagList = normalizedNames.map(name => `person:${name}`);
  return tx.$executeRaw`
    DELETE FROM memory_facts f
    WHERE EXISTS (
      SELECT 1 FROM unnest(f.entity_tags) AS t(tag)
      WHERE (
        lower(t.tag) = ANY(${userTagList}::text[])
        OR (
          f.personality_id = ANY(${[...talkedPersonalityIds]}::uuid[])
          AND lower(t.tag) = ANY(${personTagList}::text[])
        )
      )
        AND NOT EXISTS (
          SELECT 1
          FROM personas holder
          JOIN users u ON u.id = holder.owner_id AND u.id <> ${userId}::uuid
          JOIN personas named ON named.owner_id = u.id
          WHERE holder.id = f.persona_id
            AND lower(substr(t.tag, position(':' IN t.tag) + 1)) IN (
              lower(u.username),
              lower(named.name),
              lower(named.preferred_name)
            )
        )
    )
  `;
}

/**
 * Persist a 90-day per-erasure salted SHA-256 hash row inside the deletion
 * transaction so rolled-back deletions never leave phantom suppressions.
 */
export async function recordErasedEntitySuppression(
  tx: Prisma.TransactionClient,
  args: {
    normalizedNames: readonly string[];
    talkedPersonalityIds: readonly string[];
    erasedAt?: Date;
  }
): Promise<void> {
  const { normalizedNames, talkedPersonalityIds, erasedAt = new Date() } = args;
  if (normalizedNames.length === 0) {
    return;
  }
  const salt = generateErasedNameSalt();
  const nameHashes = normalizedNames.map(name => hashErasedEntityName(salt, name));
  const expiresAt = new Date(
    erasedAt.getTime() + CLEANUP_DEFAULTS.DAYS_TO_KEEP_ERASED_ENTITY_SUPPRESSIONS * DAY_MS
  );
  await tx.erasedEntitySuppression.create({
    data: {
      salt,
      nameHashes,
      talkedPersonalityIds: [...talkedPersonalityIds],
      erasedAt,
      expiresAt,
    },
  });
}
