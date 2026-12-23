/**
 * Pure helpers that decide whether a stored memory or pending row belongs to a
 * reply.
 */

import { splitMemoryContent } from '@tzurot/common-types/utils/memoryContentSplit';
import { chunkPrefix } from './untriggeredMemoryCandidates.js';

/**
 * How long after a reply row's `createdAt` an untriggered memory of it can
 * still appear: the bot tracks a job for at most 40 minutes
 * (`TRACKED_JOB_MAX_LIFETIME_MS` in bot-client's `JobTracker`), so the worker
 * cannot store a memory for the reply later than that. The gateway's
 * edit/reroll plan (`historyEditMemoryPrimary.ts`) alone also uses it as an age
 * rule: the age past which a same-trigger memory with another reply text can no
 * longer belong to a reroll in flight.
 */
export const UNTRIGGERED_MEMORY_WINDOW_MS = 40 * 60 * 1000;

/** The reply half of a stored exchange text, or null when it does not parse. */
export function storedReply(text: string): string | null {
  return splitMemoryContent(text)?.assistant ?? null;
}

/** How much of two replies' starts must agree for one to be a changed copy of the other. */
const REPLY_START_LENGTH = 80;

export function stripWhitespace(text: string): string {
  return text.replace(/\s+/g, '');
}

/**
 * Whether two reply texts are the same apart from whitespace. History rebuilt
 * from Discord chunks loses the newline at each split, which the stored memory
 * still has. A text with nothing but whitespace is the same as none.
 */
export function sameReplyText(a: string, b: string): boolean {
  const stripped = stripWhitespace(a);
  return stripped !== '' && stripped === stripWhitespace(b);
}

/**
 * Whether two reply texts start the same, ignoring whitespace: one may have a
 * longer or edited tail. When either has fewer than `REPLY_START_LENGTH`
 * non-whitespace characters, only the same non-empty text counts.
 */
export function resemblesReply(a: string, b: string): boolean {
  const [left, right] = [stripWhitespace(a), stripWhitespace(b)];
  if (left.length < REPLY_START_LENGTH || right.length < REPLY_START_LENGTH) {
    return left !== '' && left === right;
  }
  return left.slice(0, REPLY_START_LENGTH) === right.slice(0, REPLY_START_LENGTH);
}

/** A shorter reply is too little text to be told from another exchange by its start. */
export function hasProvableStart(reply: string): boolean {
  return stripWhitespace(reply).length >= REPLY_START_LENGTH;
}

/** Whether a stored exchange text holds this reply; an unparseable text holds none. */
export function holdsReply(text: string, reply: string): boolean {
  const stored = storedReply(text);
  return stored !== null && sameReplyText(stored, reply);
}

/** Whether a chunk holds the reply's start, ignoring whitespace. */
export function holdsReplyStart(text: string, reply: string): boolean {
  const start = stripWhitespace(chunkPrefix(reply));
  return start !== '' && stripWhitespace(text).includes(start);
}

/** The `messageIds` a pending row's metadata carries (empty when absent or malformed). */
export function pendingMessageIds(metadata: unknown): string[] {
  if (typeof metadata !== 'object' || metadata === null || !('messageIds' in metadata)) {
    return [];
  }
  const ids: unknown = metadata.messageIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
}
