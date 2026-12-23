/**
 * One-line summary of a diagnostic entry's privacy mode for /inspect.
 *
 * Yes/No words only, with no colour or emoji signal. Mode names are deliberately
 * absent: the names are changing, so the line states the three behaviours.
 */

import type { TurnMode } from '@tzurot/common-types/types/schemas/message';

const yesNo = (value: boolean): string => (value ? 'Yes' : 'No');

/**
 * Returns the summary line, or undefined when the entry carries no mode (written
 * before the mode was recorded, or by a job that carried none). Callers render
 * no line at all on undefined.
 */
export function formatTurnModeLine(turnMode: TurnMode | undefined): string | undefined {
  if (turnMode === undefined) {
    return undefined;
  }
  return `**Uses the past:** ${yesNo(turnMode.usesPast)} · **Leaves a trace:** ${yesNo(turnMode.leavesTrace)} · **Knows the person:** ${yesNo(turnMode.knowsYou)}`;
}
