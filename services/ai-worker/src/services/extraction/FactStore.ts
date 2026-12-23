/**
 * FactStore — persistence layer for memory_facts (memory Phase 2)
 *
 * Owns the three fact queries the extraction worker needs:
 *   1. recent ACTIVE same-scope facts, token-budgeted (supersession context)
 *   2. similarity search over active facts (the always-on supersession fallback)
 *   3. the transactional fact-write + supersession marking
 *
 * Deliberately NOT part of PgvectorMemoryAdapter: facts are a different table
 * with a different lifecycle (supersession, no chunking). The 384-dim guard
 * mirrors the adapter's; embedding happens at write time, same transaction
 * boundary as the row.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { queryRawWithExactVectorSearch } from '@tzurot/common-types/services/vectorSearch';
import { LOCAL_EMBEDDING_DIMENSIONS, type IEmbeddingService } from '@tzurot/embeddings';
import { generateMemoryFactUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  EPISODE_FACT_MATCH_THRESHOLD,
  type EpisodeSupersessionMatch,
} from '../episodeSupersession.js';
import {
  EPISODE_SUPERSESSION_QUERY_CAP,
  buildEpisodeSupersessionQuery,
  mapEpisodeSupersessionRow,
  type EpisodeSupersessionRow,
} from './episodeSupersessionQuery.js';
import {
  commitExtractionGroup as commitExtractionGroupTx,
  type CommitExtractionGroupInput,
  type CommitExtractionGroupResult,
} from './factGroupCommit.js';
import {
  queryForgottenFacts,
  writePreparedFact,
  type ForgottenFactMatch,
  type NewFact,
} from './factSupersessionWrite.js';

export {
  ConcurrentExtractionConflictError,
  type CommitExtractionGroupInput,
  type CommitExtractionGroupResult,
} from './factGroupCommit.js';

const logger = createLogger('FactStore');

/** Retrieval windows are tens of memories at 1-4 linked facts each per the pilot corpus stats, so this is headroom, not a working limit. */
const LINKED_FACTS_QUERY_CAP = 200;

/** A fact as injected into the extraction prompt's supersession context.
 * Locked and corrected-tier facts stay IN the context (so the extractor
 * doesn't re-extract duplicates) but are excluded from supersession-target
 * resolution — user lock protection AND user corrections must hold against
 * automatic supersession. */
export interface FactForContext {
  id: string;
  statement: string;
  entityTags: string[];
  isLocked: boolean;
  /** 'observed' | 'inferred' | 'corrected' — corrected facts are user-authored
   * and permanently shielded from automatic supersession. */
  tier: string;
}

/** A similarity-fallback candidate. */
export interface SimilarFact {
  id: string;
  statement: string;
  entityTags: string[];
  similarity: number;
  isLocked: boolean;
  tier: string;
  /** Set by FactRetriever's reserved merge; absent on the extraction path. */
  reserved?: boolean;
  /** The personality that authored this fact — `memory_facts.personality_id`,
   *  NOT NULL in the schema. Required so a new producer of this type cannot
   *  silently omit the column the prompt path compares against. */
  personalityId: string;
  /** The authoring personality's display name, falling back to its internal
   *  name (`COALESCE(display_name, name)`); `personalities.name` is NOT NULL,
   *  so this is always a non-empty string. */
  personalityName: string;
}

/** One fact linked to a memory, keyed for the split memory-archive render. */
export interface LinkedFact {
  id: string;
  statement: string;
  salience: number;
  sourceMemoryIds: string[];
}

export class FactStore {
  constructor(
    private readonly prisma: PrismaClient,
    // Interface, not the concrete LocalEmbeddingService — the generation-side
    // FactRetriever (slice 4a) reuses this store with the shared adapter's
    // embedder; only isServiceReady/getEmbedding are used.
    private readonly embeddingService: IEmbeddingService
  ) {}

