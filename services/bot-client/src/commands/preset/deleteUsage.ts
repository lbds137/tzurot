/**
 * Delete-usage wording for the preset delete confirmation.
 *
 * The gateway reports plain booleans (no counts, no names), so the screen can say
 * what a delete clears without revealing how many people use the preset or who.
 */

import type { LlmConfigDeleteUsageResponse } from '@tzurot/common-types/schemas/api/llm-config';

type DeleteUsage = LlmConfigDeleteUsageResponse['usage'];

/** One line per usage flag, in the order the confirmation lists them. */
const USAGE_LINES: readonly { key: keyof DeleteUsage; line: string }[] = [
  { key: 'ownDefaultChat', line: 'Your default chat preset' },
  { key: 'ownDefaultVision', line: 'Your default vision preset' },
  { key: 'ownCharacterChat', line: 'Your chat preset for one or more characters' },
  { key: 'ownCharacterVision', line: 'Your vision preset for one or more characters' },
  { key: 'characterChatDefault', line: 'The chat preset of one or more characters' },
  { key: 'characterVisionDefault', line: 'The vision preset of one or more characters' },
  { key: 'otherPeople', line: 'Settings of other people who use this preset' },
];

/** The lines the delete will clear, empty when nothing points at the preset. */
export function describeDeleteUsage(usage: DeleteUsage): string[] {
  return USAGE_LINES.filter(entry => usage[entry.key]).map(entry => entry.line);
}
