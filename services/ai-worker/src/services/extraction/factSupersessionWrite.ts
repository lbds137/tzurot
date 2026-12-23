/**
 * The one-fact write shared by the group commit and the single-fact helper,
 * plus the fact lookups that decide what a new fact may replace.
 *
 * The rule: the newest evidence wins, where a fact's evidence date is its
 * `valid_from`. A fact with older evidence than the one it conflicts with is
 * stored as history pointing at the newer fact; equal dates favour the fact
 * being written. Pinned by FactExtractionService.component.test.ts.
 *
 * A leaf module: it imports nothing from its siblings, so both write paths can
 * depend on it.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { queryRawWithExactVectorSearch } from '@tzurot/common-types/services/vectorSearch';
import { SUPERSESSION_CHAIN_MAX_DEPTH } from '../episodeSupersession.js';

/** Row ceiling for the forgotten-restatement lookup. */
const FORGOTTEN_MATCH_LIMIT = 5;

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

/** One extracted fact with its precomputed embedding and conflict targets. */
export interface PreparedFact {
  fact: NewFact;
  /** Unprotected facts this one conflicts with; retired when their evidence is
   * no newer than this fact's. */
  supersededIds: string[];
  /** Locked or corrected facts this one conflicts with. Never modified; a newer
   * one makes this fact history. */
  protectedConflictIds: string[];
  embedding: number[];
}

/** User protections extraction must honor when resolving supersession targets:
 * an explicit lock, or a user-authored correction (tier outranks the model). */
export function isProtectedFromAutoSupersession(fact: {
  isLocked: boolean;
  tier: string;
}): boolean {
  return fact.isLocked || fact.tier === 'corrected';
}

/**
 * Shared raw SQL for upserting one `memory_facts` row with revival semantics.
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

/**
 * Evidence date of the active fact at the end of a superseded row's chain, or
 * null when the row is absent or not superseded, or the chain reaches no active
 * fact in the same scope. Soft-deleted intermediates are walked past and a
 * forgotten node stops the walk, as in episodeSupersessionQuery.ts.
 */
async function findReplacementDate(
  tx: Prisma.TransactionClient,
  id: string,
  fact: NewFact
): Promise<Date | null> {
  const rows = await tx.$queryRaw<{ valid_from: Date }[]>`
    WITH RECURSIVE walk AS (
      SELECT id, superseded_by_id AS next_id, superseded_at, forgotten, visibility,
             personality_id, persona_id, valid_from, 0 AS depth, ARRAY[id]::uuid[] AS path
      FROM memory_facts
      WHERE id = ${id}::uuid AND superseded_at IS NOT NULL
      UNION ALL
      SELECT n.id, n.superseded_by_id, n.superseded_at, n.forgotten, n.visibility,
             n.personality_id, n.persona_id, n.valid_from, w.depth + 1, w.path || n.id
      FROM walk w
      JOIN memory_facts n ON n.id = w.next_id
      WHERE NOT w.forgotten
        AND NOT (w.next_id = ANY(w.path))
        AND w.depth < ${SUPERSESSION_CHAIN_MAX_DEPTH}
    )
    SELECT valid_from
    FROM walk
    WHERE depth > 0
      AND superseded_at IS NULL
      AND forgotten = false
      AND visibility = 'normal'
      AND personality_id = ${fact.personalityId}::uuid
      AND persona_id IS NOT DISTINCT FROM ${fact.personaId}::uuid
    ORDER BY depth
    LIMIT 1
  `;
  return rows[0]?.valid_from ?? null;
}

/**
 * Apply the date rule between a just-written row and the facts it conflicts
 * with: retire the ones that are no newer, and make the row history when one is
 * newer.
 */
