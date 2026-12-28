/**
 * Load quoting history rows and extract stored quote snapshots matching
 * deleted Discord message ids.
 *
 * Both deletion paths (`forgetDeletedMessages` and `clearUnstoredQuotes`)
 * read quote snapshots through `loadQuotingRows` before `removeStoredQuotes`
 * strips `message_metadata.referencedMessages`.
 *
 * Pinned in `quotingRows.test.ts`.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';
import { type QuotingRowScope } from './cutQuotedTextFromMemories.js';
import { extractQuotedReferences } from './quoteTextMatch.js';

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
