/**
 * Clear stored quotes of deleted Discord messages that have no live history row
 * of their own, across history metadata, memories, and pending memories.
 *
 * Also exports `loadQuotingRows`, shared with `forgetDeletedMessages` so both
 * deletion paths capture quote snapshots before `removeStoredQuotes` strips
 * `message_metadata.referencedMessages`.
 *
 * Pinned in `clearUnstoredQuotes.test.ts` and `applyLiveDeletes.component.test.ts`.
 */

import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { snowflakeToMs } from '@tzurot/common-types/utils/snowflakeTime';
import {
  cutQuotesFromMemories,
  type QuoteCutResult,
  type QuotingRowScope,
} from './cutQuotedTextFromMemories.js';
import { lockHistoryRows } from './lockHistoryRows.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import { findRowsQuoting, removeStoredQuotes } from './messageMetadataMerge.js';
import { extractQuotedReferences } from './quoteTextMatch.js';

const logger = createLogger('clear-unstored-quotes');

/** Timestamp (ms) carried by the oldest Discord snowflake in non-empty `discordIds`. */
function oldestSnowflakeMs(discordIds: readonly string[]): number {
  let oldest = BigInt(discordIds[0]);
  for (let i = 1; i < discordIds.length; i++) {
    const current = BigInt(discordIds[i]);
    if (current < oldest) {
      oldest = current;
    }
  }
  return snowflakeToMs(oldest);
}

/**
 * Load quoting history rows and extract their stored quote snapshots matching
 * `deletedIds`. Must run before `removeStoredQuotes` strips `referencedMessages`.
 * Returns `[]` with no query when `rowIds` is empty.
 */
export async function loadQuotingRows(
  tx: Prisma.TransactionClient,
  rowIds: readonly string[],
  deletedIds: ReadonlySet<string>
): Promise<QuotingRowScope[]> {
  if (rowIds.length === 0) {
    return [];
  }
  const ids = [...rowIds];
  const fetched = await tx.conversationHistory.findMany({
    where: { id: { in: ids } },
    select: {
      channelId: true,
      personalityId: true,
      personaId: true,
      discordMessageId: true,
      messageMetadata: true,
    },
    take: ids.length,
  });
  return fetched.map(row => ({
    channelId: row.channelId,
    personalityId: row.personalityId,
    personaId: row.personaId,
    discordMessageIds: row.discordMessageId,
    quotedReferences: extractQuotedReferences(row.messageMetadata, deletedIds),
  }));
}

/**
 * Remove stored quotes of deleted Discord messages that had no live history
 * row: finds quoting rows since the oldest snowflake minus the lead budget,
 * locks them, snapshots their references when `hooks` is provided, strips the
 * metadata entries in one transaction, and then cuts matching text out of
 * memories and pending memories. Returns the count of history rows changed.
 *
 * Pre-commit errors propagate; post-commit memory cutting catches its own
 * errors inside `cutQuotesFromMemories`.
 */
export async function clearUnstoredQuotes(
  prisma: PrismaClient,
  discordIds: readonly string[],
  hooks?: ConversationSyncEditHooks
): Promise<number> {
  if (discordIds.length === 0) {
    return 0;
  }

  const ids = [...discordIds];
  const createdSince = new Date(
    oldestSnowflakeMs(ids) - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS
  );

  const { hasHits, quotesRemoved, quotingRows } = await prisma.$transaction(async tx => {
    const quotingIds = await findRowsQuoting(tx, ids, createdSince);
    if (quotingIds.length === 0) {
      return { hasHits: false, quotesRemoved: 0, quotingRows: [] as QuotingRowScope[] };
    }
    await lockHistoryRows(tx, quotingIds);
    const loadedRows =
      hooks !== undefined ? await loadQuotingRows(tx, quotingIds, new Set(ids)) : [];
    const removed = await removeStoredQuotes(tx, quotingIds, ids);
    return { hasHits: true, quotesRemoved: removed, quotingRows: loadedRows };
  }, mainPoolTransactionOptions());

  let quoteCut: QuoteCutResult | null = null;
  if (hooks !== undefined && hasHits) {
    quoteCut = await cutQuotesFromMemories(prisma, { quotingRows, deletedQuotes: [] }, hooks);
  }

  if (quotesRemoved > 0) {
    logger.info(
      {
        requestedCount: ids.length,
        quotesRemoved,
        ...(quoteCut !== null && {
          quoteMemoriesCut: quoteCut.memoriesCut,
          quotePendingsCut: quoteCut.pendingsCut,
          quoteLockedSkipped: quoteCut.lockedSkipped,
          quoteChunkedSkipped: quoteCut.chunkedSkipped,
        }),
      },
      'Cleared stored quotes of unstored deleted messages'
    );
  }

  return quotesRemoved;
}
