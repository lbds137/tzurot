/**
 * Load quoting history rows and extract stored quote snapshots matching
 * deleted Discord message ids or a departed author's Discord id.
 *
 * Deletion paths (`forgetDeletedMessages`, `clearUnstoredQuotes`, and
 * `stripAuthorQuotesInTx`) read quote snapshots here before
 * `removeStoredQuotes` / `removeStoredQuotesByAuthor` strips
 * `message_metadata.referencedMessages`.
 *
 * Pinned in `quotingRows.test.ts`.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';
import { type QuotingRowScope } from './cutQuotedTextFromMemories.js';
import { extractQuotedReferences, extractQuotedReferencesByAuthor } from './quoteTextMatch.js';

/** Quoting row scope carrying its own history row id (used for digest invalidation). */
export interface AuthorQuotingRow extends QuotingRowScope {
  readonly id: string;
}

const QUOTING_ROW_BASE_SELECT = {
  channelId: true,
  personalityId: true,
  personaId: true,
  discordMessageId: true,
  messageMetadata: true,
} as const;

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
    select: { ...QUOTING_ROW_BASE_SELECT },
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
 * Load quoting history rows and extract their stored quote snapshots authored by
 * `authorDiscordId`. Must run before `removeStoredQuotesByAuthor` strips
 * `referencedMessages`. Returns `[]` with no query when `rowIds` or
 * `authorDiscordId` is empty.
 */
export async function loadQuotingRowsByAuthor(
  tx: Prisma.TransactionClient,
  rowIds: readonly string[],
  authorDiscordId: string
): Promise<AuthorQuotingRow[]> {
  if (rowIds.length === 0 || authorDiscordId.length === 0) {
    return [];
  }
  const ids = [...rowIds];
  const fetched = await tx.conversationHistory.findMany({
    where: { id: { in: ids } },
    select: { id: true, ...QUOTING_ROW_BASE_SELECT },
    take: ids.length,
  });
  return fetched.map(row => ({
    id: row.id,
    channelId: row.channelId,
    personalityId: row.personalityId,
    personaId: row.personaId,
    discordMessageIds: row.discordMessageId,
    quotedReferences: extractQuotedReferencesByAuthor(row.messageMetadata, authorDiscordId),
  }));
}