async function resolveConflicts(
  tx: Prisma.TransactionClient,
  prepared: PreparedFact,
  id: string,
  now: Date
): Promise<void> {
  const { fact, supersededIds, protectedConflictIds } = prepared;
  const conflictIds = [...new Set([...supersededIds, ...protectedConflictIds])].filter(
    conflictId => conflictId !== id
  );
  if (conflictIds.length === 0) {
    return;
  }

  const row = await tx.memoryFact.findUnique({
    where: { id },
    select: { forgotten: true, validFrom: true, sourceMemoryIds: true },
  });
  // A forgotten row retires nothing.
  if (row === null || row.forgotten) {
    return;
  }
  // An active row repeated by older evidence keeps its own, newer, date, so the
  // row's evidence date is the newer of what it already carried and this episode.
  const evidenceDate = row.validFrom > fact.validFrom ? row.validFrom : fact.validFrom;

  const conflicts = await tx.memoryFact.findMany({
    where: { id: { in: conflictIds }, supersededAt: null, forgotten: false, visibility: 'normal' },
    select: { id: true, validFrom: true, isLocked: true, tier: true },
    take: conflictIds.length,
  });
  const newest = conflicts
    .filter(c => c.validFrom > evidenceDate)
    .sort((a, b) => b.validFrom.getTime() - a.validFrom.getTime() || a.id.localeCompare(b.id))[0];
  const retirable = new Set(supersededIds);
  const olderIds = conflicts
    .filter(
      c => retirable.has(c.id) && !isProtectedFromAutoSupersession(c) && c.validFrom <= evidenceDate
    )
    .map(c => c.id);

  // The row itself, only while it is active and open to automatic writes.
  const openRow = {
    id,
    supersededAt: null,
    forgotten: false,
    visibility: 'normal',
    isLocked: false,
    tier: { not: 'corrected' },
  };

  if (olderIds.length > 0) {
    const retired = await tx.memoryFact.updateMany({
      // DB-level protection guard: extraction must NEVER self-supersede or
      // auto-supersede a user-locked fact or a user-authored correction even if
      // caller pre-filtering regresses — the invariant is enforced here too.
      where: {
        id: { in: olderIds, not: id },
        supersededAt: null,
        isLocked: false,
        forgotten: false,
        tier: { not: 'corrected' },
        validFrom: { lte: evidenceDate },
      },
      data: { supersededAt: now, supersededById: id },
    });
    if (retired.count > 0) {
      // An active fact asserted again keeps its old date through the upsert;
      // a replacement must not carry an older date than what it replaced.
      await tx.memoryFact.updateMany({
        where: { ...openRow, validFrom: { lt: fact.validFrom } },
        data: {
          validFrom: fact.validFrom,
          sourceMemoryIds: [...new Set([...row.sourceMemoryIds, ...fact.sourceMemoryIds])],
          updatedAt: now,
        },
      });
    }
  }

  if (newest !== undefined) {
    await tx.memoryFact.updateMany({
      where: { ...openRow, validFrom: { lt: newest.validFrom } },
      data: { supersededAt: now, supersededById: newest.id, updatedAt: now },
    });
  }
}

/**
 * Write one prepared fact inside an open transaction. A superseded row whose
 * chain ends in a newer active fact is left unchanged; otherwise the row is
 * upserted (revived if dead). Conflicts are then resolved by evidence date.
 *
 * @returns `written`, the upsert's affected-row count
 */
export async function writePreparedFact(
  tx: Prisma.TransactionClient,
  prepared: PreparedFact,
  id: string,
  now: Date,
  options: { mergeActiveSources: boolean }
): Promise<{ written: number }> {
  const { fact, embedding } = prepared;
  const replacementDate = await findReplacementDate(tx, id, fact);
  const written =
    replacementDate !== null && replacementDate > fact.validFrom
      ? 0
      : await tx.$executeRaw(buildFactUpsertSql(id, fact, embedding, now, options));
  await resolveConflicts(tx, prepared, id, now);
  return { written };
}

/** A forgotten fact that resembles a new statement. */
export interface ForgottenFactMatch {
  id: string;
  entityTags: string[];
  similarity: number;
}

/**
 * The forgotten same-scope facts nearest to `embedding` that were forgotten
 * after `forgottenAfter` (or carry no forgetting time).
 */
export async function queryForgottenFacts(
  prisma: PrismaClient,
  embedding: number[],
  personalityId: string,
  personaId: string | null,
  forgottenAfter: Date
): Promise<ForgottenFactMatch[]> {
  const embeddingVector = `[${embedding.join(',')}]`;
  const rows = await queryRawWithExactVectorSearch<
    { id: string; entity_tags: string[]; similarity: number }[]
  >(
    prisma,
    Prisma.join(
      [
        Prisma.sql`
        SELECT id, entity_tags, 1 - (embedding <=> `,
        Prisma.raw(`'${embeddingVector}'::vector`),
        Prisma.sql`) AS similarity
        FROM memory_facts
        WHERE personality_id = ${personalityId}::uuid
          AND persona_id `,
        personaId === null ? Prisma.sql`IS NULL` : Prisma.sql`= ${personaId}::uuid`,
        Prisma.sql`
          AND forgotten = true
          AND (superseded_at IS NULL OR superseded_at > ${forgottenAfter})
          AND embedding IS NOT NULL
        ORDER BY embedding <=> `,
        Prisma.raw(`'${embeddingVector}'::vector`),
        Prisma.sql` ASC
        LIMIT ${FORGOTTEN_MATCH_LIMIT}
      `,
      ],
      ''
    )
  );
  return rows.map(r => ({ id: r.id, entityTags: r.entity_tags, similarity: r.similarity }));
}
