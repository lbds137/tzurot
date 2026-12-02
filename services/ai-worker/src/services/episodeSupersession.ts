/**
 * Episode supersession filtering, score demotion, annotation, and replacement
 * surfacing for episodic retrieval.
 *
 * Pure leaf module: given retrieved episodes and their matching superseded or
 * forgotten facts, excludes forgotten matches, demotes superseded matches so
 * indirect cues fall below threshold while clean memories backfill, stamps
 * surviving superseded episodes for prompt annotation, and surfaces active
 * replacement facts for episodes that appeared in the pre-penalty top-limit.
 */

import type { FactForPrompt, MemoryDocument } from './ConversationalRAGTypes.js';

/** Minimum cosine similarity between an episode and its superseded/forgotten fact to match. */
export const EPISODE_FACT_MATCH_THRESHOLD = 0.58;

/** Score penalty subtracted from episodes matching a superseded fact. */
export const SUPERSEDED_SCORE_PENALTY = 0.2;

/** Maximum hop depth when walking `memory_facts.superseded_by_id` chains. */
export const SUPERSESSION_CHAIN_MAX_DEPTH = 20;

/** Multiplier applied to `memoryLimit` when over-fetching candidates for backfill. */
export const SUPERSESSION_OVERFETCH_FACTOR = 1.5;

/** Active replacement fact reached at the terminal end of a supersession chain. */
export interface EpisodeSupersessionReplacement {
  id: string;
  statement: string;
  personalityId: string;
  personalityName: string;
}

/** One episode-to-superseded/forgotten-fact match returned by `FactStore.findEpisodeSupersessions`. */
export interface EpisodeSupersessionMatch {
  memoryId: string;
  status: 'superseded' | 'forgotten';
  matchSimilarity: number;
  activeReplacement: EpisodeSupersessionReplacement | null;
}

/** Configuration for {@link applyEpisodeSupersessions}. */
export interface ApplyEpisodeSupersessionsOptions {
  scoreThreshold: number;
  limit: number;
  penalty?: number;
}

/** Result of {@link applyEpisodeSupersessions}. */
export interface ApplyEpisodeSupersessionsResult {
  memories: MemoryDocument[];
  surfacedReplacements: FactForPrompt[];
  excludedForgottenCount: number;
  demotedCount: number;
  droppedByPenaltyCount: number;
}

type ResolvedDocStatus =
  | { kind: 'clean' }
  | { kind: 'forgotten' }
  | { kind: 'superseded'; replacements: EpisodeSupersessionReplacement[] };

/**
 * Compute the over-fetch candidate limit for supersession backfill.
 * Returns `0` for non-positive limits.
 */
export function computeOverfetchLimit(limit: number): number {
  return limit <= 0 ? 0 : Math.ceil(limit * SUPERSESSION_OVERFETCH_FACTOR);
}

/**
 * Trim `memories` to at most `limit` logical slots while keeping all sibling
 * chunks of any kept `chunkGroupId` together so a chunked memory is never split
 * mid-group. Preserves input order.
 */
export function trimMemoriesToLimit(memories: MemoryDocument[], limit: number): MemoryDocument[] {
  if (limit <= 0 || memories.length === 0) {
    return [];
  }

  const kept: MemoryDocument[] = [];
  const keptChunkGroups = new Set<string>();
  let logicalSlots = 0;

  for (const doc of memories) {
    const groupId = doc.metadata?.chunkGroupId;
    if (typeof groupId === 'string' && groupId.length > 0) {
      if (keptChunkGroups.has(groupId)) {
        kept.push(doc);
      } else if (logicalSlots < limit) {
        keptChunkGroups.add(groupId);
        logicalSlots += 1;
        kept.push(doc);
      }
    } else if (logicalSlots < limit) {
      logicalSlots += 1;
      kept.push(doc);
    }
  }

  return kept;
}

