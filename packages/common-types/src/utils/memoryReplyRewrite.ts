/**
 * Rewrites either half of a stored exchange text
 * (`{user}: <message>\n{assistant}: <reply>`):
 * - `rewriteReplyInExchangeText` replaces the assistant half, shared by the
 *   gateway (which rewrites memory and pending-memory rows) and bot-client
 *   (which refuses an edit before touching Discord when the new reply would
 *   break the template).
 * - `rewriteUserInExchangeText` replaces the user half while keeping any
 *   user-part or trailing referenced-content block intact, used when a user
 *   edits their own message on Discord.
 */

import {
  ASSISTANT_SEPARATOR,
  REFERENCED_BLOCK_RE,
  splitMemoryContent,
  USER_PREFIX,
} from './memoryContentSplit.js';

/**
 * Replace the assistant reply in a stored exchange text, keeping the trailing
 * referenced-content block.
 *
 * @returns the new text, or `null` when the stored text is not in the template
 * or the new reply would make the result unparseable.
 */
export function rewriteReplyInExchangeText(text: string, newReply: string): string | null {
  if (splitMemoryContent(text) === null) {
    return null;
  }
  const sepIndex = text.indexOf(ASSISTANT_SEPARATOR);
  const headEnd = sepIndex + ASSISTANT_SEPARATOR.length;
  const trailingRef = REFERENCED_BLOCK_RE.exec(text.slice(headEnd))?.[0] ?? '';
  const rewritten = text.slice(0, headEnd) + newReply + trailingRef;
  return splitMemoryContent(rewritten) === null ? null : rewritten;
}

/**
 * Replace the user message in a stored exchange text, keeping any user-part or
 * trailing referenced-content block and the assistant reply.
 *
 * @returns the new text, or `null` when the stored text is not in the template
 * or the new user text would make the result unparseable or fail round-trip
 * parsing (e.g. containing `\n{assistant}: ` or smuggling a referenced block).
 */
export function rewriteUserInExchangeText(text: string, newUser: string): string | null {
  if (splitMemoryContent(text) === null) {
    return null;
  }
  const sepIndex = text.indexOf(ASSISTANT_SEPARATOR);
  const userSegment = text.slice(USER_PREFIX.length, sepIndex);
  const userRef = REFERENCED_BLOCK_RE.exec(userSegment)?.[0] ?? '';
  const rewritten = USER_PREFIX + newUser + userRef + text.slice(sepIndex);
  const parsed = splitMemoryContent(rewritten);
  return parsed?.user === newUser ? rewritten : null;
}
