/**
 * SQL query builder and row mapper for `FactStore.findEpisodeSupersessions`.
 *
 * Extracted as a leaf helper to keep `FactStore.ts` well below the 400-line
 * limit and allow direct unit testing of the recursive supersession-chain CTE.
 */

import { Prisma } from '@tzurot/common-types/services/prisma';
import {
  SUPERSESSION_CHAIN_MAX_DEPTH,
  type EpisodeSupersessionMatch,
} from '../episodeSupersession.js';

/** Hard row ceiling for one turn's episode-supersession lookup. */
export const EPISODE_SUPERSESSION_QUERY_CAP = 200;

/** Raw row shape returned by {@link buildEpisodeSupersessionQuery}. */
export interface EpisodeSupersessionRow {
  memory_id: string;
  match_similarity: number;
  effective_status: 'superseded' | 'forgotten';
  replacement_id: string | null;
  replacement_statement: string | null;
  replacement_personality_id: string | null;
  replacement_personality_name: string | null;
}

const TERMINAL_PROJECTION_SQL = Prisma.sql`
    terminal AS (
      SELECT DISTINCT ON (root_fact_id)
        root_fact_id,
        curr_id,
        curr_statement,
        curr_personality_id,
        curr_is_superseded,
        curr_forgotten,
        curr_visibility,
        is_cycle
      FROM walk
      ORDER BY root_fact_id, depth DESC
    )
    SELECT
      mf.memory_id,
      mf.match_similarity,
      CASE
        WHEN mf.is_forgotten OR COALESCE(t.curr_forgotten, false) THEN 'forgotten'
        ELSE 'superseded'
      END AS effective_status,
      CASE
        WHEN NOT mf.is_forgotten
          AND t.curr_id IS NOT NULL
          AND NOT t.is_cycle
          AND NOT t.curr_is_superseded
          AND NOT t.curr_forgotten
          AND t.curr_visibility = 'normal'
        THEN t.curr_id::text
        ELSE NULL
      END AS replacement_id,
      CASE
        WHEN NOT mf.is_forgotten
          AND t.curr_id IS NOT NULL
          AND NOT t.is_cycle
          AND NOT t.curr_is_superseded
          AND NOT t.curr_forgotten
          AND t.curr_visibility = 'normal'
        THEN t.curr_statement
        ELSE NULL
      END AS replacement_statement,
      CASE
        WHEN NOT mf.is_forgotten
          AND t.curr_id IS NOT NULL
          AND NOT t.is_cycle
          AND NOT t.curr_is_superseded
          AND NOT t.curr_forgotten
          AND t.curr_visibility = 'normal'
        THEN t.curr_personality_id::text
        ELSE NULL
      END AS replacement_personality_id,
      CASE
        WHEN NOT mf.is_forgotten
          AND t.curr_id IS NOT NULL
          AND NOT t.is_cycle
          AND NOT t.curr_is_superseded
          AND NOT t.curr_forgotten
          AND t.curr_visibility = 'normal'
        THEN COALESCE(p.display_name, p.name)
        ELSE NULL
      END AS replacement_personality_name
    FROM matched_facts mf
    LEFT JOIN terminal t ON t.root_fact_id = mf.fact_id
    LEFT JOIN personalities p ON p.id = t.curr_personality_id
    ORDER BY
      CASE WHEN mf.is_forgotten OR COALESCE(t.curr_forgotten, false) THEN 0 ELSE 1 END ASC,
      mf.match_similarity DESC,
      mf.memory_id ASC
    LIMIT ${EPISODE_SUPERSESSION_QUERY_CAP}
`;

/**
 * Build the single-round-trip recursive CTE query matching retrieved episodes
 * to superseded or forgotten facts derived from them (via the GIN index on
 * `memory_facts.source_memory_ids` and cosine similarity >= `matchThreshold`)
 * and walking `superseded_by_id` chains with cycle and depth guards.
 */