  /**
   * Recent active (non-superseded, non-forgotten, visible) facts for the
   * scope, newest first, trimmed to a token budget — the numbered list the
   * extraction prompt injects so the model can name supersession targets.
   */
  async getRecentActiveFacts(
    personalityId: string,
    personaId: string | null,
    tokenBudget: number,
    excludeSourceMemoryIds?: readonly string[]
  ): Promise<FactForContext[]> {
    // Push forceReextract exclusion into SQL ahead of LIMIT 100 so old-pass
    // rows about to be replaced cannot consume slots of the 100-row ceiling.
    const rows: FactForContext[] =
      excludeSourceMemoryIds !== undefined && excludeSourceMemoryIds.length > 0
        ? await this.prisma.$queryRaw<FactForContext[]>`
            SELECT id, statement, entity_tags AS "entityTags", is_locked AS "isLocked", tier
            FROM memory_facts
            WHERE personality_id = ${personalityId}::uuid
              AND ${personaId === null ? Prisma.sql`persona_id IS NULL` : Prisma.sql`persona_id = ${personaId}::uuid`}
              AND superseded_at IS NULL
              AND forgotten = false
              AND visibility = 'normal'
              AND NOT (
                tier = 'observed'
                AND is_locked = false
                AND cardinality(source_memory_ids) > 0
                AND source_memory_ids <@ ${[...excludeSourceMemoryIds]}::text[]
              )
            ORDER BY valid_from DESC
            LIMIT 100
          `
        : await this.prisma.memoryFact.findMany({
            where: {
              personalityId,
              personaId,
              supersededAt: null,
              forgotten: false,
              visibility: 'normal',
            },
            orderBy: { validFrom: 'desc' },
            select: {
              id: true,
              statement: true,
              entityTags: true,
              isLocked: true,
              tier: true,
            },
            take: 100, // hard ceiling before the token trim
          });

    const result: FactForContext[] = [];
    let tokens = 0;
    for (const row of rows) {
      const factTokens = countTextTokens(row.statement) + 10; // formatting overhead
      if (tokens + factTokens > tokenBudget) {
        break;
      }
      result.push({
        id: row.id,
        statement: row.statement,
        entityTags: row.entityTags,
        isLocked: row.isLocked,
        tier: row.tier,
      });
      tokens += factTokens;
    }
    return result;
  }

