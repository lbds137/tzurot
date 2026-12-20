/**
 * Transactional group commit for fact extraction (TASK-1787).
 *
 * Writes all facts + supersession marks for one persona-scoped episode group
 * in the SAME database transaction as stamping `memories.facts_extracted_at`.
 * Zero-result groups pass `facts: []` and still stamp `facts_extracted_at` so
 * later backfills do not re-run them. Any error mid-commit rolls back the
 * entire group (facts, supersessions, and stamps) so a retry starts clean.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { generateMemoryFactUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { createLogger } from '@tzurot/common-types/utils/logger';

const logger = createLogger('factGroupCommit');

/** Input for a new fact write. */
export interface NewFact {
  personalityId: string;
  personaId: string | null;
  statement: string;
  entityTags: string[];
  salience: number;
  isFiction: boolean;
  sourceMemoryIds: string[];
  extractionJobId: string;
  /** When the fact's EVIDENCE is from (newest source episode's createdAt), not
   * when the extractor ran. A bulk backfill of months-old episodes must not
   * mint facts that look fresh to the recency tiebreak — 57% of the store once
   * carried write-time stamps months newer than their sources. */
  validFrom: Date;
}

/** One extracted fact with its precomputed embedding and supersession targets. */
export interface PreparedFact {
  fact: NewFact;
  supersededIds: string[];
  embedding: number[];
}

/** Input to {@link commitExtractionGroup}. */
export interface CommitExtractionGroupInput {
  personalityId: string;
  personaId: string | null;
  memoryIds: string[];
  facts: PreparedFact[];
  /** Explicit deliberate re-extraction: atomically replaces prior observed
   * unlocked facts citing `memoryIds` instead of skipping or adding to them. */
  forceReextract?: boolean;
  /** Override timestamp (defaults to `new Date()`). */
  now?: Date;
}

/** Outcome of {@link commitExtractionGroup}. */
export interface CommitExtractionGroupResult {
  /** Number of episode rows whose `facts_extracted_at` was stamped. */
  claimedCount: number;
  /** Number of fact rows upserted in the transaction. */
  writtenCount: number;
}

/**
 * Thrown inside the group transaction when a concurrent worker already stamped
 * a strict subset of `memoryIds`. Throwing rolls back the partial claim so no
 * facts citing already-extracted episodes are written; a retry re-queries
 * `facts_extracted_at IS NULL` and processes only the remaining episodes.
 */
export class ConcurrentExtractionConflictError extends Error {
  constructor(
    public readonly requestedIds: readonly string[],
    public readonly claimedIds: readonly string[]
  ) {
    super(
      `Concurrent extraction conflict: claimed ${claimedIds.length} of ${requestedIds.length} episodes`
    );
    this.name = 'ConcurrentExtractionConflictError';
  }
}

/**
 * Shared raw SQL for upserting one `memory_facts` row with revival semantics.
 * Used by {@link commitExtractionGroup} (production extraction) and
 * {@link FactStore.writeFactWithSupersessions} (single-fact / test-seeding
 * helper) so there is a single source of truth.
 *
 * When `options.mergeActiveSources` is true (used by `forceReextract`), a
 * conflict against an already-active, non-locked, non-forgotten, non-corrected
 * row merges `EXCLUDED.source_memory_ids` into `memory_facts.source_memory_ids`
 * so re-asserting a multi-group fact preserves provenance after the strip pass.
 */