export function buildEpisodeSupersessionQuery(
  memoryIds: string[],
  personaId: string | null,
  personalityId: string | null,
  matchThreshold: number
): Prisma.Sql {
  // Never `IS NOT DISTINCT FROM`: keep `persona_id` btree-indexable when
  // `personalityId` is null (shared-LTM widening).
  const personaPredicate =
    personaId === null
      ? Prisma.sql`f.persona_id IS NULL`
      : Prisma.sql`f.persona_id = ${personaId}::uuid`;

  return Prisma.sql`
    WITH RECURSIVE matched_facts AS (
      SELECT
        m.id::text AS memory_id,
        f.id AS fact_id,
        f.forgotten AS is_forgotten,
        f.superseded_by_id,
        (1 - (m.embedding <=> f.embedding)) AS match_similarity
      FROM memories m
      JOIN memory_facts f
        ON f.source_memory_ids && ${memoryIds}::text[]
        AND m.id::text = ANY(f.source_memory_ids)
        AND f.personality_id = m.personality_id
      WHERE m.id = ANY(${memoryIds}::uuid[])
        AND m.visibility = 'normal'
        AND m.embedding IS NOT NULL
        AND (${personalityId}::uuid IS NULL OR f.personality_id = ${personalityId}::uuid)
        AND ${personaPredicate}
        AND f.visibility = 'normal'
        AND f.embedding IS NOT NULL
        AND (f.superseded_at IS NOT NULL OR f.forgotten = true)
        AND (1 - (m.embedding <=> f.embedding)) >= ${matchThreshold}
    ),
    walk AS (
      SELECT DISTINCT
        mf.fact_id AS root_fact_id,
        NULL::uuid AS curr_id,
        NULL::text AS curr_statement,
        NULL::uuid AS curr_personality_id,
        false AS curr_is_superseded,
        false AS curr_forgotten,
        NULL::text AS curr_visibility,
        mf.superseded_by_id AS next_id,
        0 AS depth,
        ARRAY[mf.fact_id]::uuid[] AS path,
        (mf.superseded_by_id = mf.fact_id) AS is_cycle
      FROM matched_facts mf
      WHERE NOT mf.is_forgotten
        AND mf.superseded_by_id IS NOT NULL
      UNION ALL
      SELECT
        w.root_fact_id,
        n.id AS curr_id,
        n.statement AS curr_statement,
        n.personality_id AS curr_personality_id,
        (n.superseded_at IS NOT NULL) AS curr_is_superseded,
        n.forgotten AS curr_forgotten,
        n.visibility::text AS curr_visibility,
        n.superseded_by_id AS next_id,
        w.depth + 1 AS depth,
        w.path || n.id AS path,
        COALESCE(n.superseded_by_id = ANY(w.path || n.id), false) AS is_cycle
      FROM walk w
      JOIN memory_facts n ON n.id = w.next_id
      WHERE w.next_id IS NOT NULL
        AND NOT w.is_cycle
        AND NOT (w.next_id = ANY(w.path))
        AND w.depth < ${SUPERSESSION_CHAIN_MAX_DEPTH}
    ),
    ${TERMINAL_PROJECTION_SQL}
  `;
}

/** Map one raw SQL row into the domain {@link EpisodeSupersessionMatch} shape. */
export function mapEpisodeSupersessionRow(row: EpisodeSupersessionRow): EpisodeSupersessionMatch {
  const {
    replacement_id: id,
    replacement_statement: statement,
    replacement_personality_id: personalityId,
    replacement_personality_name: personalityName,
  } = row;
  const activeReplacement =
    row.effective_status === 'superseded' &&
    id !== null &&
    statement !== null &&
    personalityId !== null &&
    personalityName !== null
      ? { id, statement, personalityId, personalityName }
      : null;

  return {
    memoryId: row.memory_id,
    status: row.effective_status,
    matchSimilarity: Number(row.match_similarity),
    activeReplacement,
  };
}
