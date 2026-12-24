/**
 * One-line summary of a diagnostic entry's privacy mode for /inspect.
 *
 * Yes/No words for the three behaviours, plus a `**Mode:**` line naming the
 * mode when the three behaviours match one. Named: `Knows the person` yes gives
 * the named mode of its switches; all three no is Stranger. Any other mix with
 * `Knows the person` no has no name, so no Mode line.
 */

import { SESSION_MODE_LABELS, sessionModeFor } from '@tzurot/common-types/types/memory-modes';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';

const yesNo = (value: boolean): string => (value ? 'Yes' : 'No');

/** The mode's name, or undefined when the three behaviours match no named mode. */
function modeName(turnMode: TurnMode): string | undefined {
  if (turnMode.knowsYou) {
    return SESSION_MODE_LABELS[
      sessionModeFor({ fresh: !turnMode.usesPast, incognito: !turnMode.leavesTrace })
    ];
  }
  return !turnMode.usesPast && !turnMode.leavesTrace ? 'Stranger' : undefined;
}

/**
 * Whether the turn skipped memory retrieval, for the `Memories skipped` label.
 * `freshModeEnabled` alone is not enough: an anonymous summon skips retrieval
 * but reports the fresh flag as false (MemoryRetriever returns it that way), so
 * the turn mode can still show the skip.
 */
export function memoriesSkipped(
  freshModeEnabled: boolean,
  turnMode: TurnMode | undefined
): boolean {
  return freshModeEnabled || turnMode?.usesPast === false || turnMode?.knowsYou === false;
}

/**
 * Returns the summary line, or undefined when the entry carries no mode (written
 * before the mode was recorded, or by a job that carried none). Callers render
 * no line at all on undefined.
 */
export function formatTurnModeLine(turnMode: TurnMode | undefined): string | undefined {
  if (turnMode === undefined) {
    return undefined;
  }
  const behaviours = `**Uses the past:** ${yesNo(turnMode.usesPast)} · **Leaves a trace:** ${yesNo(turnMode.leavesTrace)} · **Knows the person:** ${yesNo(turnMode.knowsYou)}`;
  const name = modeName(turnMode);
  return name === undefined ? behaviours : `**Mode:** ${name}\n${behaviours}`;
}
