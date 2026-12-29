/**
 * Shared single-row edit application used by both opportunistic channel sync
 * (`ConversationSyncService.applyEdits`) and live Discord `MESSAGE_UPDATE`
 * handling (`applyLiveEdits`).
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import {
  collateChunksForSync,
  contentsDiffer,
  type ObservedSyncMessage,
} from '@tzurot/common-types/services/conversationSyncDiff';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  propagateUserEditToMemories,
  type ConversationSyncEditHooks,
} from './memoryEditPropagation.js';
import { isMovedUserRow } from './movedUserRow.js';
import { stripWhitespace } from './replyMemoryMatch.js';
import { type SyncDbMessage } from './syncGroupObserved.js';

const logger = createLogger('apply-row-edit');

export interface ApplyRowEditDeps {
  prisma: PrismaClient;
  editHooks?: ConversationSyncEditHooks;
  updateMessageContent: (messageId: string, newContent: string) => Promise<boolean>;
}

export interface ApplyRowEditInput {
  channelId: string;
  personalityId: string;
  dbMsg: SyncDbMessage;
  chunks: ObservedSyncMessage[];
}

export interface ApplyRowEditOutcome {
  /** True when the history row content was updated in the database. */
  updated: boolean;
  /** True when non-whitespace wording changed (triggers recap clear and user-edit propagation). */
  reworded: boolean;
}

/**
 * Log a content-free warning when a live delete/edit Discord-id lookup fills
 * `SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP`, deferring remaining rows to sync.
 */
export function warnIfDiscordIdLookupCapped(
  targetLogger: { warn(obj: unknown, msg: string): void },
  channelId: string,
  rowCount: number,
  requestedCount: number,
  message: string
): void {
  if (rowCount === SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP) {
    targetLogger.warn(
      {
        channelId,
        requestedCount,
        cap: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
      },
      message
    );
  }
}

/**
 * Apply observed Discord chunk(s) to a single live DB history row.
 *
 * Skips user rows moved to a PluralKit copy (their two ids are one message,
 * not two chunks), incomplete multi-chunk sets, unchanged content, and empty
 * Discord content over non-empty stored text. Propagates non-whitespace user
 * edits to linked memories non-fatally when `editHooks` are supplied.
 */
export async function applyObservedEditToRow(
  deps: ApplyRowEditDeps,
  input: ApplyRowEditInput
): Promise<ApplyRowEditOutcome> {
  const { channelId, personalityId, dbMsg, chunks } = input;
  if (isMovedUserRow(dbMsg)) {
    return { updated: false, reworded: false };
  }
  const collatedContent = collateChunksForSync(dbMsg.id, dbMsg, chunks);
  if (collatedContent === null || !contentsDiffer(collatedContent, dbMsg.content)) {
    return { updated: false, reworded: false };
  }
  if (!(await deps.updateMessageContent(dbMsg.id, collatedContent))) {
    return { updated: false, reworded: false };
  }

  const reworded = stripWhitespace(collatedContent) !== stripWhitespace(dbMsg.content);
  if (reworded && dbMsg.role === (MessageRole.User as string) && deps.editHooks !== undefined) {
    try {
      await propagateUserEditToMemories(
        deps.prisma,
        {
          channelId,
          personalityId,
          personaId: dbMsg.personaId,
          discordMessageIds: dbMsg.discordMessageId,
          previousUserContent: dbMsg.content,
          newUserContent: collatedContent,
        },
        deps.editHooks
      );
    } catch (error) {
      logger.error(
        { err: error, messageId: dbMsg.id, channelId, personalityId },
        'Failed to propagate user edit to memories'
      );
    }
  }

  logger.debug({ messageId: dbMsg.id, chunkCount: chunks.length }, 'Synced edited message');
  return { updated: true, reworded };
}
