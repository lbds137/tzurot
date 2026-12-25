/**
 * Memory-edit propagation for user message edits discovered during Discord sync.
 *
 * When a user edits their own message on Discord, linked `pending_memories` and
 * unlocked non-chunked `memories` rows have their user half rewritten to match
 * the edited wording. Rewriting a long-term memory goes through the injected
 * `writeMemoryContent` hook (so summary reset, embedding refresh, and clearing
 * `factsExtractedAt` stay in the single allowlisted writer), retires unlocked
 * non-corrected facts derived from the rewritten memories, and optionally
 * enqueues fact re-extraction when the memory had already been extracted or had
 * derived facts retired.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { rewriteUserInExchangeText } from '@tzurot/common-types/utils/memoryReplyRewrite';
import { type FactCascadeDb } from './memoryDeletionPropagation.js';

const logger = createLogger('memory-edit-propagation');

/** Upper bound on rows fetched per user message edit (single turn typically links 1 memory). */
const MAX_LINKED_ROWS = 100;

/**
 * Callback that writes new `memories.content` through the allowlisted writer.
 * Returns `true` if the row was updated, or `false` if skipped because the
 * memory became concurrently locked or unavailable.
 */
type MemoryContentWriter = (memoryId: string, content: string) => Promise<boolean>;

/** Callback that schedules fact re-extraction for rewritten memories. */
type FactReextractionEnqueuer = (params: {
  channelId: string;
  personalityId: string;
  sourceMemoryIds: string[];
}) => Promise<void>;

/** Hooks injected by the gateway into `ConversationSyncService` for user-edit propagation. */
export interface ConversationSyncEditHooks {
  readonly writeMemoryContent: MemoryContentWriter;
  readonly enqueueFactExtraction?: FactReextractionEnqueuer;
}

interface EditPropagationParams {
  readonly channelId: string;
  readonly personalityId: string;
  readonly personaId: string;
  readonly discordMessageIds: string[];
  readonly previousUserContent: string;
  readonly newUserContent: string;
}

/**
 * Retire unlocked, non-corrected active facts sourced from `memoryIds`.
 *
 * Uses the GIN-indexed array overlap operator (`&&`) and mirrors the curation
 * carve-outs of `retireFactsOfDeletedMemories`: locked (`is_locked = true`) and
 * hand-corrected (`tier = 'corrected'`) facts are retained, and already
 * forgotten or superseded facts keep their existing state. Multi-source facts
 * overlapping an edited memory are intentionally retired on overlap rather than
 * keeping a partially stale merged claim, matching the deletion cascade.
 */
