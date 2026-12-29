/**
 * Strip stored quotes and forwarded-origin attribution of a departing user's
 * messages during account deletion, then cut matching quoted text out of
 * surviving other-user memories/pending rows and re-queue affected digests.
 *
 * Pre-commit work (`stripAuthorQuotesInTx`) runs inside the account-deletion
 * transaction right after `tx.user.delete()` (so only surviving other-user
 * rows remain) and lets errors propagate so the transaction rolls back cleanly.
 * Post-commit work (`cutAuthorQuotesAfterCommit`) is non-fatal and catches all
 * errors because the account deletion has already committed.
 *
 * Pinned in `clearAuthorQuotes.test.ts` and `AccountDeletionService.component.test.ts`.
 */

import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  cutQuotesFromMemories,
  type QuoteCutResult,
  type QuotingRowScope,
} from './cutQuotedTextFromMemories.js';
import { clearDigestsUsingRows } from './digestPending.js';
import { lockHistoryRows } from './lockHistoryRows.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import {
  clearForwardedOriginByAuthor,
  findRowsWithAuthorMetadata,
  removeStoredQuotesByAuthor,
} from './messageMetadataMerge.js';
import { loadQuotingRowsByAuthor, type AuthorQuotingRow } from './quotingRows.js';

const logger = createLogger('clear-author-quotes');

/** Result of the in-transaction quote and forwarded-origin strip for one departing author. */
export interface StrippedAuthorQuotes {
  readonly quotesRemoved: number;
  readonly forwardedOriginsCleared: number;
  readonly quotingRows: readonly QuotingRowScope[];
  readonly affectedDigestRows: readonly { readonly id: string; readonly personalityId: string }[];
}

const EMPTY_STRIPPED: StrippedAuthorQuotes = {
  quotesRemoved: 0,
  forwardedOriginsCleared: 0,
  quotingRows: [],
  affectedDigestRows: [],
};

/**
 * Inside the account-deletion transaction (after `tx.user.delete()` has removed
 * the user's own history rows), find surviving rows quoting or forwarded from
 * `authorDiscordId`, lock them in id order, snapshot matching quote text before
 * stripping `referencedMessages`, and clear matching `forwardedFrom` origins.
 *
 * Errors propagate so the enclosing deletion transaction rolls back cleanly.
 */
export async function stripAuthorQuotesInTx(
  tx: Prisma.TransactionClient,
  authorDiscordId: string
): Promise<StrippedAuthorQuotes> {
  if (authorDiscordId.length === 0) {
    return EMPTY_STRIPPED;
  }

  const { quotingIds, forwardedIds } = await findRowsWithAuthorMetadata(tx, authorDiscordId);
  const rowIds = [...new Set([...quotingIds, ...forwardedIds])];
  if (rowIds.length === 0) {
    return EMPTY_STRIPPED;
  }

  await lockHistoryRows(tx, rowIds);

  let loadedQuotingRows: AuthorQuotingRow[] = [];
  let quotesRemoved = 0;
  if (quotingIds.length > 0) {
    loadedQuotingRows = await loadQuotingRowsByAuthor(tx, quotingIds, authorDiscordId);
    quotesRemoved = await removeStoredQuotesByAuthor(tx, quotingIds, authorDiscordId);
  }

  const forwardedOriginsCleared =
    forwardedIds.length > 0
      ? await clearForwardedOriginByAuthor(tx, forwardedIds, authorDiscordId)
      : 0;

  const affectedDigestRows = loadedQuotingRows.map(({ id, personalityId }) => ({
    id,
    personalityId,
  }));

  return {
    quotesRemoved,
    forwardedOriginsCleared,
    quotingRows: loadedQuotingRows,
    affectedDigestRows,
  };
}

/**
 * Post-commit follow-up for `stripAuthorQuotesInTx`: cuts matched quoted text
 * from surviving other-user memories and pending memories when `hooks` is
 * provided, and clears recent-days digests built from affected quoting rows.
 *
 * Non-fatal: catches and logs errors because account deletion is already
 * committed (pinned in `clearAuthorQuotes.test.ts`).
 */
export async function cutAuthorQuotesAfterCommit(
  prisma: PrismaClient,
  stripped: StrippedAuthorQuotes,
  hooks?: ConversationSyncEditHooks
): Promise<QuoteCutResult | null> {
  let quoteCut: QuoteCutResult | null = null;
  if (hooks !== undefined && stripped.quotingRows.length > 0) {
    try {
      quoteCut = await cutQuotesFromMemories(
        prisma,
        { quotingRows: stripped.quotingRows, deletedQuotes: [] },
        hooks
      );
    } catch (err) {
      logger.error(
        { err, quotingRowCount: stripped.quotingRows.length },
        'Failed to cut departing author quotes from memories (non-fatal)'
      );
    }
  }

  if (stripped.affectedDigestRows.length > 0) {
    const byPersonality = new Map<string, Set<string>>();
    for (const row of stripped.affectedDigestRows) {
      let ids = byPersonality.get(row.personalityId);
      if (ids === undefined) {
        ids = new Set<string>();
        byPersonality.set(row.personalityId, ids);
      }
      ids.add(row.id);
    }

    for (const [personalityId, rowIds] of byPersonality) {
      try {
        await clearDigestsUsingRows(prisma, { personalityId, rowIds: [...rowIds] });
      } catch (err) {
        logger.error(
          { err, personalityId, rowCount: rowIds.size },
          'Failed to clear digests after author quote strip (non-fatal)'
        );
      }
    }
  }

  return quoteCut;
}
