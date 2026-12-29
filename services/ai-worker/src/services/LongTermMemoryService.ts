/**
 * Long-Term Memory Service
 *
 * Handles storage of interactions to pgvector (long-term memory).
 * Extracted from ConversationalRAGService for better modularity and testability.
 *
 * Note: conversation_history records are created by bot-client after Discord send succeeds.
 * This service only handles LTM (pgvector) storage.
 */

import { type PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { type ExtractionTrigger } from './extraction/ExtractionTrigger.js';
import type { MemoryMetadata } from './PgvectorTypes.js';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { generatePendingMemoryUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { deletePendings, isTurnDeleted } from '@tzurot/conversation-history';
import type { ConversationContext } from './ConversationalRAGTypes.js';
import { plannedMemoryIds } from './memoryRowIds.js';

const logger = createLogger('LongTermMemoryService');

export interface StoreLongTermInteractionOptions {
  personality: LoadedPersonality;
  userMessage: string;
  aiResponse: string;
  context: ConversationContext;
  personaId: string;
  /** The model's reasoning trace for the turn; absent when the model produced none */
  thinkingContent?: string;
}

/**
 * What a store wrote: the memory row id(s) (one, or every chunk of an oversized
 * memory) and the pending_memory id when that safety-net row was NOT deleted
 * (a failed store leaves it for retry). Beside a pending id, a memory id may
 * name a row not (yet) inserted: the one a retry of the pending row would write.
 */
export interface StoredInteractionIds {
  memoryIds: string[];
  pendingIds: string[];
}

export class LongTermMemoryService {
  private memoryManager?: PgvectorMemoryAdapter;

  constructor(
    private readonly prisma: PrismaClient,
    memoryManager?: PgvectorMemoryAdapter,
    /** Optional fact-extraction batching tail (memory Phase 2; absent = disabled). */
    private readonly extractionTrigger?: ExtractionTrigger
  ) {
    this.memoryManager = memoryManager;
  }

  /**
   * Store an interaction to long-term memory (pgvector) only
   *
   * @param options Interaction content, conversation context, resolved persona ID, and optional reasoning trace
   * @returns the ids written, or null when nothing was stored or tracked
   *   (storage disabled, the persona no longer exists, the pending row itself
   *   could not be created, or the trigger message was deleted meanwhile: no
   *   memory, no episode; pinned by `LongTermMemoryService.test.ts` and
   *   `LongTermMemoryService.component.test.ts`)
   */
  async storeInteraction(
    options: StoreLongTermInteractionOptions
  ): Promise<StoredInteractionIds | null> {
    const { personality, userMessage, aiResponse, context, personaId, thinkingContent } = options;
    const { prisma } = this;
    let pendingMemoryId: string | null = null;
    let memoryIds: string[] = [];
    // Use {user} and {assistant} tokens - actual names injected at retrieval time
    const interactionText = `{user}: ${userMessage}\n{assistant}: ${aiResponse}`;

    try {
      if (this.memoryManager === undefined) {
        logger.debug('Memory storage disabled - interaction not stored in vector database');
        return null;
      }

      if (!(await personaExists(prisma, personaId))) {
        logger.info(
          { personaId, personalityId: personality.id },
          'Skipped memory for a deleted persona'
        );
        return null;
      }

      const memoryMetadata = buildMemoryMetadata(personality, context, personaId, thinkingContent);

      // Create pending_memory record (safety net for vector storage)
      // Note: conversationHistoryId is optional (bot-client can backfill if needed)
      const pendingMemory = await prisma.pendingMemory.create({
        data: {
          id: generatePendingMemoryUuid(personaId, personality.id, interactionText),
          personaId,
          personalityId: personality.id,
          text: interactionText,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment -- Prisma Json field requires any cast
          metadata: memoryMetadata as any,
          attempts: 0,
        },
      });
      pendingMemoryId = pendingMemory.id;
      logger.debug({ pendingMemoryId }, 'Created pending_memory');

      // The check is its own statement after the pending row exists, so a delete
      // that commits later finds the row. Folding it into the create would take
      // the two locks in the opposite order from that delete and can deadlock.
      // A throw here reaches the catch below: the pending row stays for retry.
      if (await dropDeletedTurn(prisma, pendingMemoryId, memoryMetadata)) {
        return null;
      }

      // Try to store to vector database
      memoryIds = await this.memoryManager.addMemory(
        { text: interactionText, metadata: memoryMetadata },
        { pendingMemoryId }
      );

      // Success! Delete the pending_memory
      // eslint-disable-next-line @tzurot/no-direct-memory-retire -- the memory was stored under this row just before; the row is removed after the successful store
      const removed = await prisma.pendingMemory.deleteMany({
        where: { id: pendingMemoryId },
      });
      if (removed.count === 0) {
        logger.info(
          { pendingMemoryId, personaId, personalityId: personality.id },
          'Pending memory removed concurrently; skipping episode tail'
        );
        return { memoryIds, pendingIds: [] };
      }
      logger.info(
        { canonScope: memoryMetadata.canonScope, personalityName: personality.name, personaId },
        'Stored interaction to LTM'
      );

      // Fire-and-forget extraction batching tail (post-commit; never blocks or
      // fails the reply pipeline — the trigger itself is throw-proof, this
      // catch is belt-and-braces for the promise chain). Known edge: chunked
      // (oversized) episodes hash with a chunk suffix, so this derived id
      // won't match their rows and they silently skip extraction — rare and
      // acceptable; the worker tolerates missing ids by design.
      recordEpisodeTail(
        this.extractionTrigger,
        context,
        personaId,
        personality.id,
        interactionText
      );
      return { memoryIds, pendingIds: [] };
    } catch (error) {
      return handleStoreFailure({
        prisma,
        pendingMemoryId,
        memoryIds,
        personaId,
        personalityId: personality.id,
        interactionText,
        error,
      });
    }
  }
}

interface StoreFailureContext {
  prisma: PrismaClient;
  pendingMemoryId: string | null;
  memoryIds: string[];
  personaId: string;
  personalityId: string;
  interactionText: string;
  error: unknown;
}

/**
 * Handle a failed vector store: drop the pending row when the persona was
 * deleted mid-flight, otherwise record the error for retry and report the
 * surviving ids for callers that may undo the store.
 */
async function handleStoreFailure(ctx: StoreFailureContext): Promise<StoredInteractionIds | null> {
  const { prisma, pendingMemoryId, memoryIds, personaId, personalityId, interactionText, error } =
    ctx;
  logger.error({ err: error }, 'Failed to store interaction to vector database');

  if (pendingMemoryId !== null && pendingMemoryId.length > 0) {
    if (await dropIfPersonaDeleted(prisma, pendingMemoryId, personaId, personalityId)) {
      return null;
    }
    await recordPendingFailure(prisma, pendingMemoryId, error);
    return {
      memoryIds:
        memoryIds.length > 0
          ? memoryIds
          : retryMemoryIds({ personaId, personalityId, text: interactionText }, pendingMemoryId),
      pendingIds: [pendingMemoryId],
    };
  }
  return memoryIds.length > 0 ? { memoryIds, pendingIds: [] } : null;
}

/** Check whether the persona row still exists (false after account deletion). */
export async function personaExists(prisma: PrismaClient, personaId: string): Promise<boolean> {
  const persona = await prisma.persona.findUnique({
    where: { id: personaId },
    select: { id: true },
  });
  return persona !== null;
}

/**
 * Drop a pending row when its persona has been deleted; fail-safe on transient
 * DB errors (returns false so the caller keeps the pending row for retry).
 */
export async function dropIfPersonaDeleted(
  prisma: PrismaClient,
  pendingMemoryId: string,
  personaId: string,
  personalityId: string,
  log: Pick<typeof logger, 'info' | 'debug'> = logger
): Promise<boolean> {
  try {
    if (await personaExists(prisma, personaId)) {
      return false;
    }
    await deletePendings(prisma, { id: pendingMemoryId });
    log.info(
      { pendingMemoryId, personaId, personalityId },
      'Dropped pending memory for a deleted persona'
    );
    return true;
  } catch (checkError) {
    log.debug(
      { err: checkError, pendingMemoryId, personaId, personalityId },
      'Persona check failed during error cleanup; keeping pending memory for retry'
    );
    return false;
  }
}

/** Hand a stored turn to the extraction batching tail; see the call site in storeInteraction. */
function recordEpisodeTail(
  trigger: ExtractionTrigger | undefined,
  context: ConversationContext,
  personaId: string,
  personalityId: string,
  interactionText: string
): void {
  if (trigger === undefined || context.channelId === undefined) {
    return;
  }
  const episodeId = deterministicMemoryUuid(personaId, personalityId, interactionText);
  void trigger
    .recordEpisode(context.channelId, personalityId, episodeId)
    .catch((err: unknown) => logger.debug({ err }, 'Extraction tail rejected'));
}

/**
 * Drop a turn whose trigger message was deleted: its pending row goes and nothing
 * is stored. Returns true when the turn was dropped. Pinned by the deleted-turn
 * tests in `LongTermMemoryService.test.ts` and `LongTermMemoryService.component.test.ts`.
 */
async function dropDeletedTurn(
  prisma: PrismaClient,
  pendingMemoryId: string,
  memory: MemoryMetadata
): Promise<boolean> {
  const deleted = await isTurnDeleted(prisma, {
    personaId: memory.personaId,
    personalityId: memory.personalityId,
    messageIds: memory.messageIds ?? [],
  });
  if (!deleted) {
    return false;
  }
  await deletePendings(prisma, { id: pendingMemoryId });
  logger.info(
    { pendingMemoryId, personaId: memory.personaId, personalityId: memory.personalityId },
    'Skipped memory for a deleted turn'
  );
  return true;
}

/** The planned ids, or none when they cannot be derived: the caller's pending id must survive. */
function retryMemoryIds(
  memory: Parameters<typeof plannedMemoryIds>[0],
  pendingMemoryId: string
): string[] {
  try {
    return plannedMemoryIds(memory);
  } catch (error) {
    logger.error({ err: error, pendingMemoryId }, 'Failed to derive the ids a retry would write');
    return [];
  }
}

/** Record a failed vector store on its pending row so the retry sweep picks it up. */
async function recordPendingFailure(
  prisma: PrismaClient,
  pendingMemoryId: string,
  error: unknown
): Promise<void> {
  try {
    await prisma.pendingMemory.updateMany({
      where: { id: pendingMemoryId },
      data: {
        attempts: { increment: 1 },
        lastAttemptAt: new Date(),
        error: error instanceof Error ? error.message : String(error),
      },
    });
    logger.info({ pendingMemoryId }, 'Updated pending_memory with error - will retry later');
  } catch (updateError) {
    logger.error({ err: updateError }, 'Failed to update pending_memory');
  }
}

/**
 * Assemble the metadata for a captured interaction memory. Extracted so the
 * store path stays within complexity limits.
 */
function buildMemoryMetadata(
  personality: LoadedPersonality,
  context: ConversationContext,
  personaId: string,
  thinkingContent?: string
): MemoryMetadata {
  const canonScope: 'global' | 'personal' | 'session' =
    context.sessionId !== undefined && context.sessionId.length > 0 ? 'session' : 'personal';
  const hasThinking = thinkingContent !== undefined && thinkingContent.trim().length > 0;
  return {
    personaId,
    // Source-turn linkage (memory-architecture Phase 0, R8): the triggering
    // message id — deletion of the source turn propagates to this memory.
    messageIds:
      context.triggerMessageId !== undefined && context.triggerMessageId.length > 0
        ? [context.triggerMessageId]
        : [],
    personalityId: personality.id,
    sessionId: context.sessionId,
    canonScope,
    createdAt: Date.now(), // Current timestamp in milliseconds for LTM
    summaryType: 'conversation',
    contextType: context.channelId !== undefined && context.channelId.length > 0 ? 'channel' : 'dm',
    channelId: context.channelId,
    guildId: context.serverId,
    serverId: context.serverId,
    ...(hasThinking ? { thinkingContent } : {}),
  };
}
