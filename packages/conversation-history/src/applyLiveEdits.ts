/**
 * Apply live Discord `MESSAGE_UPDATE` user-message edits across all
 * personalities that stored the message in the channel.
 *
 * Unlike `runSync`, this path never runs `applyDeletes` (a single edited
 * message is not a channel snapshot) and only touches live user rows
 * (`role = 'user'`, `deletedAt = null`). Our own webhook edits (assistant
 * rows) remain with opportunistic sync.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ObservedSyncMessage } from '@tzurot/common-types/services/conversationSyncDiff';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { applyObservedEditToRow, warnIfDiscordIdLookupCapped } from './applyRowEdit.js';
import { clearDigestsUsingRows } from './digestPending.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import { type SyncDbMessage } from './syncGroupObserved.js';

const logger = createLogger('apply-live-edits');

export interface LiveEditItem {
  discordMessageId: string;
  content: string;
}

export interface ApplyLiveEditsInput {
  channelId: string;
  edits: readonly LiveEditItem[];
}

export interface ApplyLiveEditsDeps {
  prisma: PrismaClient;
  editHooks?: ConversationSyncEditHooks;
  updateMessageContent: (messageId: string, newContent: string) => Promise<boolean>;
}

export interface ApplyLiveEditsResult {
  updated: number;
  unmatched: string[];
}

interface MatchedEditRow extends SyncDbMessage {
  personalityId: string;
}

function collectChunksForRow(
  row: MatchedEditRow,
  editById: ReadonlyMap<string, string>
): ObservedSyncMessage[] {
  const chunks: ObservedSyncMessage[] = [];
  for (const id of row.discordMessageId) {
    const content = editById.get(id);
    if (content !== undefined) {
      chunks.push({ id, content, createdAt: row.createdAt });
    }
  }
  return chunks;
}

function groupMatchedRows(rows: readonly MatchedEditRow[]): {
  matchedIds: Set<string>;
  rowsByPersonality: Map<string, MatchedEditRow[]>;
} {
  const matchedIds = new Set<string>();
  const rowsByPersonality = new Map<string, MatchedEditRow[]>();
  for (const row of rows) {
    for (const id of row.discordMessageId) {
      matchedIds.add(id);
    }
    const group = rowsByPersonality.get(row.personalityId);
    if (group !== undefined) {
      group.push(row);
    } else {
      rowsByPersonality.set(row.personalityId, [row]);
    }
  }
  return { matchedIds, rowsByPersonality };
}

async function applyPersonalityEdits(
  deps: ApplyLiveEditsDeps,
  channelId: string,
  personalityId: string,
  personalityRows: readonly MatchedEditRow[],
  editById: ReadonlyMap<string, string>
): Promise<number> {
  let updated = 0;
  const rewordedIds: string[] = [];
  for (const row of personalityRows) {
    const outcome = await applyObservedEditToRow(deps, {
      channelId,
      personalityId,
      dbMsg: row,
      chunks: collectChunksForRow(row, editById),
    });
    if (outcome.updated) {
      updated++;
    }
    if (outcome.reworded) {
      rewordedIds.push(row.id);
    }
  }
  if (rewordedIds.length > 0) {
    await clearDigestsUsingRows(deps.prisma, { personalityId, rowIds: rewordedIds });
  }
  return updated;
}

/**
 * Apply a batch of live Discord user-message edits in one channel across all
 * characters/personalities that stored each message. Duplicate ids within the
 * batch collapse last-write-wins.
 *
 * Pre-commit lookup errors propagate so the gateway returns 500 and
 * bot-client retries via `withGatewayRetry`.
 */
export async function applyLiveEdits(
  deps: ApplyLiveEditsDeps,
  input: ApplyLiveEditsInput
): Promise<ApplyLiveEditsResult> {
  const editById = new Map<string, string>();
  for (const edit of input.edits) {
    editById.set(edit.discordMessageId, edit.content);
  }
  if (editById.size === 0) {
    return { updated: 0, unmatched: [] };
  }

  const ids = [...editById.keys()];
  const rows = await deps.prisma.conversationHistory.findMany({
    where: {
      channelId: input.channelId,
      role: MessageRole.User,
      deletedAt: null,
      discordMessageId: { hasSome: ids },
    },
    select: {
      id: true,
      personalityId: true,
      role: true,
      personaId: true,
      content: true,
      discordMessageId: true,
      deletedAt: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
  });

  const hitCap = rows.length === SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP;
  warnIfDiscordIdLookupCapped(
    logger,
    input.channelId,
    rows.length,
    ids.length,
    'Live edit lookup hit row cap; remaining rows deferred to sync'
  );

  const { matchedIds, rowsByPersonality } = groupMatchedRows(rows);
  // Capped-out ids may exist past `take`; omit them from `unmatched` so bot-client defers them to sync instead of retrying.
  const unmatched = hitCap ? [] : ids.filter(id => !matchedIds.has(id));

  let updated = 0;
  for (const [personalityId, personalityRows] of rowsByPersonality) {
    updated += await applyPersonalityEdits(
      deps,
      input.channelId,
      personalityId,
      personalityRows,
      editById
    );
  }

  if (updated > 0) {
    logger.info(
      {
        channelId: input.channelId,
        requestedCount: ids.length,
        updated,
        unmatchedCount: unmatched.length,
      },
      'Applied live Discord edits'
    );
  }

  return { updated, unmatched };
}
