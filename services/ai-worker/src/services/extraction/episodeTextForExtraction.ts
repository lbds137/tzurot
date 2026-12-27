import {
  ASSISTANT_SEPARATOR,
  splitMemoryContent,
  stripQuoteLines,
  USER_PREFIX,
} from '@tzurot/common-types/utils/memoryContentSplit';

const REFERENCED_MARKER = '[Referenced content: ';

/**
 * The episode text fact extraction may read: the turns as the user and the
 * character wrote them. A referenced-content block and `> ` quote lines are
 * removed from the user turn only. Returns null when a referenced block cannot
 * be split out cleanly. Content that is not a templated turn is returned
 * unchanged unless it has a marker, which makes it null.
 */
export function episodeTextForExtraction(content: string): string | null {
  const hasMarker = content.includes(REFERENCED_MARKER);
  const split = splitMemoryContent(content);
  if (split === null) {
    return hasMarker ? null : content;
  }
  if (
    hasMarker &&
    (split.referenced === null ||
      split.user.includes(REFERENCED_MARKER) ||
      split.assistant.includes(REFERENCED_MARKER))
  ) {
    return null;
  }
  const user = stripQuoteLines(split.user);
  if (split.referenced === null && user.strippedCount === 0) {
    return content;
  }
  return `${USER_PREFIX}${user.text}${ASSISTANT_SEPARATOR}${split.assistant}`;
}
