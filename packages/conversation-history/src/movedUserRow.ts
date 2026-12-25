/**
 * Recognizes a user history row that PluralKit repost-handling has moved onto
 * its webhook copy.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole } from '@tzurot/common-types/constants/message';

/**
 * A user row moved to a message proxy's copy holds the copy's id first, then its
 * original's: the copy is newer, so the first id is newer than the last. A stored
 * user row is never that shape: it holds one id, or ids in ascending order.
 */
export function isMovedUserRow(row: { role: string; discordMessageId: string[] }): boolean {
  if (row.role !== (MessageRole.User as string) || row.discordMessageId.length < 2) {
    return false;
  }
  const first = row.discordMessageId[0];
  const last = row.discordMessageId[row.discordMessageId.length - 1];
  return isValidDiscordId(first) && isValidDiscordId(last) && BigInt(first) > BigInt(last);
}