export function buildFactUpsertSql(
  id: string,
  fact: NewFact,
  embedding: number[],
  now: Date,
  options?: { mergeActiveSources?: boolean }
): Prisma.Sql {
  const embeddingVector = `[${embedding.join(',')}]`;
  const conflictClause =
    options?.mergeActiveSources === true
      ? Prisma.sql`
        ON CONFLICT (id) DO UPDATE SET
          superseded_at = CASE
            WHEN memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted'
            THEN NULL ELSE memory_facts.superseded_at END,
          superseded_by_id = CASE
            WHEN memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted'
            THEN NULL ELSE memory_facts.superseded_by_id END,
          visibility = CASE
            WHEN memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted'
            THEN 'normal' ELSE memory_facts.visibility END,
          entity_tags = EXCLUDED.entity_tags,
          salience = EXCLUDED.salience,
          valid_from = CASE
            WHEN memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted'
            THEN EXCLUDED.valid_from ELSE memory_facts.valid_from END,
          source_memory_ids = CASE
            WHEN memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted'
            THEN EXCLUDED.source_memory_ids
            ELSE ARRAY(
              SELECT DISTINCT elem
              FROM unnest(memory_facts.source_memory_ids || EXCLUDED.source_memory_ids) AS elem
            ) END,
          extraction_job_id = EXCLUDED.extraction_job_id,
          updated_at = EXCLUDED.updated_at
        WHERE memory_facts.forgotten = false
          AND memory_facts.is_locked = false
          AND memory_facts.tier != 'corrected'
      `
      : Prisma.sql`
        ON CONFLICT (id) DO UPDATE SET
          superseded_at = NULL,
          superseded_by_id = NULL,
          visibility = 'normal',
          salience = EXCLUDED.salience,
          valid_from = EXCLUDED.valid_from,
          source_memory_ids = EXCLUDED.source_memory_ids,
          extraction_job_id = EXCLUDED.extraction_job_id,
          updated_at = EXCLUDED.updated_at
        WHERE (memory_facts.superseded_at IS NOT NULL OR memory_facts.visibility = 'deleted')
          AND memory_facts.forgotten = false
          AND memory_facts.is_locked = false
          AND memory_facts.tier != 'corrected'
      `;

  return Prisma.join(
    [
      Prisma.sql`
        INSERT INTO memory_facts
          (id, personality_id, persona_id, pool, is_fiction, statement, embedding,
           entity_tags, salience, tier, valid_from, source_memory_ids, extraction_job_id,
           created_at, updated_at)
        VALUES
          (${id}::uuid, ${fact.personalityId}::uuid, ${fact.personaId}::uuid, 'private',
           ${fact.isFiction}, ${fact.statement}, `,
      Prisma.raw(`'${embeddingVector}'::vector`),
      Prisma.sql`,
           ${fact.entityTags}::text[], ${fact.salience}, 'observed', ${fact.validFrom}, ${fact.sourceMemoryIds}::text[],
           ${fact.extractionJobId}, ${now}, ${now})`,
      conflictClause,
    ],
    ''
  );
}

interface ReplacePriorObservedParams {
  personalityId: string;
  personaId: string | null;
  memoryIds: string[];
  /** Deterministic IDs re-asserted by the new pass: kept in place (updated via
   * upsert) so `superseded_by_id` pointers to them remain intact and no
   * spurious `sync_tombstones` delete fires. */
  reassertedIds: string[];
  now: Date;
}

/**
 * Replace active, visible, unlocked, non-forgotten observed facts citing
 * `memoryIds` inside an active transaction: skips facts whose deterministic id
 * is re-asserted by the new pass (so supersession chains pointing at them stay
 * intact), nulls dangling `superseded_by_id` pointers (without clearing
 * `superseded_at` — supersession is forward-only per schema.prisma) before
 * deleting non-reasserted group-exclusive rows, and strips `memoryIds` from
 * active rows that also cite episodes outside the group.
 * Already-superseded history and soft-deleted rows are left intact.
 */
