import { describe, it, expect } from 'vitest';
import { AI_DEFAULTS } from '@tzurot/common-types/constants/ai';
import type { ResolvedConfigOverrides } from '@tzurot/common-types/schemas/api/configOverrides';
import {
  EPISODE_FACT_MATCH_THRESHOLD,
  SUPERSEDED_SCORE_PENALTY,
  SUPERSESSION_CHAIN_MAX_DEPTH,
  SUPERSESSION_OVERFETCH_FACTOR,
  MAX_SURFACED_REPLACEMENTS,
  resolveMemoryRetrievalParams,
  computeOverfetchLimit,
  trimMemoriesToLimit,
  applyEpisodeSupersessions,
  mergeSurfacedReplacements,
  type EpisodeSupersessionMatch,
  type EpisodeSupersessionReplacement,
} from './episodeSupersession.js';
import type { FactForPrompt, MemoryDocument } from './ConversationalRAGTypes.js';
import { FACT_BUDGET_MAX_FRACTION, selectFacts } from './factBudget.js';
import { formatSingleFact, getFactsWrapperOverheadText } from './prompt/MemoryFormatter.js';

function makeDoc(
  id: string,
  score: number,
  overrides: Partial<NonNullable<MemoryDocument['metadata']>> = {}
): MemoryDocument {
  return {
    pageContent: `content-${id}`,
    metadata: {
      id,
      score,
      ...overrides,
    },
  };
}

function makeReplacement(
  id: string,
  statement: string,
  personalityId = 'pers-1',
  personalityName = 'Nova'
): EpisodeSupersessionReplacement {
  return { id, statement, personalityId, personalityName };
}

