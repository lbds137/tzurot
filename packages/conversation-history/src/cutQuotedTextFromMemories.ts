/**
 * Cut deleted messages' quoted text out of the memories and pending rows of
 * other exchanges that quoted them.
 *
 * When a stored Discord message is deleted, exchanges that replied to or
 * referenced it carry its text inside a trailing `[Referenced content: ...]`
 * block in the user half of `memories.content` and `pending_memories.text`.
 * This pass removes only the deleted quote's segment (keeping surviving quotes
 * and the rest of each exchange intact), writes long-term memories through the
 * injected allowlisted writer, retires unlocked non-corrected facts derived
 * from rewritten memories, and optionally enqueues fact re-extraction.
 * Pinned by `cutQuotedTextFromMemories.test.ts`.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { retireFactsOfMemories, type ConversationSyncEditHooks } from './memoryEditPropagation.js';

const logger = createLogger('cut-quoted-text-from-memories');

/** Upper bound on rows fetched per quoting scope (matches memoryEditPropagation). */
const MAX_LINKED_ROWS = 100;

/**
 * Minimum normalized length required before substring containment is used.
 * Shorter deleted quotes ("ok", "yes") match only an entire normalized window
 * so a still-live quote that merely contains the short phrase stays intact.
 */
const MIN_CONTAINMENT_NEEDLE_LENGTH = 40;

const USER_PREFIX = '{user}: ';
const ASSISTANT_SEPARATOR = '\n{assistant}: ';
const REFERENCED_BLOCK_MARKER = '\n\n[Referenced content: ';

/** Scope and Discord ids of a history row that quoted one or more deleted messages. */
export interface QuotingRowScope {
  readonly channelId: string;
  readonly personalityId: string;
  readonly personaId: string;
  readonly discordMessageIds: readonly string[];
}

/** Discord id and stored text of a deleted message whose quote must be cut. */
export interface DeletedQuote {
  readonly discordMessageId: string;
  readonly content: string;
}

/** Inputs for cutting deleted quotes from quoting exchanges' memories. */
export interface CutQuotesParams {
  readonly quotingRows: readonly QuotingRowScope[];
  readonly deletedQuotes: readonly DeletedQuote[];
}

/** Counts reported back to the deletion pass's summary log. */
export interface QuoteCutResult {
  readonly memoriesCut: number;
  readonly pendingsCut: number;
  readonly lockedSkipped: number;
  readonly chunkedSkipped: number;
}

interface DeletedNeedle {
  readonly normalized: string;
  readonly segmentCount: number;
  readonly matchByContainment: boolean;
}

interface GroupedScope {
  readonly channelId: string;
  readonly personalityId: string;
  readonly personaId: string;
  readonly discordMessageIds: string[];
}

