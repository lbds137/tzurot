/**
 * Link preparation for Edit Response.
 *
 * A link that was not already bare in the stored reply is sent in angle
 * brackets, so Discord shows no preview.
 */

import { EDIT_RESPONSE_MAX_CONTENT_LENGTH } from '@tzurot/common-types/constants/discord';
import { bracketUngivenLinks, extractBareLinks } from '@tzurot/common-types/utils/replyLinks';

export const BRACKETED_TOO_LONG_MESSAGE =
  'That text is too long once its links are wrapped in angle brackets. Shorten it a little and try again.';

export type PreparedEditedText =
  { kind: 'unchanged' } | { kind: 'too-long'; message: string } | { kind: 'ready'; text: string };

/**
 * Bracket any link in `newText` that was not already bare in `storedContent`,
 * then verify the result still differs from `storedContent` and fits the edit cap.
 */
export function prepareEditedText(newText: string, storedContent: string): PreparedEditedText {
  const editedText = bracketUngivenLinks(newText, new Set(extractBareLinks(storedContent)));
  if (editedText === storedContent) {
    return { kind: 'unchanged' };
  }
  if (editedText.length > EDIT_RESPONSE_MAX_CONTENT_LENGTH) {
    return { kind: 'too-long', message: BRACKETED_TOO_LONG_MESSAGE };
  }
  return { kind: 'ready', text: editedText };
}
