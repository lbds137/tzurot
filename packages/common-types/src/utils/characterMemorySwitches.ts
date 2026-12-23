/**
 * Per-character memory switches — the ONE place that decides whether condensed
 * memories and the recent-days recap are on for a character.
 *
 * Settings that feed the answer: the id-keyed `characterMemorySwitches` map (an
 * explicit choice), the recap's everyone switch, and the slug lists. An explicit
 * choice always wins. A character the map says nothing about is decided, for the
 * recap, by the everyone switch and then its list; for condensed memories, by
 * its list.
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
   * 'explicit' = the map decided. 'everyone' = the everyone switch is on,
   * whether or not the slug is also listed. 'legacy-list' = the slug is on the
   * recap list, which does not record who added it, so it must never be worded
   * as the owner's own choice. 'default' = none of these.
   */
  source: 'explicit' | 'everyone' | 'legacy-list' | 'default';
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

/**
 * Whether this character gets the recent-days recap (generated and shown).
 * The master switch `recentDaysDigestEnabled` is the caller's to check first.
 */
export function resolveRecentDaysRecap(
  character: MemorySwitchCharacter,
  settings: Pick<SystemSettings, 'characterMemorySwitches' | 'recentDaysDigestForEveryone'> & {
    recentDaysDigestPersonalities: readonly string[];
  }
): RecentDaysRecapResolution {
  const choice = settings.characterMemorySwitches[character.id]?.recap;
  if (choice !== undefined) {
    return { enabled: choice === 'on', source: 'explicit' };
  }
  if (settings.recentDaysDigestForEveryone) {
    return { enabled: true, source: 'everyone' };
  }
  return settings.recentDaysDigestPersonalities.includes(character.slug)
    ? { enabled: true, source: 'legacy-list' }
    : { enabled: false, source: 'default' };
}

/**
 * The explicit recap choices as two id sets, for a query that cannot call the
 * resolver row by row. The everyone switch and the recap list still apply to
 * every id in neither.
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