/** Collapse whitespace runs so line-wrap and spacing differences still match. */
function normalizeForMatch(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** Build deduplicated, non-empty matching needles from deleted quotes. */
function buildDeletedNeedles(deletedQuotes: readonly DeletedQuote[]): DeletedNeedle[] {
  const seen = new Set<string>();
  const needles: DeletedNeedle[] = [];
  for (const quote of deletedQuotes) {
    const normalized = normalizeForMatch(quote.content);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    const segmentCount = Math.max(1, quote.content.trim().split('\n\n').length);
    needles.push({
      normalized,
      segmentCount,
      matchByContainment: normalized.length >= MIN_CONTAINMENT_NEEDLE_LENGTH,
    });
  }
  return needles;
}

function matchesNeedle(windowText: string, needle: DeletedNeedle): boolean {
  const normalizedWindow = normalizeForMatch(windowText);
  return needle.matchByContainment
    ? normalizedWindow.includes(needle.normalized)
    : normalizedWindow === needle.normalized;
}

/**
 * Drop every `\n\n`-joined segment (or contiguous window matching a
 * multi-paragraph deleted quote) matching a needle: exact normalized equality
 * for needles under 40 characters, or normalized substring containment at 40+.
 * Returns `null` when nothing matched.
 */
function dropMatchingSegments(
  blockBody: string,
  needles: readonly DeletedNeedle[]
): string[] | null {
  const segments = blockBody.split('\n\n');
  const dropped = new Set<number>();

  for (const needle of needles) {
    const width = needle.segmentCount;
    for (let i = 0; i + width <= segments.length; i++) {
      const windowText = width === 1 ? segments[i] : segments.slice(i, i + width).join('\n\n');
      if (matchesNeedle(windowText, needle)) {
        for (let offset = 0; offset < width; offset++) {
          dropped.add(i + offset);
        }
      }
    }
  }

  if (dropped.size === 0) {
    return null;
  }
  return segments.filter((_, index) => !dropped.has(index));
}

function hasReferencedBlock(section: string): boolean {
  return section.endsWith(']') && section.includes(REFERENCED_BLOCK_MARKER);
}

/**
 * Cut matching segments from a section's trailing `[Referenced content: ...]`
 * block. Returns the rewritten section, or `null` when absent or unchanged.
 */
function cutReferencedBlock(section: string, needles: readonly DeletedNeedle[]): string | null {
  if (!section.endsWith(']')) {
    return null;
  }
  const blockStart = section.indexOf(REFERENCED_BLOCK_MARKER);
  if (blockStart === -1) {
    return null;
  }
  const blockBody = section.slice(blockStart + REFERENCED_BLOCK_MARKER.length, -1);
  const survivors = dropMatchingSegments(blockBody, needles);
  if (survivors === null) {
    return null;
  }
  const prefix = section.slice(0, blockStart);
  if (survivors.length === 0) {
    return prefix;
  }
  return `${prefix}${REFERENCED_BLOCK_MARKER}${survivors.join('\n\n')}]`;
}

/**
 * Cut deleted quote segments out of a stored exchange (`{user}: ...\n{assistant}: ...`).
 * Recognizes the primary user-half trailing block (`LongTermMemoryService.ts`) and
 * falls back to a legacy assistant-tail block when the user half has none.
 * Returns the input unchanged when off-template, ambiguous, or no segment matched.
 */
function cutQuotedTextFromExchange(text: string, needles: readonly DeletedNeedle[]): string {
  if (!text.startsWith(USER_PREFIX)) {
    return text;
  }
  const sepIndex = text.indexOf(ASSISTANT_SEPARATOR);
  if (sepIndex === -1) {
    return text;
  }
  const assistantStart = sepIndex + ASSISTANT_SEPARATOR.length;
  if (text.includes(ASSISTANT_SEPARATOR, assistantStart)) {
    return text;
  }

  const userSection = text.slice(USER_PREFIX.length, sepIndex);
  const assistantSection = text.slice(assistantStart);
  const userHasBlock = hasReferencedBlock(userSection);
  const assistantHasBlock = hasReferencedBlock(assistantSection);

  // Ambiguous when both halves carry a trailing referenced block.
  if (userHasBlock && assistantHasBlock) {
    return text;
  }
  if (userHasBlock) {
    const rewrittenUser = cutReferencedBlock(userSection, needles);
    return rewrittenUser === null
      ? text
      : `${USER_PREFIX}${rewrittenUser}${ASSISTANT_SEPARATOR}${assistantSection}`;
  }
  if (assistantHasBlock) {
    const rewrittenAssistant = cutReferencedBlock(assistantSection, needles);
    return rewrittenAssistant === null
      ? text
      : `${USER_PREFIX}${userSection}${ASSISTANT_SEPARATOR}${rewrittenAssistant}`;
  }
  return text;
}

/** Group quoting rows by channel, personality, and persona with unique non-empty Discord ids. */
function groupQuotingRows(rows: readonly QuotingRowScope[]): GroupedScope[] {
  const byKey = new Map<
    string,
    { channelId: string; personalityId: string; personaId: string; ids: Set<string> }
  >();
  for (const row of rows) {
    const validIds = row.discordMessageIds.filter(id => id.length > 0);
    if (validIds.length === 0) {
      continue;
    }
    const key = `${row.channelId}:${row.personalityId}:${row.personaId}`;
    let entry = byKey.get(key);
    if (entry === undefined) {
      entry = {
        channelId: row.channelId,
        personalityId: row.personalityId,
        personaId: row.personaId,
        ids: new Set<string>(),
      };
      byKey.set(key, entry);
    }
    for (const id of validIds) {
      entry.ids.add(id);
    }
  }
  return [...byKey.values()].map(({ channelId, personalityId, personaId, ids }) => ({
    channelId,
    personalityId,
    personaId,
    discordMessageIds: [...ids],
  }));
}

/** Cut deleted quote segments from waiting `pending_memories` rows for one scope. */
async function cutPendingRowsForScope(
  prisma: PrismaClient,
  scope: GroupedScope,
  needles: readonly DeletedNeedle[]
): Promise<number> {
  const { personalityId, personaId, discordMessageIds } = scope;
  const pendingRows = await prisma.$queryRaw<{ id: string; text: string }[]>`
    SELECT id, text FROM pending_memories
    WHERE personality_id = ${personalityId}::uuid
      AND persona_id = ${personaId}::uuid
      AND jsonb_typeof(metadata->'messageIds') = 'array'
      AND metadata->'messageIds' ?| ${discordMessageIds}::text[]
    LIMIT ${MAX_LINKED_ROWS}
  `;

  let pendingsCut = 0;
  for (const row of pendingRows) {
    const rewritten = cutQuotedTextFromExchange(row.text, needles);
    if (rewritten === row.text) {
      continue;
    }
    // updateMany no-ops if a background retry flushed the pending row concurrently.
    const { count } = await prisma.pendingMemory.updateMany({
      where: { id: row.id },
      data: { text: rewritten },
    });
    pendingsCut += count;
  }
  return pendingsCut;
}

/** Cut deleted quote segments from unlocked, non-chunked `memories` rows for one scope. */
async function cutMemoriesForScope(
  prisma: PrismaClient,
  scope: GroupedScope,
  needles: readonly DeletedNeedle[],
  writeMemoryContent: ConversationSyncEditHooks['writeMemoryContent']
): Promise<{
  rewrittenIds: string[];
  previouslyExtractedIds: string[];
  lockedSkipped: number;
  chunkedSkipped: number;
}> {
  const { channelId, personalityId, personaId, discordMessageIds } = scope;
  const memories = await prisma.memory.findMany({
    where: {
      personalityId,
      personaId,
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
      messageIds: { hasSome: discordMessageIds },
    },
    select: {
      id: true,
      content: true,
      isLocked: true,
      chunkGroupId: true,
      factsExtractedAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: MAX_LINKED_ROWS,
  });

  const rewrittenIds: string[] = [];
  const previouslyExtractedIds: string[] = [];
  let lockedSkipped = 0;
  let chunkedSkipped = 0;

  for (const memory of memories) {
    if (memory.isLocked) {
      logger.info(
        { memoryId: memory.id, channelId, personalityId },
        'Skipping deleted-quote memory cut: memory is locked'
      );
      lockedSkipped += 1;
      continue;
    }
    if (memory.chunkGroupId !== null) {
      logger.warn(
        { memoryId: memory.id, chunkGroupId: memory.chunkGroupId, channelId, personalityId },
        'Skipping deleted-quote memory cut: memory is chunked'
      );
      chunkedSkipped += 1;
      continue;
    }
    const rewritten = cutQuotedTextFromExchange(memory.content, needles);
    if (rewritten === memory.content) {
      continue;
    }
    try {
      const didWrite = await writeMemoryContent(memory.id, rewritten);
      if (!didWrite) {
        logger.info(
          { memoryId: memory.id, channelId, personalityId },
          'Skipping deleted-quote memory cut: memory became locked or unavailable'
        );
        continue;
      }
      rewrittenIds.push(memory.id);
      if (memory.factsExtractedAt !== null) {
        previouslyExtractedIds.push(memory.id);
      }
    } catch (error) {
      logger.error(
        { err: error, memoryId: memory.id, channelId, personalityId },
        'Failed to cut deleted quote from memory'
      );
    }
  }

  return { rewrittenIds, previouslyExtractedIds, lockedSkipped, chunkedSkipped };
}

/** Retire derived facts and optionally enqueue re-extraction for quote-cut memories. */
async function cascadeFactsForScope(
  prisma: PrismaClient,
  scope: GroupedScope,
  rewrittenIds: string[],
  previouslyExtractedIds: string[],
  enqueueFactExtraction: ConversationSyncEditHooks['enqueueFactExtraction']
): Promise<void> {
  const { channelId, personalityId } = scope;
  let retiredCount = 0;
  try {
    retiredCount = await retireFactsOfMemories(prisma, rewrittenIds);
  } catch (error) {
    logger.error(
      { err: error, channelId, personalityId, memoryCount: rewrittenIds.length },
      'Failed to retire facts for quote-cut memories'
    );
  }

  const reextractIds = retiredCount > 0 ? rewrittenIds : previouslyExtractedIds;
  if (reextractIds.length > 0 && enqueueFactExtraction !== undefined) {
    try {
      await enqueueFactExtraction({
        channelId,
        personalityId,
        sourceMemoryIds: reextractIds,
      });
    } catch (error) {
      logger.warn(
        { err: error, channelId, personalityId, memoryCount: reextractIds.length },
        'Failed to enqueue fact re-extraction for quote-cut memories'
      );
    }
  }
}

/**
 * Cut deleted messages' quoted text from linked `pending_memories` and unlocked
 * non-chunked `memories`, then retire derived facts and enqueue re-extraction.
 *
 * Updates `pending_memories` before reading `memories` per scope so a row
 * flushed between the two steps is observed in `memories`. Non-fatal: catches
 * and logs top-level errors and returns counts accumulated so far.
 */
export async function cutQuotesFromMemories(
  prisma: PrismaClient,
  params: CutQuotesParams,
  hooks: ConversationSyncEditHooks
): Promise<QuoteCutResult> {
  const needles = buildDeletedNeedles(params.deletedQuotes);
  const scopes = groupQuotingRows(params.quotingRows);
  const totals = {
    memoriesCut: 0,
    pendingsCut: 0,
    lockedSkipped: 0,
    chunkedSkipped: 0,
  };
  if (needles.length === 0 || scopes.length === 0) {
    return totals;
  }

  try {
    for (const scope of scopes) {
      totals.pendingsCut += await cutPendingRowsForScope(prisma, scope, needles);
      const { rewrittenIds, previouslyExtractedIds, lockedSkipped, chunkedSkipped } =
        await cutMemoriesForScope(prisma, scope, needles, hooks.writeMemoryContent);
      totals.memoriesCut += rewrittenIds.length;
      totals.lockedSkipped += lockedSkipped;
      totals.chunkedSkipped += chunkedSkipped;

      if (rewrittenIds.length > 0) {
        await cascadeFactsForScope(
          prisma,
          scope,
          rewrittenIds,
          previouslyExtractedIds,
          hooks.enqueueFactExtraction
        );
      }
    }
  } catch (error) {
    logger.error(
      { err: error, scopeCount: scopes.length },
      'Failed to cut deleted quotes from memories (non-fatal)'
    );
  }

  return totals;
}
