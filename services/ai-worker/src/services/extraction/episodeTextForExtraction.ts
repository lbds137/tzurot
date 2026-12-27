import {
  ASSISTANT_SEPARATOR,
  isWrappedForwardedContent,
  parseSharedSegments,
  renderSharedSegments,
  splitMemoryContent,
  USER_PREFIX,
} from '@tzurot/common-types/utils/memoryContentSplit';
import { escapeXmlContent } from '@tzurot/common-types/utils/promptSanitizer';

const REFERENCED_MARKER = '[Referenced content: ';
const FORWARDED_MARKER = '[Forwarded content: ';
const CONTINUATION_CHUNK_PREFIX = /^\{(?:user|assistant)\} \(continued\): /;

/**
 * The episode text fact extraction may read: the turns as the user and the
 * character wrote them, with `[Referenced content: ...]` blocks stripped and
 * user-side `>`/`>>>` quotes and forwarded turns wrapped in
 * `<shared_text kind="quote|forward">`. Content is XML-escaped for the
 * extraction data fence. Returns null when a referenced block cannot be split
 * out cleanly, or for chunked oversized rows (`{user} (continued): ` /
 * `{assistant} (continued): ` and chunk 0 of a split forward). Off-template
 * text without a referenced/forwarded/continuation marker passes through on
 * purpose (XML-escaped) so legacy free-form notes still yield facts.
 */
export function episodeTextForExtraction(content: string): string | null {
  const hasMarker = content.includes(REFERENCED_MARKER);
  const split = splitMemoryContent(content);
  if (split === null) {
    // Off-template text without a referenced/forwarded/continuation marker
    // passes through on purpose (legacy free-form notes still yield facts),
    // XML-escaped for the data fence.
    if (
      hasMarker ||
      content.includes(FORWARDED_MARKER) ||
      CONTINUATION_CHUNK_PREFIX.test(content)
    ) {
      return null;
    }
    return escapeXmlContent(content);
  }
  if (hasMarker) {
    if (isWrappedForwardedContent(split.user)) {
      // Real outer referenced content was already split off by splitMemoryContent;
      // an inline (single-newline) literal `[Referenced content: ` inside a
      // wrapped forward stays intact, while any blank-line marker or assistant
      // marker drops fail-closed.
      if (
        split.assistant.includes(REFERENCED_MARKER) ||
        split.user.includes('\n\n[Referenced content: ')
      ) {
        return null;
      }
    } else if (
      split.referenced === null ||
      split.user.includes(REFERENCED_MARKER) ||
      split.assistant.includes(REFERENCED_MARKER)
    ) {
      return null;
    }
  }
  const formattedUser = renderSharedSegments(parseSharedSegments(split.user), escapeXmlContent);
  const formattedAssistant = escapeXmlContent(split.assistant);
  return `${USER_PREFIX}${formattedUser}${ASSISTANT_SEPARATOR}${formattedAssistant}`;
}