describe('episodeSupersession', () => {
  it('exports the calibrated retrieval constants', () => {
    expect(EPISODE_FACT_MATCH_THRESHOLD).toBe(0.58);
    expect(SUPERSEDED_SCORE_PENALTY).toBe(0.2);
    expect(SUPERSESSION_CHAIN_MAX_DEPTH).toBe(20);
    expect(SUPERSESSION_OVERFETCH_FACTOR).toBe(1.5);
    expect(MAX_SURFACED_REPLACEMENTS).toBe(10);
  });

  describe('resolveMemoryRetrievalParams', () => {
    it('falls back to AI_DEFAULTS and false sharing when configOverrides is undefined', () => {
      expect(resolveMemoryRetrievalParams(undefined)).toEqual({
        effectiveMemoryLimit: AI_DEFAULTS.MEMORY_LIMIT,
        effectiveScoreThreshold: AI_DEFAULTS.MEMORY_SCORE_THRESHOLD,
        shareLtmAcrossPersonalities: false,
      });
    });

    it('honors explicit cascade overrides including memoryLimit: 0', () => {
      const overrides = {
        memoryLimit: 0,
        memoryScoreThreshold: 0.72,
        shareLtmAcrossPersonalities: true,
      } as ResolvedConfigOverrides;

      expect(resolveMemoryRetrievalParams(overrides)).toEqual({
        effectiveMemoryLimit: 0,
        effectiveScoreThreshold: 0.72,
        shareLtmAcrossPersonalities: true,
      });
    });
  });

  describe('computeOverfetchLimit', () => {
    it('returns 0 for non-positive limits', () => {
      expect(computeOverfetchLimit(0)).toBe(0);
      expect(computeOverfetchLimit(-5)).toBe(0);
    });

    it('rounds up by SUPERSESSION_OVERFETCH_FACTOR', () => {
      expect(computeOverfetchLimit(1)).toBe(2);
      expect(computeOverfetchLimit(5)).toBe(8);
      expect(computeOverfetchLimit(20)).toBe(30);
    });
  });

  describe('trimMemoriesToLimit', () => {
    it('returns empty array for non-positive limit', () => {
      expect(trimMemoriesToLimit([makeDoc('m1', 0.9)], 0)).toEqual([]);
      expect(trimMemoriesToLimit([makeDoc('m1', 0.9)], -1)).toEqual([]);
    });

    it('keeps sibling chunks of a kept chunkGroupId together without counting siblings as extra slots', () => {
      const docs = [
        makeDoc('c1', 0.9, { chunkGroupId: 'grp-1' }),
        makeDoc('c2', 0.9, { chunkGroupId: 'grp-1' }),
        makeDoc('m2', 0.8),
        makeDoc('m3', 0.7),
      ];

      const trimmed = trimMemoriesToLimit(docs, 2);
      expect(trimmed.map(d => d.metadata?.id)).toEqual(['c1', 'c2', 'm2']);
    });

    it('preserves non-contiguous sibling chunks of an already-kept chunkGroupId', () => {
      const docs = [
        makeDoc('c1', 0.9, { chunkGroupId: 'grp-1' }),
        makeDoc('m2', 0.85),
        makeDoc('c2', 0.8, { chunkGroupId: 'grp-1' }),
        makeDoc('m3', 0.7),
      ];

      const trimmed = trimMemoriesToLimit(docs, 2);
      expect(trimmed.map(d => d.metadata?.id)).toEqual(['c1', 'm2', 'c2']);
    });
  });

  describe('applyEpisodeSupersessions', () => {
    it('preserves exact input order without re-sorting on clean turns when matches is empty', () => {
      // Deliberately out-of-score order (mirrors channel-scoped waterfall output).
      const docs = [makeDoc('chan-1', 0.62), makeDoc('glob-1', 0.91), makeDoc('glob-2', 0.85)];

      const result = applyEpisodeSupersessions(docs, [], { scoreThreshold: 0.5, limit: 2 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual(['chan-1', 'glob-1']);
      expect(result.surfacedReplacements).toEqual([]);
      expect(result.excludedForgottenCount).toBe(0);
      expect(result.demotedCount).toBe(0);
      expect(result.droppedByPenaltyCount).toBe(0);
    });

    it('places chunk-group siblings next to their head on clean turns too — same placement as a matched turn', () => {
      // Sibling expansion appends fetched siblings at the list tail, so the
      // raw input has grp-1's members non-contiguous. A matched turn groups
      // them via buildLogicalUnits; a clean turn must not order notes based on
      // whether some OTHER memory happened to match a superseded fact.
      const cleanDocs = [
        makeDoc('c1', 0.9, { chunkGroupId: 'grp-1' }),
        makeDoc('m2', 0.85),
        makeDoc('c2', 0.8, { chunkGroupId: 'grp-1' }),
      ];
      const matchedDocs = [
        makeDoc('c1', 0.9, { chunkGroupId: 'grp-1' }),
        makeDoc('m-sup', 0.88),
        makeDoc('m2', 0.85),
        makeDoc('c2', 0.8, { chunkGroupId: 'grp-1' }),
      ];

      const clean = applyEpisodeSupersessions(cleanDocs, [], { scoreThreshold: 0.5, limit: 5 });
      const matched = applyEpisodeSupersessions(
        matchedDocs,
        [
          {
            memoryId: 'm-sup',
            status: 'superseded',
            matchSimilarity: 0.75,
            activeReplacement: null,
          },
        ],
        { scoreThreshold: 0.5, limit: 5 }
      );

      // Clean turn: the group is contiguous at its head's position, and the
      // same note SET survives as before (only placement normalizes).
      expect(clean.memories.map(d => d.metadata?.id)).toEqual(['c1', 'c2', 'm2']);
      // Matched turn: identical placement for the untouched group (m-sup
      // demotes to 0.68 and sinks below m2's 0.85).
      expect(matched.memories.map(d => d.metadata?.id)).toEqual(['c1', 'c2', 'm2', 'm-sup']);
    });

    it('excludes forgotten episodes directly and propagates forgotten across a chunk group', () => {
      const docs = [
        makeDoc('m-forgotten', 0.95),
        makeDoc('chunk-0', 0.9, { chunkGroupId: 'grp-f' }),
        makeDoc('chunk-1', 0.9, { chunkGroupId: 'grp-f' }),
        makeDoc('m-clean', 0.75),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-forgotten',
          status: 'forgotten',
          matchSimilarity: 0.82,
          activeReplacement: null,
        },
        // Even if one chunk is superseded and a sibling is forgotten, forgotten wins for the whole group.
        {
          memoryId: 'chunk-0',
          status: 'superseded',
          matchSimilarity: 0.7,
          activeReplacement: makeReplacement('r-1', 'should never surface'),
        },
        {
          memoryId: 'chunk-1',
          status: 'forgotten',
          matchSimilarity: 0.65,
          activeReplacement: null,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual(['m-clean']);
      expect(result.excludedForgottenCount).toBe(3);
      expect(result.demotedCount).toBe(0);
      expect(result.surfacedReplacements).toEqual([]);
    });

    it('drops superseded episodes whose penalized score falls below threshold and backfills clean over-fetch episodes', () => {
      const replacement = makeReplacement('f-new', '{user} quit drinking Monster energy drinks');
      const docs = [
        makeDoc('m-stale', 0.65), // 0.65 - 0.20 = 0.45 < 0.50 -> dropped
        makeDoc('m-clean-1', 0.64),
        makeDoc('m-clean-backfill', 0.61), // over-fetch slot #3 backfills slot #2
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-stale',
          status: 'superseded',
          matchSimilarity: 0.72,
          activeReplacement: replacement,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 2 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual(['m-clean-1', 'm-clean-backfill']);
      expect(result.demotedCount).toBe(1);
      expect(result.droppedByPenaltyCount).toBe(1);
      expect(result.excludedForgottenCount).toBe(0);
      // Dropped episode was in pre-penalty top-limit, so its replacement STILL surfaces into <facts>.
      expect(result.surfacedReplacements).toEqual([replacement]);
    });

    it('demotes surviving superseded episodes, re-sorts below higher-scoring clean episodes, and stamps supersession metadata', () => {
      const repHigh = makeReplacement('f-high', '{user} lives in Denver');
      const repLow = makeReplacement('f-low', '{user} works remotely');
      const docs = [
        makeDoc('m-superseded', 0.8), // 0.80 - 0.20 = 0.60 >= 0.50 -> survives, drops below 0.72 & 0.68
        makeDoc('m-clean-a', 0.72),
        makeDoc('m-clean-b', 0.68),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-superseded',
          status: 'superseded',
          matchSimilarity: 0.64,
          activeReplacement: repLow,
        },
        {
          memoryId: 'm-superseded',
          status: 'superseded',
          matchSimilarity: 0.88,
          activeReplacement: repHigh,
        },
        // Duplicate replacement id at lower similarity should be deduped.
        {
          memoryId: 'm-superseded',
          status: 'superseded',
          matchSimilarity: 0.6,
          activeReplacement: repHigh,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 3 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual([
        'm-clean-a',
        'm-clean-b',
        'm-superseded',
      ]);
      const demoted = result.memories[2];
      expect(demoted?.metadata?.score).toBeCloseTo(0.6, 5);
      expect(demoted?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.8,
        replacements: [repHigh, repLow],
      });
      expect(result.demotedCount).toBe(1);
      expect(result.droppedByPenaltyCount).toBe(0);
      expect(result.surfacedReplacements).toEqual([repHigh, repLow]);
    });

    it('propagates superseded status across a chunk group while attaching replacements only to the head chunk', () => {
      const rep1 = makeReplacement('f-1', '{user} switched to tea');
      const rep2 = makeReplacement('f-2', '{user} avoids caffeine after noon');
      const docs = [
        makeDoc('c0', 0.82, { chunkGroupId: 'grp-s' }),
        makeDoc('c1', 0.82, { chunkGroupId: 'grp-s' }),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'c0',
          status: 'superseded',
          matchSimilarity: 0.75,
          activeReplacement: rep1,
        },
        {
          memoryId: 'c1',
          status: 'superseded',
          matchSimilarity: 0.9,
          activeReplacement: rep2,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 2 });

      expect(result.memories).toHaveLength(2);
      expect(result.memories[0]?.metadata?.score).toBeCloseTo(0.62, 5);
      expect(result.memories[0]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.82,
        replacements: [rep2, rep1],
      });
      expect(result.memories[1]?.metadata?.score).toBeCloseTo(0.62, 5);
      expect(result.memories[1]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.82,
        replacements: [],
      });
    });

    it('surfaces replacements only from pre-penalty top-limit episodes, never from the over-fetch tail', () => {
      const repTop = makeReplacement('f-top', '{user} quit soda');
      const repTail = makeReplacement('f-tail', '{user} irrelevant tail replacement');
      const docs = [
        makeDoc('m-top-dropped', 0.65), // slot 1 (in pre-penalty top-2), dropped by penalty
        makeDoc('m-clean', 0.64), // slot 2 (in pre-penalty top-2)
        makeDoc('m-tail-superseded', 0.6), // slot 3 (over-fetch tail, outside pre-penalty top-2)
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-top-dropped',
          status: 'superseded',
          matchSimilarity: 0.8,
          activeReplacement: repTop,
        },
        {
          memoryId: 'm-tail-superseded',
          status: 'superseded',
          matchSimilarity: 0.85,
          activeReplacement: repTail,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 2 });

      expect(result.surfacedReplacements).toEqual([repTop]);
    });

    it('annotates a surviving superseded episode with empty replacements when no active replacement exists (dangling/cycle/deleted)', () => {
      const docs = [makeDoc('m-dangling', 0.85)];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-dangling',
          status: 'superseded',
          matchSimilarity: 0.7,
          activeReplacement: null,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories).toHaveLength(1);
      expect(result.memories[0]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.85,
        replacements: [],
      });
      expect(result.surfacedReplacements).toEqual([]);
    });

    it('clamps penalized score at 0 and honors a custom penalty override', () => {
      const docs = [makeDoc('m-low', 0.1)];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-low',
          status: 'superseded',
          matchSimilarity: 0.7,
          activeReplacement: null,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, {
        scoreThreshold: 0,
        limit: 5,
        penalty: 0.5,
      });

      expect(result.memories[0]?.metadata?.score).toBe(0);
    });

    it('drops an entire superseded chunk group all-or-nothing using the head chunk anchor score even when siblings carry score 1.0', () => {
      const replacement = makeReplacement('f-rep', '{user} now works in Austin');
      const docs = [
        makeDoc('head', 0.55, { chunkGroupId: 'grp-drop' }),
        makeDoc('sibling', 1.0, { chunkGroupId: 'grp-drop' }),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'head',
          status: 'superseded',
          matchSimilarity: 0.78,
          activeReplacement: replacement,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories).toEqual([]);
      expect(result.demotedCount).toBe(2);
      expect(result.droppedByPenaltyCount).toBe(2);
      expect(result.surfacedReplacements).toEqual([replacement]);
    });

    it('anchors a clean chunk group at its head score so a score-1.0 sibling does not jump ahead of higher-scoring memories', () => {
      const docs = [
        makeDoc('m-sup', 0.88), // 0.88 - 0.20 = 0.68 -> survives below m-top, above clean group (0.65)
        makeDoc('m-top', 0.85),
        makeDoc('head', 0.65, { chunkGroupId: 'grp-clean' }),
        makeDoc('sibling', 1.0, { chunkGroupId: 'grp-clean' }),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-sup',
          status: 'superseded',
          matchSimilarity: 0.72,
          activeReplacement: null,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual([
        'm-top',
        'm-sup',
        'head',
        'sibling',
      ]);
      // Clean group docs keep their untouched original scores.
      expect(result.memories[2]?.metadata?.score).toBe(0.65);
      expect(result.memories[3]?.metadata?.score).toBe(1.0);
    });

    it('preserves channel-first waterfall order among clean memories when a demoted memory sinks behind them', () => {
      const docs = [
        makeDoc('chan-1', 0.62),
        makeDoc('sup-1', 0.8), // 0.80 - 0.20 = 0.60 -> sinks below chan-1 (0.62) and glob-1 (0.91)
        makeDoc('glob-1', 0.91),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'sup-1',
          status: 'superseded',
          matchSimilarity: 0.75,
          activeReplacement: null,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories.map(d => d.metadata?.id)).toEqual(['chan-1', 'glob-1', 'sup-1']);
    });

    it('never lets a demoted unit outrank or evict a higher-scoring clean memory behind a lower-scoring channel head (suffix-max merge)', () => {
      // sup-1 penalized score (0.65) > chan-1 (0.62), but < glob-1 (0.91).
      // Comparing only against cleanUnits[ci] would emit [sup-1, chan-1, glob-1]
      // and evict glob-1 at limit: 2. Suffix-max keeps [chan-1, glob-1, sup-1].
      const docs = [makeDoc('chan-1', 0.62), makeDoc('sup-1', 0.85), makeDoc('glob-1', 0.91)];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'sup-1',
          status: 'superseded',
          matchSimilarity: 0.75,
          activeReplacement: null,
        },
      ];

      const trimmed = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 2 });
      expect(trimmed.memories.map(d => d.metadata?.id)).toEqual(['chan-1', 'glob-1']);

      const full = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 3 });
      expect(full.memories.map(d => d.metadata?.id)).toEqual(['chan-1', 'glob-1', 'sup-1']);
    });

    it('caps surfacedReplacements at MAX_SURFACED_REPLACEMENTS', () => {
      const total = MAX_SURFACED_REPLACEMENTS + 3;
      const docs = Array.from({ length: total }, (_, i) => makeDoc(`m-${i}`, 0.9 - i * 0.01));
      const matches: EpisodeSupersessionMatch[] = docs.map((doc, i) => ({
        memoryId: doc.metadata?.id as string,
        status: 'superseded',
        matchSimilarity: 0.8,
        activeReplacement: makeReplacement(`rep-${i}`, `statement ${i}`),
      }));

      const result = applyEpisodeSupersessions(docs, matches, {
        scoreThreshold: 0.5,
        limit: total,
      });

      expect(result.surfacedReplacements).toHaveLength(MAX_SURFACED_REPLACEMENTS);
      expect(result.surfacedReplacements.map(r => r.id)).toEqual(
        Array.from({ length: MAX_SURFACED_REPLACEMENTS }, (_, i) => `rep-${i}`)
      );
    });

    it('omits inline replacements and surfacedReplacements when includeReplacementAnnotations is false while keeping forgotten exclusion, demotion, and superseded stamping', () => {
      const repDropped = makeReplacement('f-dropped', '{user} quit soda');
      const repSurviving = makeReplacement('f-surviving', '{user} lives in Denver');
      const docs = [
        makeDoc('m-forgotten', 0.95),
        makeDoc('m-dropped', 0.64), // 0.64 - 0.20 = 0.44 < 0.50 -> dropped
        makeDoc('m-surviving-0', 0.85, { chunkGroupId: 'grp-s' }), // 0.85 - 0.20 = 0.65 >= 0.50 -> survives below m-clean
        makeDoc('m-surviving-1', 0.85, { chunkGroupId: 'grp-s' }),
        makeDoc('m-clean', 0.75),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-forgotten',
          status: 'forgotten',
          matchSimilarity: 0.9,
          activeReplacement: null,
        },
        {
          memoryId: 'm-dropped',
          status: 'superseded',
          matchSimilarity: 0.8,
          activeReplacement: repDropped,
        },
        {
          memoryId: 'm-surviving-0',
          status: 'superseded',
          matchSimilarity: 0.82,
          activeReplacement: repSurviving,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, {
        scoreThreshold: 0.5,
        limit: 5,
        includeReplacementAnnotations: false,
      });

      expect(result.memories.map(d => d.metadata?.id)).toEqual([
        'm-clean',
        'm-surviving-0',
        'm-surviving-1',
      ]);
      expect(result.excludedForgottenCount).toBe(1);
      expect(result.demotedCount).toBe(3);
      expect(result.droppedByPenaltyCount).toBe(1);
      expect(result.surfacedReplacements).toEqual([]);
      expect(result.memories[1]?.metadata?.score).toBeCloseTo(0.65, 5);
      expect(result.memories[1]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.85,
        replacements: [],
      });
      expect(result.memories[2]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.85,
        replacements: [],
      });
    });

    it('records originalScore from the head chunk anchor score on surviving superseded docs even when siblings carry score 1.0', () => {
      const rep = makeReplacement('f-tea', '{user} switched to green tea');
      const docs = [
        makeDoc('head', 0.82, { chunkGroupId: 'grp-orig' }),
        makeDoc('sibling', 1.0, { chunkGroupId: 'grp-orig' }),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'head',
          status: 'superseded',
          matchSimilarity: 0.78,
          activeReplacement: rep,
        },
      ];

      const result = applyEpisodeSupersessions(docs, matches, { scoreThreshold: 0.5, limit: 5 });

      expect(result.memories).toHaveLength(2);
      expect(result.memories[0]?.metadata?.score).toBeCloseTo(0.62, 5);
      expect(result.memories[0]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.82,
        replacements: [rep],
      });
      expect(result.memories[1]?.metadata?.score).toBeCloseTo(0.62, 5);
      expect(result.memories[1]?.metadata?.supersession).toEqual({
        superseded: true,
        originalScore: 0.82,
        replacements: [],
      });
    });
  });

  describe('mergeSurfacedReplacements', () => {
    it('returns the original facts reference when surfacedReplacements is empty', () => {
      const facts: FactForPrompt[] = [{ id: 'f-1', statement: 'reserved fact' }];
      expect(mergeSurfacedReplacements(facts, [])).toBe(facts);
    });

    it('inserts surfaced replacements immediately after insertAfterIndex, promotes duplicates out of the similarity tail, and keeps remaining similarity facts after them', () => {
      const facts: FactForPrompt[] = [
        { id: 'f-reserved', statement: 'reserved identity fact' },
        { id: 'f-sim-1', statement: 'first similarity fact' },
        { id: 'f-sim-promoted', statement: 'tail similarity fact that is also a replacement' },
        { id: 'f-sim-2', statement: 'second similarity fact' },
      ];
      const surfaced: FactForPrompt[] = [
        { id: 'f-reserved', statement: 'already reserved — must be skipped' },
        { id: 'f-sim-promoted', statement: 'promoted active replacement' },
        { id: 'f-new', statement: 'surfaced active replacement' },
        { id: 'f-new', statement: 'duplicate inside surfaced' },
      ];

      const merged = mergeSurfacedReplacements(facts, surfaced, 1);

      expect(merged.map(f => f.id)).toEqual([
        'f-reserved',
        'f-sim-promoted',
        'f-new',
        'f-sim-1',
        'f-sim-2',
      ]);
      expect(merged[0]?.statement).toBe('reserved identity fact');
    });

    it('returns the original facts reference when all surfaced replacements are already present in the reserved prefix', () => {
      const facts: FactForPrompt[] = [
        { id: 'f-1', statement: 'already reserved' },
        { id: 'f-2', statement: 'similarity tail fact' },
      ];
      const surfaced: FactForPrompt[] = [{ id: 'f-1', statement: 'already reserved' }];

      expect(mergeSurfacedReplacements(facts, surfaced, 1)).toBe(facts);
    });

    it('defaults insertAfterIndex to 0 and clamps out-of-range insertAfterIndex values', () => {
      const facts: FactForPrompt[] = [
        { id: 'f-a', statement: 'fact a' },
        { id: 'f-b', statement: 'fact b' },
      ];
      const surfaced: FactForPrompt[] = [{ id: 'f-rep', statement: 'replacement' }];

      expect(mergeSurfacedReplacements(facts, surfaced).map(f => f.id)).toEqual([
        'f-rep',
        'f-a',
        'f-b',
      ]);
      expect(mergeSurfacedReplacements(facts, surfaced, -5).map(f => f.id)).toEqual([
        'f-rep',
        'f-a',
        'f-b',
      ]);
      expect(mergeSurfacedReplacements(facts, surfaced, 99).map(f => f.id)).toEqual([
        'f-a',
        'f-b',
        'f-rep',
      ]);
    });

    it('wiring: applyEpisodeSupersessions + mergeSurfacedReplacements + selectFacts preserves reserved and penalty-dropped replacement under a tight fact budget', () => {
      const replacement = makeReplacement(
        'f-quit-monster',
        '{user} quit drinking Monster energy drinks'
      );
      const docs = [
        makeDoc('m-stale', 0.65), // 0.65 - 0.20 = 0.45 < 0.50 -> dropped by penalty
        makeDoc('m-clean', 0.64),
      ];
      const matches: EpisodeSupersessionMatch[] = [
        {
          memoryId: 'm-stale',
          status: 'superseded',
          matchSimilarity: 0.78,
          activeReplacement: replacement,
        },
      ];

      const processed = applyEpisodeSupersessions(docs, matches, {
        scoreThreshold: 0.5,
        limit: 2,
      });
      expect(processed.memories.map(d => d.metadata?.id)).toEqual(['m-clean']);
      expect(processed.droppedByPenaltyCount).toBe(1);
      expect(processed.surfacedReplacements).toHaveLength(1);

      const reservedFact: FactForPrompt = {
        id: 'f-reserved-0',
        statement: '{user} prefers herbal tea in the evening',
      };
      const tailFacts: FactForPrompt[] = Array.from({ length: 9 }, (_, i) => ({
        id: `f-tail-${i}`,
        statement: `{user} enjoys hiking trail number ${i + 1} on sunny weekends`,
      }));
      const retrievedFacts: FactForPrompt[] = [reservedFact, ...tailFacts];

      const mergedFacts = mergeSurfacedReplacements(
        retrievedFacts,
        processed.surfacedReplacements,
        1
      );
      expect(mergedFacts).toHaveLength(11);

      const names = { subjectName: 'Alice', personalityName: 'Nova' };
      const countTokens = (text: string): number => Math.ceil(text.length / 4);
      const twoFactTokens =
        countTokens(getFactsWrapperOverheadText(names.subjectName)) +
        countTokens(formatSingleFact(reservedFact, names)) +
        countTokens(formatSingleFact(processed.surfacedReplacements[0]!, names));
      const tightMemoryBudget = Math.ceil((twoFactTokens + 1) / FACT_BUDGET_MAX_FRACTION);

      const { selectedFacts } = selectFacts(mergedFacts, tightMemoryBudget, countTokens, names);

      expect(selectedFacts.map(f => f.id)).toEqual(['f-reserved-0', 'f-quit-monster']);
    });
  });
});
