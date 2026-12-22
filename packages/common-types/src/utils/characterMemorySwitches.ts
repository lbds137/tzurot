/**
 * Per-character memory switches — the ONE place that decides whether condensed
 * memories and the recent-days recap are on for a character.
 *
 * Two stores feed the answer: the id-keyed `characterMemorySwitches` map (an
 * explicit choice) and the slug lists. An explicit choice always wins; a
 * character the map says nothing about follows its list.
 */

import type { SystemSettings } from '../schemas/api/systemSettings.js';

/** The character being decided: the map is keyed by id, the lists by slug. */
export interface MemorySwitchCharacter {
  id: string;
  slug: string;
}

export interface CondensedMemoriesResolution {
  enabled: boolean;
  /** 'explicit' = the map decided; 'automatic' = list membership decided. */
  source: 'explicit' | 'automatic';
}

export interface RecentDaysRecapResolution {
  enabled: boolean;
  /**
   * 'explicit' = the map decided. 'legacy-list' = the slug is on the recap
   * list, which does not record who added it, so it must never be worded as
   * the owner's own choice. 'default' = neither.
   */
  source: 'explicit' | 'legacy-list' | 'default';
}

/** Whether this character's older memories render condensed. */
export function resolveCondensedMemories(
  character: MemorySwitchCharacter,
  settings: Pick<SystemSettings, 'characterMemorySwitches'> & {
    archiveSplitRenderPersonalities: readonly string[];
  }
): CondensedMemoriesResolution {
  const choice = settings.characterMemorySwitches[character.id]?.condensed;
  if (choice !== undefined) {
    return { enabled: choice === 'on', source: 'explicit' };
  }
  return {
    enabled: settings.archiveSplitRenderPersonalities.includes(character.slug),
    source: 'automatic',
  };
}

/** Whether this character gets the recent-days recap (generated and shown). */
export function resolveRecentDaysRecap(
  character: MemorySwitchCharacter,
  settings: Pick<SystemSettings, 'characterMemorySwitches'> & {
    recentDaysDigestPersonalities: readonly string[];
  }
): RecentDaysRecapResolution {
  const choice = settings.characterMemorySwitches[character.id]?.recap;
  if (choice !== undefined) {
    return { enabled: choice === 'on', source: 'explicit' };
  }
  return settings.recentDaysDigestPersonalities.includes(character.slug)
    ? { enabled: true, source: 'legacy-list' }
    : { enabled: false, source: 'default' };
}

/**
 * The explicit recap choices as two id sets, for a query that cannot call the
 * resolver row by row. The recap list still applies to every id in neither.
 */
export function partitionRecapSwitches(switches: SystemSettings['characterMemorySwitches']): {
  onIds: string[];
  offIds: string[];
} {
  const onIds: string[] = [];
  const offIds: string[] = [];
  for (const [id, choice] of Object.entries(switches)) {
    if (choice.recap === 'on') {
      onIds.push(id);
    } else if (choice.recap === 'off') {
      offIds.push(id);
    }
  }
  return { onIds, offIds };
}