export async function retireFactsOfMemories(
  db: FactCascadeDb,
  memoryIds: string[]
): Promise<number> {
  if (memoryIds.length === 0) {
    return 0;
  }
  const retired = await db.$executeRaw`
    UPDATE memory_facts
    SET visibility = 'deleted', updated_at = NOW()
    WHERE memory_facts.visibility = 'normal'
      AND memory_facts.forgotten = false
      AND memory_facts.superseded_at IS NULL
      AND memory_facts.is_locked = false
      AND memory_facts.tier <> 'corrected'
      AND memory_facts.source_memory_ids && ${memoryIds}::text[]
  `;
  if (retired > 0) {
    const curationRetained = await db.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS count FROM memory_facts
      WHERE visibility = 'normal'
        AND forgotten = false
        AND superseded_at IS NULL
        AND (is_locked = true OR tier = 'corrected')
        AND memory_facts.source_memory_ids && ${memoryIds}::text[]
    `;
    logger.info(
      { factsRetired: retired, curationRetained: curationRetained[0]?.count ?? 0 },
      'Retired facts derived from edited memories'
    );
  }
  return retired;
}

/** Rewrite matching `pending_memories` rows before inspecting `memories`. */
async function rewritePendingMemories(
  prisma: PrismaClient,
  params: EditPropagationParams,
  ids: string[]
): Promise<void> {
  const { channelId, personalityId, personaId, previousUserContent, newUserContent } = params;
  const pendingRows = await prisma.$queryRaw<{ id: string; text: string }[]>`
    SELECT id, text FROM pending_memories
    WHERE personality_id = ${personalityId}::uuid
      AND persona_id = ${personaId}::uuid
      AND jsonb_typeof(metadata->'messageIds') = 'array'
      AND metadata->'messageIds' ?| ${ids}::text[]
    LIMIT ${MAX_LINKED_ROWS}
  `;

  for (const row of pendingRows) {
    const rewritten = rewriteUserInExchangeText(row.text, previousUserContent, newUserContent);
    if (rewritten === null) {
      logger.warn(
        { pendingMemoryId: row.id, channelId, personalityId },
        'Skipping user-edit pending memory rewrite: text does not match exchange template or previous content'
      );
      continue;
    }
    if (rewritten === row.text) {
      continue;
    }
    // updateMany no-ops if a background retry flushed the pending row concurrently.
    await prisma.pendingMemory.updateMany({
      where: { id: row.id },
      data: { text: rewritten },
    });
  }
}

/** Rewrite unlocked, non-chunked matching `memories` rows via the injected writer. */
async function rewriteLongTermMemories(
  prisma: PrismaClient,
  params: EditPropagationParams,
  ids: string[],
  writeMemoryContent: MemoryContentWriter
): Promise<{ rewrittenIds: string[]; previouslyExtractedIds: string[] }> {
  const { channelId, personalityId, personaId, previousUserContent, newUserContent } = params;
  const memories = await prisma.memory.findMany({
    where: {
      personalityId,
      personaId,
      visibility: 'normal',
      type: 'memory',
      isSummarized: false,
      messageIds: { hasSome: ids },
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

  for (const memory of memories) {
    if (memory.isLocked) {
      logger.info(
        { memoryId: memory.id, channelId, personalityId },
        'Skipping user-edit memory rewrite: memory is locked'
      );
      continue;
    }
    if (memory.chunkGroupId !== null) {
      logger.warn(
        { memoryId: memory.id, chunkGroupId: memory.chunkGroupId, channelId, personalityId },
        'Skipping user-edit memory rewrite: memory is chunked'
      );
      continue;
    }
    const rewritten = rewriteUserInExchangeText(
      memory.content,
      previousUserContent,
      newUserContent
    );
    if (rewritten === null) {
      logger.warn(
        { memoryId: memory.id, channelId, personalityId },
        'Skipping user-edit memory rewrite: content does not match exchange template or previous content'
      );
      continue;
    }
    if (rewritten === memory.content) {
      continue;
    }
    try {
      const didWrite = await writeMemoryContent(memory.id, rewritten);
      if (!didWrite) {
        logger.info(
          { memoryId: memory.id, channelId, personalityId },
          'Skipping user-edit memory rewrite: memory became locked or unavailable'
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
        'Failed to rewrite edited memory'
      );
    }
  }

  return { rewrittenIds, previouslyExtractedIds };
}

/**
 * Propagate a non-whitespace user message edit to linked `pending_memories`,
 * unlocked non-chunked `memories`, derived `memory_facts`, and optional fact
 * re-extraction.
 *
 * Updates `pending_memories` before reading `memories` so a row flushed between
 * the two steps is observed in `memories` on the second read.
 */
export async function propagateUserEditToMemories(
  prisma: PrismaClient,
  params: EditPropagationParams,
  hooks: ConversationSyncEditHooks
): Promise<void> {
  const ids = params.discordMessageIds.filter(id => id.length > 0);
  if (ids.length === 0) {
    return;
  }

  await rewritePendingMemories(prisma, params, ids);

  const { rewrittenIds, previouslyExtractedIds } = await rewriteLongTermMemories(
    prisma,
    params,
    ids,
    hooks.writeMemoryContent
  );

  if (rewrittenIds.length === 0) {
    return;
  }

  const { channelId, personalityId } = params;
  let retiredCount = 0;
  try {
    retiredCount = await retireFactsOfMemories(prisma, rewrittenIds);
  } catch (error) {
    logger.error(
      { err: error, channelId, personalityId, memoryCount: rewrittenIds.length },
      'Failed to retire facts for edited memories'
    );
  }

  // When any derived facts were retired, re-extract every rewritten memory so
  // unstamped legacy memories whose facts were retired are included alongside
  // stamped ones. An edit racing an in-flight first extraction (factsExtractedAt
  // still null and 0 retired facts) is an accepted race window.
  const reextractIds = retiredCount > 0 ? rewrittenIds : previouslyExtractedIds;

  if (reextractIds.length > 0 && hooks.enqueueFactExtraction !== undefined) {
    try {
      await hooks.enqueueFactExtraction({
        channelId,
        personalityId,
        sourceMemoryIds: reextractIds,
      });
    } catch (error) {
      logger.warn(
        { err: error, channelId, personalityId, memoryCount: reextractIds.length },
        'Failed to enqueue fact re-extraction for edited memories'
      );
    }
  }
}