  /**
   * Top-K active facts by cosine similarity to `embedding`. Two callers:
   * (1) the extraction supersession fallback (catches near-dup targets that
   * fell outside the injected context window); (2) generation-time fact
   * retrieval (`FactRetriever`, Phase 2 slice 4a). Returns similarity as
   * 1 - cosine distance.
   *
   * Ordered by cosine distance, then `valid_from DESC, salience DESC` as
   * tiebreakers so that among near-equidistant facts the most RECENT and most
   * SALIENT wins — a stale-but-similar fact can't beat a recent correction.
   * (This is a tiebreak, not composite scoring; full type/salience weighting
   * is a later phase.) The tiebreak only reorders equal-distance rows, so it's
   * inert for the supersession-fallback caller.
   */
  async findSimilarActiveFacts(
    embedding: number[],
    /** null = ALL personalities for this persona (the shareLtmAcrossPersonalities
     * widening — retrieval only; extraction callers always pass a concrete id). */
    personalityId: string | null,
    personaId: string | null,
    limit = 5,
    excludeSourceMemoryIds?: readonly string[]
  ): Promise<SimilarFact[]> {
    const embeddingVector = `[${embedding.join(',')}]`;
    const excludeClause =
      excludeSourceMemoryIds !== undefined && excludeSourceMemoryIds.length > 0
        ? Prisma.sql`AND NOT (f.tier = 'observed' AND f.is_locked = false AND cardinality(f.source_memory_ids) > 0 AND f.source_memory_ids <@ ${[...excludeSourceMemoryIds]}::text[])`
        : Prisma.empty;
    // @spec MEM-ARCH-032 — join personalities so the prompt path can compare
    // authorship against the responder and resolve {assistant} correctly
    const rows = await queryRawWithExactVectorSearch<
      {
        id: string;
        statement: string;
        entity_tags: string[];
        is_locked: boolean;
        tier: string;
        personality_id: string;
        personality_name: string;
        similarity: number;
      }[]
    >(
      this.prisma,
      Prisma.join(
        [
          Prisma.sql`
        SELECT f.id, f.statement, f.entity_tags, f.is_locked, f.tier, f.personality_id,
               COALESCE(personality.display_name, personality.name) AS personality_name,
               1 - (f.embedding <=> `,
          Prisma.raw(`'${embeddingVector}'::vector`),
          Prisma.sql`) AS similarity
        FROM memory_facts f
        JOIN personalities personality ON f.personality_id = personality.id
        WHERE (${personalityId}::uuid IS NULL OR f.personality_id = ${personalityId}::uuid)
          AND f.persona_id `,
          personaId === null ? Prisma.sql`IS NULL` : Prisma.sql`= ${personaId}::uuid`,
          Prisma.sql`
          AND f.superseded_at IS NULL
          AND f.forgotten = false
          AND f.visibility = 'normal'
          AND f.embedding IS NOT NULL
          `,
          excludeClause,
          Prisma.sql`
        ORDER BY f.embedding <=> `,
          Prisma.raw(`'${embeddingVector}'::vector`),
          Prisma.sql` ASC, f.valid_from DESC, f.salience DESC
        LIMIT ${limit}
      `,
        ],
        ''
      )
    );
    return rows.map(r => ({
      id: r.id,
      statement: r.statement,
      entityTags: r.entity_tags,
      similarity: r.similarity,
      isLocked: r.is_locked,
      tier: r.tier,
      personalityId: r.personality_id,
      personalityName: r.personality_name,
    }));
  }

  /**
   * Top-N reserved-class facts regardless of similarity to the current query —
   * `FactRetriever`'s guaranteed-render slots (locked / corrected-tier / a
   * commitment:address tag), so a stable identity fact still renders when the
   * turn's message happens not to resemble it. Same scope + active-row
   * filters as {@link findSimilarActiveFacts}, but no `embedding IS NOT NULL`
   * guard — a reservable fact with no embedding yet must still be reservable.
   * `similarity` is a sentinel `0` here (this query does no similarity math);
   * nothing on the prompt path branches on it, so the sentinel is inert there
   * — not verified beyond the generation path; the extraction caller of the
   * SIBLING query does read `similarity`, and is unaffected by this method.
   */
  async findReservedActiveFacts(
    /** null = ALL personalities for this persona (the shareLtmAcrossPersonalities
     * widening — mirrors findSimilarActiveFacts). */
    personalityId: string | null,
    personaId: string | null,
    limit: number
  ): Promise<SimilarFact[]> {
    // Mirrors findSimilarActiveFacts's persona branch exactly (never `IS NOT
    // DISTINCT FROM`): that operator isn't btree-indexable, and when
    // personalityId is null (the shareLtmAcrossPersonalities widening) the
    // personality predicate is vacuously true, leaving persona_id as the only
    // selective column — losing its index there means a full-table scan on
    // the generation hot path.
    const personaPredicate =
      personaId === null
        ? Prisma.sql`f.persona_id IS NULL`
        : Prisma.sql`f.persona_id = ${personaId}::uuid`;
    // @spec MEM-ARCH-032 — join personalities so the prompt path can compare
    // authorship against the responder and resolve {assistant} correctly
    const rows = await this.prisma.$queryRaw<
      {
        id: string;
        statement: string;
        entity_tags: string[];
        is_locked: boolean;
        tier: string;
        personality_id: string;
        personality_name: string;
      }[]
    >`
      SELECT f.id, f.statement, f.entity_tags, f.is_locked, f.tier, f.personality_id,
             COALESCE(personality.display_name, personality.name) AS personality_name
      FROM memory_facts f
      JOIN personalities personality ON f.personality_id = personality.id
      WHERE (${personalityId}::uuid IS NULL OR f.personality_id = ${personalityId}::uuid)
        AND ${personaPredicate}
        AND f.superseded_at IS NULL
        AND f.forgotten = false
        AND f.visibility = 'normal'
        AND (
          f.is_locked = true
          OR f.tier = 'corrected'
          OR f.entity_tags && ARRAY['commitment:address']::text[]
        )
      ORDER BY
        CASE
          WHEN f.is_locked THEN 0
          WHEN f.tier = 'corrected' THEN 1
          ELSE 2
        END,
        -- Salience before recency, reversing the sibling: with no distance to
        -- rank by, which identity fact matters beats which one is newest.
        f.salience DESC,
        f.valid_from DESC
      LIMIT ${limit}
    `;
    return rows.map(r => ({
      id: r.id,
      statement: r.statement,
      entityTags: r.entity_tags,
      similarity: 0, // sentinel — not meaningful; see method doc
      isLocked: r.is_locked,
      tier: r.tier,
      personalityId: r.personality_id,
      personalityName: r.personality_name,
    }));
  }

