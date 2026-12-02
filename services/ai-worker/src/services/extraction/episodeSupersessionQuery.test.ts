import { describe, it, expect } from 'vitest';
import {
  buildEpisodeSupersessionQuery,
  mapEpisodeSupersessionRow,
  EPISODE_SUPERSESSION_QUERY_CAP,
  type EpisodeSupersessionRow,
} from './episodeSupersessionQuery.js';
import {
  EPISODE_FACT_MATCH_THRESHOLD,
  SUPERSESSION_CHAIN_MAX_DEPTH,
} from '../episodeSupersession.js';

const PERSONALITY = '4f9b0f66-0000-4000-8000-0000000000aa';
const PERSONA = '4f9b0f66-0000-4000-8000-0000000000bb';
const MEM_1 = '4f9b0f66-0000-4000-8000-000000000001';

describe('episodeSupersessionQuery', () => {
  describe('buildEpisodeSupersessionQuery', () => {
    it('builds the recursive CTE with GIN overlap, cycle guard, depth cap, and UUID persona predicate', () => {
      const query = buildEpisodeSupersessionQuery(
        [MEM_1],
        PERSONA,
        PERSONALITY,
        EPISODE_FACT_MATCH_THRESHOLD
      );
      const sql = query.strings.join('?');
      const matchedFactsSql = sql.slice(0, sql.indexOf('walk AS ('));

      expect(sql).toContain('WITH RECURSIVE matched_facts AS');
      expect(sql).toContain('f.source_memory_ids &&');
      expect(sql).toContain('f.personality_id = m.personality_id');
      expect(sql).toContain('f.persona_id AS root_persona_id');
      expect(sql).toContain('f.personality_id AS root_personality_id');
      expect(matchedFactsSql).toContain('f.persona_id =');
      expect(matchedFactsSql).not.toContain('IS NOT DISTINCT FROM');
      expect(sql).toContain('NOT (w.next_id = ANY(w.path))');
      expect(sql).toContain('NOT w.is_cycle');
      expect(sql).toContain('COALESCE(n.superseded_by_id = ANY(w.path || n.id), false)');
      expect(sql).toContain('w.depth <');
      expect(sql).toContain('resolved AS (');
      expect(sql).toContain('AS is_active_replacement');
      expect(sql).toContain('t.curr_persona_id IS NOT DISTINCT FROM mf.root_persona_id');
      expect(sql).toContain('t.curr_personality_id = mf.root_personality_id');
      expect(sql).toContain('CASE WHEN r.is_active_replacement THEN r.curr_id::text ELSE NULL END');
      expect(sql).toContain("CASE WHEN r.effective_status = 'forgotten' THEN 0 ELSE 1 END ASC");
      expect(sql).toContain('r.match_similarity DESC');
      expect(sql).toContain('r.memory_id ASC');
      const orderByIdx = sql.lastIndexOf('ORDER BY');
      const forgottenCaseIdx = sql.indexOf(
        "CASE WHEN r.effective_status = 'forgotten' THEN 0 ELSE 1 END ASC",
        orderByIdx
      );
      const similarityIdx = sql.indexOf('r.match_similarity DESC', orderByIdx);
      const memoryIdIdx = sql.indexOf('r.memory_id ASC', orderByIdx);
      const limitIdx = sql.indexOf('LIMIT', orderByIdx);
      expect(orderByIdx).toBeGreaterThan(-1);
      expect(orderByIdx).toBeLessThan(forgottenCaseIdx);
      expect(forgottenCaseIdx).toBeLessThan(similarityIdx);
      expect(similarityIdx).toBeLessThan(memoryIdIdx);
      expect(memoryIdIdx).toBeLessThan(limitIdx);

      expect(query.values).toContain(PERSONA);
      expect(query.values).toContain(PERSONALITY);
      expect(query.values).toContain(EPISODE_FACT_MATCH_THRESHOLD);
      expect(query.values).toContain(SUPERSESSION_CHAIN_MAX_DEPTH);
      expect(query.values).toContain(EPISODE_SUPERSESSION_QUERY_CAP + 1);
    });

    it('uses f.persona_id IS NULL in matched_facts when personaId is null (never IS NOT DISTINCT FROM on index predicate)', () => {
      const query = buildEpisodeSupersessionQuery([MEM_1], null, null, 0.6);
      const sql = query.strings.join('?');
      const matchedFactsSql = sql.slice(0, sql.indexOf('walk AS ('));

      expect(matchedFactsSql).toContain('f.persona_id IS NULL');
      expect(matchedFactsSql).not.toContain('IS NOT DISTINCT FROM');
      expect(sql).toContain('t.curr_persona_id IS NOT DISTINCT FROM mf.root_persona_id');
      expect(query.values).toContain(null);
      expect(query.values).toContain(0.6);
    });

    it('stops the recursive walk on any forgotten intermediate node (AND NOT w.curr_forgotten)', () => {
      const query = buildEpisodeSupersessionQuery(
        [MEM_1],
        PERSONA,
        PERSONALITY,
        EPISODE_FACT_MATCH_THRESHOLD
      );
      const sql = query.strings.join('?');
      const walkSql = sql.slice(sql.indexOf('walk AS ('), sql.indexOf('terminal AS ('));

      expect(walkSql).toContain('AND NOT w.curr_forgotten');
    });
  });

  describe('mapEpisodeSupersessionRow', () => {
    it('maps an active terminal replacement for a superseded row', () => {
      const row: EpisodeSupersessionRow = {
        memory_id: MEM_1,
        match_similarity: 0.74,
        effective_status: 'superseded',
        replacement_id: 'fact-active',
        replacement_statement: '{user} quit Monster energy drinks',
        replacement_personality_id: PERSONALITY,
        replacement_personality_name: 'Nova',
      };

      expect(mapEpisodeSupersessionRow(row)).toEqual({
        memoryId: MEM_1,
        status: 'superseded',
        matchSimilarity: 0.74,
        activeReplacement: {
          id: 'fact-active',
          statement: '{user} quit Monster energy drinks',
          personalityId: PERSONALITY,
          personalityName: 'Nova',
        },
      });
    });

    it('maps null activeReplacement for dangling/cycle/deleted superseded rows', () => {
      const row: EpisodeSupersessionRow = {
        memory_id: MEM_1,
        match_similarity: 0.65,
        effective_status: 'superseded',
        replacement_id: null,
        replacement_statement: null,
        replacement_personality_id: null,
        replacement_personality_name: null,
      };

      expect(mapEpisodeSupersessionRow(row)).toEqual({
        memoryId: MEM_1,
        status: 'superseded',
        matchSimilarity: 0.65,
        activeReplacement: null,
      });
    });

    it('maps forgotten rows with activeReplacement always null', () => {
      const row: EpisodeSupersessionRow = {
        memory_id: MEM_1,
        match_similarity: 0.81,
        effective_status: 'forgotten',
        replacement_id: 'should-be-ignored',
        replacement_statement: 'should-be-ignored',
        replacement_personality_id: PERSONALITY,
        replacement_personality_name: 'Nova',
      };

      expect(mapEpisodeSupersessionRow(row)).toEqual({
        memoryId: MEM_1,
        status: 'forgotten',
        matchSimilarity: 0.81,
        activeReplacement: null,
      });
    });
  });
});
