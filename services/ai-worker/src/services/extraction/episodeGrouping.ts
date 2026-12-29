import { episodeTextForExtraction } from './episodeTextForExtraction.js';

export interface EpisodeGroup {
  personaId: string;
  isFiction: boolean;
  /** Episode ids for THIS group only — fact provenance must not leak episodes
   * from other personas sharing the batch window. */
  ids: string[];
  texts: string[];
  /** Oldest text-carrying episode's createdAt — checked against account-erasure
   * suppression records so only pre-deletion episodes drop deleted subjects. */
  oldestSourceAt: Date;
  /** Newest source episode's createdAt — becomes the fact's valid_from, so a
   * fact's recency reflects when its EVIDENCE is from, not when the extractor
   * ran (a bulk backfill of months-old episodes must not mint "fresh" facts). */
  newestSourceAt: Date;
}

interface EpisodeRow {
  id: string;
  content: string;
  personaId: string | null;
  isFiction: boolean;
  createdAt: Date;
}

function appendEpisodeText(group: EpisodeGroup, text: string, createdAt: Date): void {
  if (group.texts.length === 0) {
    group.oldestSourceAt = createdAt;
    group.newestSourceAt = createdAt;
  } else if (createdAt < group.oldestSourceAt) {
    group.oldestSourceAt = createdAt;
  } else if (createdAt > group.newestSourceAt) {
    group.newestSourceAt = createdAt;
  }
  group.texts.push(text);
}

/**
 * Group episodes by persona. An episode whose text cannot be read keeps its id
 * in normal mode, so its row is stamped done. In forced mode it is left out
 * entirely, so its prior facts and done stamp are not touched.
 */
export function groupEpisodesByPersona(
  episodes: EpisodeRow[],
  forceReextract: boolean
): { groups: Map<string, EpisodeGroup>; omittedCount: number } {
  const groups = new Map<string, EpisodeGroup>();
  let omittedCount = 0;
  for (const ep of episodes) {
    if (ep.personaId === null) {
      continue; // legacy rows without persona linkage — no fact scope to write into
    }
    const text = episodeTextForExtraction(ep.content);
    if (text === null) {
      omittedCount += 1;
      if (forceReextract) {
        continue;
      }
    }
    const group = groups.get(ep.personaId) ?? {
      personaId: ep.personaId,
      isFiction: ep.isFiction,
      ids: [],
      texts: [],
      oldestSourceAt: ep.createdAt,
      newestSourceAt: ep.createdAt,
    };
    group.ids.push(ep.id);
    if (text !== null) {
      appendEpisodeText(group, text, ep.createdAt);
    }
    groups.set(ep.personaId, group);
  }
  return { groups, omittedCount };
}