  /**
   * Active facts linked to any of the given memory ids, for the memory-archive
   * split render (A3) — one query per turn, grouped by the CALLER (see
   * `FactRetriever.retrieveLinkedFacts`). Mirrors the render-pilot's linked-facts
   * query (`render-pilot-corpus.ts`). "Active" here means not forgotten, not
   * superseded, and not cascade-deleted (`visibility = 'normal'`) — the same
   * three-way filter `findSimilarActiveFacts` applies.
   */
  // @spec MEM-ARCH-007 — linked facts are drawn only from active (non-deleted, non-forgotten, non-superseded) rows
  async findActiveFactsBySourceMemoryIds(
    memoryIds: string[],
    personalityId: string
  ): Promise<LinkedFact[]> {
    if (memoryIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.$queryRaw<
      { id: string; statement: string; salience: number; source_memory_ids: string[] }[]
    >`
      SELECT id, statement, salience, source_memory_ids
      FROM memory_facts
      WHERE personality_id = ${personalityId}::uuid
        AND forgotten = false
        AND superseded_at IS NULL
        AND visibility = 'normal'
        AND source_memory_ids && ${memoryIds}::text[]
      ORDER BY salience DESC
      -- so a cap hit keeps the most salient rows rather than an arbitrary DB-order slice
      LIMIT ${LINKED_FACTS_QUERY_CAP}
    `;
    return rows.map(r => ({
      id: r.id,
      statement: r.statement,
      salience: r.salience,
      sourceMemoryIds: r.source_memory_ids,
    }));
  }

  /**
   * Match retrieved episode IDs to superseded or forgotten facts derived from
   * them (using the GIN index on `source_memory_ids` and cosine similarity
   * `>= matchThreshold`), resolving supersession chains to their terminal
   * active replacement or terminal forgotten state.
   */
  async findEpisodeSupersessions(
    memoryIds: string[],
    personaId: string | null,
    personalityId: string | null,
    matchThreshold: number = EPISODE_FACT_MATCH_THRESHOLD
  ): Promise<EpisodeSupersessionMatch[]> {
    if (memoryIds.length === 0) {
      return [];
    }
    const query = buildEpisodeSupersessionQuery(
      memoryIds,
      personaId,
      personalityId,
      matchThreshold
    );
    const rows = await this.prisma.$queryRaw<EpisodeSupersessionRow[]>(query);
    const truncated = rows.length > EPISODE_SUPERSESSION_QUERY_CAP;
    if (truncated) {
      logger.warn(
        { cap: EPISODE_SUPERSESSION_QUERY_CAP, memoryCount: memoryIds.length, personalityId },
        'Episode supersession query truncated at row cap'
      );
    }
    return (truncated ? rows.slice(0, EPISODE_SUPERSESSION_QUERY_CAP) : rows).map(
      mapEpisodeSupersessionRow
    );
  }

  /**
   * Forgotten same-scope facts near `embedding`, forgotten after
   * `forgottenAfter`, so extraction can keep a removed fact from returning in
   * new words.
   */
  async findForgottenFacts(
    embedding: number[],
    personalityId: string,
    personaId: string | null,
    forgottenAfter: Date
  ): Promise<ForgottenFactMatch[]> {
    return queryForgottenFacts(this.prisma, embedding, personalityId, personaId, forgottenAfter);
  }

  /**
   * Write one fact and mark its supersessions, atomically.
   *
   * The row insert uses raw SQL because Prisma can't write Unsupported
   * (vector) columns through the typed client; the supersession updates ride
   * the same transaction so a crash can't leave a new fact without its
   * supersession marks (or vice versa). The embedding is precomputed by the
   * caller (via embedStatement) because the similarity fallback needs it
   * BEFORE the write.
   *
   * Revival semantics: the id is a content hash, so re-asserting a
   * previously-SUPERSEDED statement collides with its dead row — the conflict
   * branch REACTIVATES it (clears the supersession marks), otherwise a
   * Seattle→Denver→Seattle sequence would end with no active fact at all.
   * Revival happens only when the row's chain does not end in an active fact
   * with newer evidence (pinned by FactExtractionService.component.test.ts); a
   * conflicting fact with newer evidence also turns the written row into
   * history (pinned by FactStore.component.test.ts). Both rules live in
   * factSupersessionWrite.ts.
   * The same branch revives a row the memory-deletion cascade retired
   * (visibility='deleted'): re-telling the fact in a new conversation is
   * fresh, freely-given evidence, and the source replacement below means the
   * revived row cites only the NEW memory — the cascade's self-heal sweep
   * won't re-kill it over the deleted original.
   * Revival also refreshes valid_from to the NEW evidence time — the
   * re-assertion is the evidence now behind it, and a revived fact must not sort
   * by its original (possibly ancient) source time. FORGOTTEN facts stay dead (user
   * removal is terminal), and locked or corrected-tier rows are never touched
   * (user-authored state outranks the model); a same-batch retry of an ACTIVE
   * fact no-ops as before.
   *
   * Single-fact write helper (used by tests/seeding; production extraction
   * commits full groups atomically via {@link commitExtractionGroup}).
   *
   * @returns the new fact's id
   */
  async writeFactWithSupersessions(
    fact: NewFact,
    supersededIds: string[],
    embedding: number[]
  ): Promise<string> {
    const id = generateMemoryFactUuid(fact.personalityId, fact.personaId, fact.statement);
    const now = new Date();
    const prepared = { fact, supersededIds, protectedConflictIds: [], embedding };

    await this.prisma.$transaction(async tx => {
      await writePreparedFact(tx, prepared, id, now, { mergeActiveSources: false });
    });

    logger.debug(
      { factId: id, supersededCount: supersededIds.filter(sid => sid !== id).length },
      'Fact written with supersessions'
    );
    return id;
  }

  /**
   * Atomically stamp `memories.facts_extracted_at` and write all prepared
   * facts + supersessions for one episode group in a single transaction.
   */
  async commitExtractionGroup(
    input: CommitExtractionGroupInput
  ): Promise<CommitExtractionGroupResult> {
    return commitExtractionGroupTx(this.prisma, input);
  }

  /** 384-dim guarded embedding (mirrors PgvectorMemoryAdapter's invariant). */
  async embedStatement(text: string): Promise<number[]> {
    if (!this.embeddingService.isServiceReady()) {
      throw new Error('Embedding service is not ready');
    }
    const embedding = await this.embeddingService.getEmbedding(text);
    if (embedding === undefined || embedding.length === 0) {
      throw new Error('Embedding service returned no embedding');
    }
    if (embedding.length !== LOCAL_EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Invalid embedding dimensions: expected ${LOCAL_EMBEDDING_DIMENSIONS}, got ${embedding.length}`
      );
    }
    return Array.from(embedding);
  }
}
