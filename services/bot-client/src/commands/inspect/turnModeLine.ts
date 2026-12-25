/**
 * Summary of a diagnostic entry's privacy mode for /inspect: one line per
 * Yes/No behaviour, with a `**Mode:**` line above them when they match a
 * named mode.
 *
 * The three behaviours are in Yes/No words; the Mode line names the mode when
 * they match one. Named: `Knows the person` yes gives the named mode of its
 * switches; all three no is Stranger. Any other mix with `Knows the person` no
 * has no name, so no Mode line.
 */

import {
  SESSION_MODE_LABELS,
  STRANGER_LABEL,
  sessionModeFor,
} from '@tzurot/common-types/types/memory-modes';
import { turnModeSchema, type TurnMode } from '@tzurot/common-types/types/schemas/message';

const yesNo = (value: boolean): string => (value ? 'Yes' : 'No');

/** Parse a stored turnMode value once so callers never disagree on malformed data. */
function parseTurnMode(turnMode: unknown): TurnMode | undefined {
  if (turnMode === undefined) {
    return undefined;
  }
  const parsed = turnModeSchema.safeParse(turnMode);
  return parsed.success ? parsed.data : undefined;
}

/** The mode's name, or undefined when the three behaviours match no named mode. */
function modeName(turnMode: TurnMode): string | undefined {
  if (turnMode.knowsYou) {
    return SESSION_MODE_LABELS[
      sessionModeFor({ fresh: !turnMode.usesPast, incognito: !turnMode.leavesTrace })
    ];
  }
  return !turnMode.usesPast && !turnMode.leavesTrace ? STRANGER_LABEL : undefined;
}

/**
 * Whether the turn skipped memory retrieval, for the `Memories skipped` label.
 * `freshModeEnabled` alone is not enough: an anonymous summon skips retrieval
 * but reports the fresh flag as false (MemoryRetriever returns it that way), so
 * the turn mode can still show the skip.
 */
export function memoriesSkipped(freshModeEnabled: boolean, turnMode: unknown): boolean {
  return freshModeEnabled || parseTurnMode(turnMode)?.usesPast === false;
}

/**
 * Returns the summary line, or undefined when the entry carries no mode (written
 * before the mode was recorded, or by a job that carried none). Also undefined
 * when the stored value does not parse (null, a non-object, a partial object);
 * no writer produces those today. Callers render no line at all on undefined.
 */
export function formatTurnModeLine(turnMode: unknown): string | undefined {
  const mode = parseTurnMode(turnMode);
  if (mode === undefined) {
    return undefined;
  }
  const behaviours = `**Uses the past:** ${yesNo(mode.usesPast)}\n**Leaves a trace:** ${yesNo(mode.leavesTrace)}\n**Knows the person:** ${yesNo(mode.knowsYou)}`;
  const name = modeName(mode);
  return name === undefined ? behaviours : `**Mode:** ${name}\n${behaviours}`;
}
