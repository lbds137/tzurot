/**
 * Cut deleted messages' quoted text out of the memories and pending rows of
 * other exchanges that quoted them.
 *
 * When a stored Discord message is deleted, exchanges that replied to or
 * referenced it carry its text inside a trailing `[Referenced content: ...]`
 * block in the user half of `memories.content` and `pending_memories.text`.
 * Matching needles combine the deleted history row's content with the quoting
 * row's stored `referencedMessages` snapshot (including stored attachment
 * enrichment descriptions) captured before `removeStoredQuotes` strips them,
 * scoped per quoting row so an unquoted deleted message cannot cut a surviving
 * sibling quote. This pass removes only the deleted quote's segment (keeping
 * surviving quotes and the rest of each exchange intact), writes long-term
 * memories through the injected allowlisted writer, retires unlocked
 * non-corrected facts derived from rewritten memories, and optionally enqueues
 * fact re-extraction. Pinned by `cutQuotedTextFromMemories.test.ts`.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { retireFactsOfMemories, type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import {
  buildNeedles,
  cutQuotedTextFromExchange,
  type DeletedNeedle,
  type StoredQuotedReference,
} from './quoteTextMatch.js';

const logger = createLogger('cut-quoted-text-from-memories');

/** Upper bound on rows fetched per quoting scope (matches memoryEditPropagation). */
const MAX_LINKED_ROWS = 100;

/** Scope, Discord ids, and matched deleted-quote snapshots of a quoting history row. */
export interface QuotingRowScope {
  readonly channelId: string;
  readonly personalityId: string;
  readonly personaId: string;
  readonly discordMessageIds: readonly string[];
  readonly quotedReferences: readonly StoredQuotedReference[];
}

/** Discord id and history text of a deleted message whose quote must be cut. */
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

interface ScopedQuotingRow {
  readonly discordMessageIds: ReadonlySet<string>;
  readonly needles: readonly DeletedNeedle[];
}

interface GroupedScope {
  readonly channelId: string;
  readonly personalityId: string;
  readonly personaId: string;
  readonly discordMessageIds: string[];
  readonly rows: ScopedQuotingRow[];
  readonly scopeNeedles: DeletedNeedle[];
}

function buildHistoryByDiscordId(deletedQuotes: readonly DeletedQuote[]): Map<string, string[]> {
  const byId = new Map<string, string[]>();
  for (const quote of deletedQuotes) {
    const list = byId.get(quote.discordMessageId);
    if (list === undefined) {
      byId.set(quote.discordMessageId, [quote.content]);
    } else {
      list.push(quote.content);
    }
  }
  return byId;
}

function collectRowTexts(
  quotedReferences: readonly StoredQuotedReference[],
  historyByDiscordId: ReadonlyMap<string, readonly string[]>
): string[] {
  const texts: string[] = [];
  for (const ref of quotedReferences) {
    texts.push(...ref.storedTexts);
    const historyContents = historyByDiscordId.get(ref.discordMessageId);
    if (historyContents !== undefined) {
      texts.push(...historyContents);
    }
  }
  return texts;
}

/**
 * Group quoting rows by channel, personality, and persona with unique non-empty
 * Discord ids, per-row needles (for memories), and flat scope needles (for pending rows).
 */
function groupQuotingRows(
  rows: readonly QuotingRowScope[],
  historyByDiscordId: ReadonlyMap<string, readonly string[]>
): GroupedScope[] {
  const byKey = new Map<
    string,
    {
      channelId: string;
      personalityId: string;
      personaId: string;
      ids: Set<string>;
      rows: ScopedQuotingRow[];
    }
  >();
  for (const row of rows) {
    const validIds = row.discordMessageIds.filter(id => id.length > 0);
    if (validIds.length === 0) {
      continue;
    }
    const needles = buildNeedles(collectRowTexts(row.quotedReferences, historyByDiscordId));
    if (needles.length === 0) {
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
        rows: [],
      };
      byKey.set(key, entry);
    }
    for (const id of validIds) {
      entry.ids.add(id);
    }
    entry.rows.push({ discordMessageIds: new Set(validIds), needles });
  }
  return [...byKey.values()].map(
    ({ channelId, personalityId, personaId, ids, rows: scopedRows }) => ({
      channelId,
      personalityId,
      personaId,
      discordMessageIds: [...ids],
      rows: scopedRows,
      scopeNeedles: scopedRows.flatMap(scopedRow => scopedRow.needles),
    })
  );
}

function needlesForMemory(
  rows: readonly ScopedQuotingRow[],
  memoryMessageIds: readonly string[]
): DeletedNeedle[] {
  const needles: DeletedNeedle[] = [];
  for (const row of rows) {
    if (memoryMessageIds.some(id => row.discordMessageIds.has(id))) {
      needles.push(...row.needles);
    }
  }
  return needles;
}

/** Cut deleted quote segments from waiting `pending_memories` rows for one scope. */
async function cutPendingRowsForScope(prisma: PrismaClient, scope: GroupedScope): Promise<number> {
  const { personalityId, personaId, discordMessageIds, scopeNeedles } = scope;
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
    const rewritten = cutQuotedTextFromExchange(row.text, scopeNeedles);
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
      messageIds: true,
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
    const rewritten = cutQuotedTextFromExchange(
      memory.content,
      needlesForMemory(scope.rows, memory.messageIds)
    );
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
  const scopes = groupQuotingRows(
    params.quotingRows,
    buildHistoryByDiscordId(params.deletedQuotes)
  );
  const totals = {
    memoriesCut: 0,
    pendingsCut: 0,
    lockedSkipped: 0,
    chunkedSkipped: 0,
  };
  if (scopes.length === 0) {
    return totals;
  }

  try {
    for (const scope of scopes) {
      totals.pendingsCut += await cutPendingRowsForScope(prisma, scope);
      const { rewrittenIds, previouslyExtractedIds, lockedSkipped, chunkedSkipped } =
        await cutMemoriesForScope(prisma, scope, hooks.writeMemoryContent);
      totals.memoriesCut += rewrittenIds.length;
      totals.lockedSkipped += lockedSkipped;
      totals.chunkedSkipped += chunkedSkipped;

      await cascadeFactsForScope(
        prisma,
        scope,
        rewrittenIds,
        previouslyExtractedIds,
        hooks.enqueueFactExtraction
      );
    }
  } catch (error) {
    logger.error(
      { err: error, scopeCount: scopes.length },
      'Failed to cut deleted quotes from memories (non-fatal)'
    );
  }

  return totals;
}
