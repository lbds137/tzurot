import {
  ASSISTANT_SEPARATOR,
  splitMemoryContent,
  USER_PREFIX,
} from '@tzurot/common-types/utils/memoryContentSplit';

const REFERENCED_MARKER = '[Referenced content: ';

/**
 * The episode text fact extraction may read: the user and character turns
 * only. Content without a referenced-content block is returned unchanged.
 * Returns null when the block cannot be split out cleanly.
 */
export function episodeTextForExtraction(content: string): string | null {
  if (!content.includes(REFERENCED_MARKER)) {
    return content;
  }
  const split = splitMemoryContent(content);
  if (split === null || split.referenced === null) {
    return null;
  }
  if (split.user.includes(REFERENCED_MARKER) || split.assistant.includes(REFERENCED_MARKER)) {
    return null;
  }
  return `${USER_PREFIX}${split.user}${ASSISTANT_SEPARATOR}${split.assistant}`;
}
