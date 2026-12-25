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

const LEGACY_DISPLAY_PREFIX_RE = /^\[.+?\]: (.*)$/s;

/**
 * Resolve the replacement user body when `userBody` matches `previousUser`
 * (or its legacy `[DisplayName]: `-stripped form):
 * - exact or whitespace-normalized match -> `newUser`
 * - attachment/transcript tail (`${candidate}\n\n...`) -> `newUser + tail`
 * - otherwise -> `null` (compare-and-swap guard: refuse to clobber).
 */
function resolveReplacementUser(
  userBody: string,
  previousUser: string,
  newUser: string
): string | null {
  const candidates = [previousUser];
  const prefixMatch = LEGACY_DISPLAY_PREFIX_RE.exec(previousUser);
  if (prefixMatch !== null) {
    candidates.push(prefixMatch[1]);
  }
  const normalizedBody = userBody.replace(/\s+/g, '');
  for (const candidate of candidates) {
    if (userBody === candidate || normalizedBody === candidate.replace(/\s+/g, '')) {
      return newUser;
    }
    if (candidate.length > 0 && userBody.startsWith(`${candidate}\n\n`)) {
      return newUser + userBody.slice(candidate.length);
    }
  }
  return null;
}

/**
 * Replace the user message in a stored exchange text using compare-and-swap
 * against `previousUser`, keeping any attachment/transcript tail, user-part or
 * trailing referenced-content block, and assistant reply.
 *
 * @returns the new text, or `null` when the stored text is not in the
 * template, its user half does not match `previousUser`, or the replacement
 * would fail round-trip parsing (e.g. containing `\n{assistant}: ` or smuggling
 * a referenced block).
 */
export function rewriteUserInExchangeText(
  text: string,
  previousUser: string,
  newUser: string
): string | null {
  if (splitMemoryContent(text) === null) {
    return null;
  }
  const sepIndex = text.indexOf(ASSISTANT_SEPARATOR);
  const userSegment = text.slice(USER_PREFIX.length, sepIndex);
  const userRef = REFERENCED_BLOCK_RE.exec(userSegment)?.[0] ?? '';
  const userBody = userSegment.slice(0, userSegment.length - userRef.length);
  const replacementUser = resolveReplacementUser(userBody, previousUser, newUser);
  if (replacementUser === null) {
    return null;
  }
  const rewritten = USER_PREFIX + replacementUser + userRef + text.slice(sepIndex);
  const parsed = splitMemoryContent(rewritten);
  return parsed?.user === replacementUser ? rewritten : null;
}