/**
 * Collapse a list of matches for one episode (or chunk group) into a single
 * effective status. Any forgotten match wins over superseded; otherwise
 * distinct active replacements are ordered by `matchSimilarity` descending.
 */
function resolveMatchesStatus(docMatches: EpisodeSupersessionMatch[]): ResolvedDocStatus {
  if (docMatches.length === 0) {
    return { kind: 'clean' };
  }
  if (docMatches.some(match => match.status === 'forgotten')) {
    return { kind: 'forgotten' };
  }

  const sorted = [...docMatches].sort((a, b) => b.matchSimilarity - a.matchSimilarity);
  const replacements: EpisodeSupersessionReplacement[] = [];
  const seenReplacementIds = new Set<string>();

  for (const match of sorted) {
    const rep = match.activeReplacement;
    if (rep === null || seenReplacementIds.has(rep.id)) {
      continue;
    }
    seenReplacementIds.add(rep.id);
    replacements.push(rep);
  }

  return { kind: 'superseded', replacements };
}

/**
 * Build lookup maps for direct memory matches and chunk-group-propagated
 * matches so every chunk sharing a `chunkGroupId` inherits the combined status
 * of its siblings (forgotten wins over superseded; replacements merge).
 */
function buildStatusResolver(
  memories: MemoryDocument[],
  matches: EpisodeSupersessionMatch[]
): (doc: MemoryDocument) => ResolvedDocStatus {
  const matchesByMemoryId = new Map<string, EpisodeSupersessionMatch[]>();
  for (const match of matches) {
    const bucket = matchesByMemoryId.get(match.memoryId);
    if (bucket !== undefined) {
      bucket.push(match);
    } else {
      matchesByMemoryId.set(match.memoryId, [match]);
    }
  }

  const matchesByChunkGroup = new Map<string, EpisodeSupersessionMatch[]>();
  for (const doc of memories) {
    const groupId = doc.metadata?.chunkGroupId;
    const memoryId = doc.metadata?.id;
    if (
      typeof groupId !== 'string' ||
      groupId.length === 0 ||
      typeof memoryId !== 'string' ||
      memoryId.length === 0
    ) {
      continue;
    }
    const directMatches = matchesByMemoryId.get(memoryId);
    if (directMatches === undefined || directMatches.length === 0) {
      continue;
    }
    const groupBucket = matchesByChunkGroup.get(groupId);
    if (groupBucket !== undefined) {
      groupBucket.push(...directMatches);
    } else {
      matchesByChunkGroup.set(groupId, [...directMatches]);
    }
  }

  const statusByChunkGroup = new Map<string, ResolvedDocStatus>();
  for (const [groupId, groupMatches] of matchesByChunkGroup) {
    statusByChunkGroup.set(groupId, resolveMatchesStatus(groupMatches));
  }

  const statusByMemoryId = new Map<string, ResolvedDocStatus>();
  for (const [memoryId, memoryMatches] of matchesByMemoryId) {
    statusByMemoryId.set(memoryId, resolveMatchesStatus(memoryMatches));
  }

  return (doc: MemoryDocument): ResolvedDocStatus => {
    const groupId = doc.metadata?.chunkGroupId;
    if (typeof groupId === 'string' && groupId.length > 0) {
      return statusByChunkGroup.get(groupId) ?? { kind: 'clean' };
    }
    const memoryId = doc.metadata?.id;
    if (typeof memoryId === 'string' && memoryId.length > 0) {
      return statusByMemoryId.get(memoryId) ?? { kind: 'clean' };
    }
    return { kind: 'clean' };
  };
}

/**
 * Collect distinct active replacement facts from superseded (never forgotten)
 * episodes within the pre-penalty top-`limit` window, so both surviving and
 * penalty-dropped episodes surface their current replacement into `<facts>`
 * while low-ranked over-fetch tail candidates do not.
 */