async function replacePriorObservedFacts(
  tx: Prisma.TransactionClient,
  params: ReplacePriorObservedParams
): Promise<number> {
  const { personalityId, personaId, memoryIds, reassertedIds, now } = params;
  const personaPredicate =
    personaId === null
      ? Prisma.sql`persona_id IS NULL`
      : Prisma.sql`persona_id = ${personaId}::uuid`;
  const skipReasserted =
    reassertedIds.length > 0
      ? Prisma.sql`AND NOT (id = ANY(${reassertedIds}::uuid[]))`
      : Prisma.empty;

  const oldRows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id
    FROM memory_facts
    WHERE personality_id = ${personalityId}::uuid
      AND ${personaPredicate}
      AND tier = 'observed'
      AND is_locked = false
      AND forgotten = false
      AND superseded_at IS NULL
      AND visibility = 'normal'
      AND cardinality(source_memory_ids) > 0
      AND source_memory_ids <@ ${memoryIds}::text[]
      ${skipReasserted}
  `;

  if (oldRows.length > 0) {
    const oldIds = oldRows.map(r => r.id);
    // Explicit equivalent of the FK's ON DELETE SET NULL — clears dangling
    // pointers without reviving superseded rows (schema.prisma: supersession
    // chain is forward-only; never un-supersede).
    await tx.$executeRaw`
      UPDATE memory_facts
      SET superseded_by_id = NULL
      WHERE superseded_by_id = ANY(${oldIds}::uuid[])
    `;
    await tx.$executeRaw`
      DELETE FROM memory_facts
      WHERE id = ANY(${oldIds}::uuid[])
    `;
  }

  // Remaining active observed rows that cite BOTH an episode in this group AND
  // an episode outside it lose only this group's episode ids. If the new pass
  // re-asserts the same statement, buildFactUpsertSql merges them back in.
  await tx.$executeRaw`
    UPDATE memory_facts
    SET source_memory_ids = ARRAY(
          SELECT elem FROM unnest(source_memory_ids) AS elem
          WHERE NOT (elem = ANY(${memoryIds}::text[]))
        ),
        updated_at = ${now}
    WHERE personality_id = ${personalityId}::uuid
      AND ${personaPredicate}
      AND tier = 'observed'
      AND is_locked = false
      AND forgotten = false
      AND superseded_at IS NULL
      AND visibility = 'normal'
      AND source_memory_ids && ${memoryIds}::text[]
      ${skipReasserted}
  `;

  return oldRows.length;
}

/**
 * Atomically stamp `memories.facts_extracted_at` and write all prepared facts
 * + supersession marks for one episode group.
 */
export async function commitExtractionGroup(
  prisma: PrismaClient,
  input: CommitExtractionGroupInput
): Promise<CommitExtractionGroupResult> {
  const { personalityId, personaId, memoryIds, facts, forceReextract = false } = input;
  if (memoryIds.length === 0) {
    return { claimedCount: 0, writtenCount: 0 };
  }
  const now = input.now ?? new Date();
  const preparedWithIds = facts.map(prepared => ({
    ...prepared,
    id: generateMemoryFactUuid(
      prepared.fact.personalityId,
      prepared.fact.personaId,
      prepared.fact.statement
    ),
  }));
  const reassertedIds = preparedWithIds.map(p => p.id);

  const result = await prisma.$transaction(
    async tx => {
      if (forceReextract) {
        const replaced = await replacePriorObservedFacts(tx, {
          personalityId,
          personaId,
          memoryIds,
          reassertedIds,
          now,
        });
        logger.debug(
          { personalityId, personaId, replaced, episodeCount: memoryIds.length },
          'Cleared prior observed facts for explicit re-extraction'
        );
      }

      // Raw SQL so updated_at is NEVER bumped (facts_extracted_at is
      // operational bookkeeping, not a user content edit).
      const claimed = forceReextract
        ? await tx.$queryRaw<{ id: string }[]>`
            UPDATE memories
            SET facts_extracted_at = ${now}
            WHERE id = ANY(${memoryIds}::uuid[])
            RETURNING id
          `
        : await tx.$queryRaw<{ id: string }[]>`
            UPDATE memories
            SET facts_extracted_at = ${now}
            WHERE id = ANY(${memoryIds}::uuid[])
              AND facts_extracted_at IS NULL
            RETURNING id
          `;

      if (!forceReextract) {
        if (claimed.length === 0) {
          return { claimedCount: 0, writtenCount: 0 };
        }
        if (claimed.length < memoryIds.length) {
          throw new ConcurrentExtractionConflictError(
            memoryIds,
            claimed.map(r => r.id)
          );
        }
      }

      let writtenCount = 0;
      for (const { id, fact, supersededIds, embedding } of preparedWithIds) {
        const affected = await tx.$executeRaw(
          buildFactUpsertSql(id, fact, embedding, now, { mergeActiveSources: forceReextract })
        );
        writtenCount += affected;
        const targetIds = supersededIds.filter(sid => sid !== id);
        if (targetIds.length > 0) {
          await tx.memoryFact.updateMany({
            // DB-level protection guard: extraction must NEVER self-supersede
            // or auto-supersede a user-locked fact or a user-authored correction.
            where: {
              id: { in: targetIds, not: id },
              supersededAt: null,
              isLocked: false,
              forgotten: false,
              tier: { not: 'corrected' },
            },
            data: { supersededAt: now, supersededById: id },
          });
        }
      }

      return { claimedCount: claimed.length, writtenCount };
    },
    { timeout: 15_000 }
  );

  logger.debug(
    {
      personalityId,
      personaId,
      claimedCount: result.claimedCount,
      writtenCount: result.writtenCount,
      forceReextract,
    },
    'Committed extraction group'
  );
  return result;
}
