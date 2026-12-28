/**
 * Clear stored quotes of deleted Discord messages that the live-row lookup did
 * not return — which includes ids whose row fell past the row cap — across
 * history metadata, memories, and pending memories; clearing their quotes is
 * still right because those messages were deleted too.
 *
 * Pinned in `clearUnstoredQuotes.test.ts` and `applyLiveDeletes.component.test.ts`.
 */

import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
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
import { loadQuotingRows } from './quotingRows.js';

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
 * Remove stored quotes of deleted Discord messages that the live-row lookup did
 * not return (including ids whose row fell past the row cap; clearing their
 * quotes is still right because those messages were deleted too): finds quoting
 * rows since the oldest snowflake minus the lead budget, locks them, snapshots
 * their references when `hooks` is provided, strips the metadata entries in one
 * transaction, and then cuts matching text out of memories and pending
 * memories. Returns the count of history rows changed.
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