function collectSurfacedReplacements(
  prePenaltyTop: MemoryDocument[],
  resolveStatus: (doc: MemoryDocument) => ResolvedDocStatus
): FactForPrompt[] {
  const surfaced: FactForPrompt[] = [];
  const seenIds = new Set<string>();

  for (const doc of prePenaltyTop) {
    const status = resolveStatus(doc);
    if (status.kind !== 'superseded') {
      continue;
    }
    for (const rep of status.replacements) {
      if (seenIds.has(rep.id)) {
        continue;
      }
      seenIds.add(rep.id);
      surfaced.push({
        id: rep.id,
        statement: rep.statement,
        personalityId: rep.personalityId,
        personalityName: rep.personalityName,
      });
    }
  }

  return surfaced;
}

/**
 * Apply forgotten exclusion, superseded score demotion, annotation stamping,
 * clean-episode backfill re-sorting, limit trimming, and replacement surfacing.
 */
export function applyEpisodeSupersessions(
  memories: MemoryDocument[],
  matches: EpisodeSupersessionMatch[],
  options: ApplyEpisodeSupersessionsOptions
): ApplyEpisodeSupersessionsResult {
  if (matches.length === 0) {
    return {
      memories: trimMemoriesToLimit(memories, options.limit),
      surfacedReplacements: [],
      excludedForgottenCount: 0,
      demotedCount: 0,
      droppedByPenaltyCount: 0,
    };
  }

  const penalty = options.penalty ?? SUPERSEDED_SCORE_PENALTY;
  const resolveStatus = buildStatusResolver(memories, matches);
  const prePenaltyTop = trimMemoriesToLimit(memories, options.limit);
  const surfacedReplacements = collectSurfacedReplacements(prePenaltyTop, resolveStatus);

  const surviving: MemoryDocument[] = [];
  let excludedForgottenCount = 0;
  let demotedCount = 0;
  let droppedByPenaltyCount = 0;
  let survivingDemotedCount = 0;

  for (const doc of memories) {
    const status = resolveStatus(doc);
    if (status.kind === 'forgotten') {
      excludedForgottenCount += 1;
      continue;
    }
    if (status.kind === 'superseded') {
      const penalizedScore = Math.max(0, (doc.metadata?.score ?? 0) - penalty);
      demotedCount += 1;
      if (penalizedScore < options.scoreThreshold) {
        droppedByPenaltyCount += 1;
        continue;
      }
      survivingDemotedCount += 1;
      surviving.push({
        ...doc,
        metadata: {
          ...doc.metadata,
          score: penalizedScore,
          supersession: {
            superseded: true as const,
            replacements: status.replacements,
          },
        },
      });
      continue;
    }
    surviving.push(doc);
  }

  if (survivingDemotedCount > 0) {
    surviving.sort((a, b) => (b.metadata?.score ?? 0) - (a.metadata?.score ?? 0));
  }

  return {
    memories: trimMemoriesToLimit(surviving, options.limit),
    surfacedReplacements,
    excludedForgottenCount,
    demotedCount,
    droppedByPenaltyCount,
  };
}

/**
 * Append surfaced active replacement facts to retrieved `<facts>` without
 * duplicating any fact id already present, preserving existing order (including
 * reserved facts placed at the front).
 */
export function mergeSurfacedReplacements(
  facts: FactForPrompt[],
  surfacedReplacements: FactForPrompt[]
): FactForPrompt[] {
  if (surfacedReplacements.length === 0) {
    return facts;
  }

  const seenIds = new Set<string>(
    facts.map(f => f.id).filter((id): id is string => id !== undefined)
  );
  const toAppend: FactForPrompt[] = [];

  for (const replacement of surfacedReplacements) {
    if (replacement.id !== undefined) {
      if (seenIds.has(replacement.id)) {
        continue;
      }
      seenIds.add(replacement.id);
    }
    toAppend.push(replacement);
  }

  if (toAppend.length === 0) {
    return facts;
  }

  return [...facts, ...toAppend];
}
