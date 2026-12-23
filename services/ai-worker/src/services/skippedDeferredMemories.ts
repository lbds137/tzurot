/**
 * Deferred-memory assembly for skipped activation triggers.
 *
 * Extracted from ConversationalRAGService to keep that file within the
 * 400-line cap.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import { mayLeaveTrace } from '@tzurot/common-types/utils/storedTurnMode';
import { buildHistoryEntryIndex } from '../jobs/utils/conversationUtils.js';
import { redisService } from '../redis.js';
import type { MemoryRetriever } from './MemoryRetriever.js';
import type { MemoryPersistenceService } from './MemoryPersistenceService.js';
import type { ConversationContext, SkippedDeferredMemoryData } from './ConversationalRAGTypes.js';

const logger = createLogger('skippedDeferredMemories');

export interface SkippedDeferredMemoryDeps {
  memoryRetriever: Pick<MemoryRetriever, 'resolvePersonaForMemory'>;
  memoryPersistence: Pick<MemoryPersistenceService, 'buildDeferredMemoryData'>;
}

/** The entry's own turn mode decides; the store is read only without one. */
async function isSkippedIncognito(
  skipped: NonNullable<ConversationContext['skippedMessages']>[number],
  personalityId: string
): Promise<boolean> {
  return skipped.turnMode !== undefined
    ? !mayLeaveTrace(skipped.turnMode)
    : redisService.isIncognitoActive(skipped.authorId, personalityId);
}

/**
 * Build deferred memory data for each skipped activation trigger coalesced into
 * this follow-up turn. Resolves each skipped trigger's text from
 * `context.rawConversationHistory` via `buildHistoryEntryIndex`. The caller
 * builds none of these when the primary turn is incognito (`incognito.active`);
 * otherwise each skipped author is checked on their own: the entry's own turn
 * mode decides, and the store is read only when the entry carries none.
 */
export async function buildSkippedDeferredMemories(
  deps: SkippedDeferredMemoryDeps,
  personalityId: string,
  context: ConversationContext,
  responseContent: string,
  thinkingContent: string | undefined
): Promise<SkippedDeferredMemoryData[] | undefined> {
  if (context.skippedMessages === undefined || context.skippedMessages.length === 0) {
    return undefined;
  }

  // No local cap here: both wire schemas (generate request + job envelope)
  // already bound skippedMessages at COALESCING.MAX_SKIPPED_MESSAGES.

  const historyIndex = buildHistoryEntryIndex(context.rawConversationHistory ?? []);
  const result: SkippedDeferredMemoryData[] = [];
  let droppedCount = 0;

  for (const skipped of context.skippedMessages) {
    const historyEntry = historyIndex.get(skipped.messageId);
    const skippedContent = historyEntry?.content.trim() ?? '';
    if (skippedContent.length === 0 || historyEntry === undefined) {
      droppedCount++;
      continue;
    }

    try {
      // Ownership guard: the history row keyed by this messageId must be the
      // skipped author's own user turn — same persona that resolves for that
      // author. A collided id or an assistant row must never be attributed to
      // this author's memory.
      const persona = await deps.memoryRetriever.resolvePersonaForMemory(
        skipped.authorId,
        personalityId
      );
      if (
        historyEntry.role !== 'user' ||
        persona === null ||
        historyEntry.personaId !== persona.personaId
      ) {
        droppedCount++;
        continue;
      }

      if (await isSkippedIncognito(skipped, personalityId)) {
        logger.info(
          { userId: skipped.authorId, personalityId, messageId: skipped.messageId },
          'Incognito mode active for skipped author - skipping LTM storage'
        );
        continue;
      }

      const skippedContext: ConversationContext = {
        ...context,
        userId: skipped.authorId,
        triggerMessageId: skipped.messageId,
        turnMode: skipped.turnMode,
      };
      const deferredData = await deps.memoryPersistence.buildDeferredMemoryData({
        context: skippedContext,
        personalityId,
        contentForStorage: historyEntry.content,
        responseContent,
        referencedMessagesTextForSearch: undefined,
        thinkingContent,
      });
      if (deferredData !== null) {
        result.push({
          messageId: skipped.messageId,
          authorId: skipped.authorId,
          deferredData,
        });
      }
    } catch (error) {
      droppedCount++;
      logger.error(
        {
          err: error,
          personalityId,
          channelId: context.channelId,
          skippedMessageId: skipped.messageId,
          skippedAuthorId: skipped.authorId,
        },
        'Failed to build skipped-author deferred memory - continuing with remaining interactions'
      );
    }
  }

  if (droppedCount > 0) {
    logger.warn(
      {
        personalityId,
        channelId: context.channelId,
        droppedCount,
        totalSkipped: context.skippedMessages.length,
      },
      'Dropped skipped activation messages missing from or mismatched in conversation history window'
    );
  }

  return result.length > 0 ? result : undefined;
}
