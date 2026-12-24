/**
 * Pure comparison helpers for opportunistic conversation sync.
 *
 * Shared by ConversationSyncService.runSync (api-gateway's sync endpoint and
 * bot-client's legacy direct path both delegate to it), so the edit/delete
 * detection algorithm has exactly one implementation. Operates on plain
 * observed-message shapes — no discord.js types — because the gateway sees
 * only the snapshot bot-client POSTs.
 */

import { isValidDiscordId } from '../constants/discord.js';
import { createLogger } from '../utils/logger.js';
import { normalizeMessageForContext } from '../utils/discord.js';

const logger = createLogger('conversationSyncDiff');

/**
 * A Discord message as observed by bot-client at fetch time — the minimal
 * fields the sync diff needs.
 */
export interface ObservedSyncMessage {
  /** Discord message ID (snowflake). */
  id: string;
  /** Raw Discord content. May be empty (e.g. voice messages). */
  content: string;
  createdAt: Date;
  /**
   * Set on a webhook post that is not known to be ours: it may be a message
   * proxy's copy of a deleted original. `applicationId` is there only when
   * Discord filled it. Absent on every other message, and from an older client.
   */
  foreignWebhook?: { applicationId?: string };
}

/**
 * Collate message chunks and prepare content for sync.
 * Returns the collated content, or null if sync should be skipped.
 *
 * @param dbId - Database message ID (for logging)
 * @param dbMsg - Database message record
 * @param chunks - Observed Discord chunks belonging to this record
 * @returns Collated content string, or null to skip this sync
 */
export function collateChunksForSync(
  dbId: string,
  dbMsg: { discordMessageId: string[]; content: string },
  chunks: { id: string; content: string }[]
): string | null {
  // SAFEGUARD: Skip sync if we don't have all expected chunks
  // This prevents overwriting good data when Discord API returns partial results
  const expectedChunkCount = dbMsg.discordMessageId.length;
  if (chunks.length < expectedChunkCount) {
    logger.warn(
      {
        messageId: dbId,
        expectedChunks: expectedChunkCount,
        fetchedChunks: chunks.length,
      },
      'Skipping sync - missing chunks from Discord fetch'
    );
    return null;
  }

  // Sort chunks by their order in the DB's discordMessageId array
  const orderMap = new Map(dbMsg.discordMessageId.map((id, idx) => [id, idx]));
  const sortedChunks = [...chunks].sort(
    (a, b) => (orderMap.get(a.id) ?? 0) - (orderMap.get(b.id) ?? 0)
  );

  // Concatenate all chunk contents
  let collatedContent = sortedChunks.map(c => c.content).join('');

  // Strip bot-added display elements that are NOT stored in the database via the
  // single canonical normalizer (DM/relay prefix, then `-#` footers). Routing
  // through `normalizeMessageForContext` keeps this path in lockstep with the
  // live Discord fetch (`DiscordChannelFetcher`) so the strip steps can't drift.
  collatedContent = normalizeMessageForContext(collatedContent);

  // SAFEGUARD: Skip sync if stripping left us with significantly less content
  // This protects against cases where footer stripping is too aggressive
  // or Discord returned corrupt/empty messages for some chunks
  const originalDbLength = dbMsg.content.length;
  if (originalDbLength > 50 && collatedContent.length < originalDbLength * 0.2) {
    logger.warn(
      {
        messageId: dbId,
        originalLength: originalDbLength,
        newLength: collatedContent.length,
      },
      'Skipping sync - content would shrink by >80%'
    );
    return null;
  }

  return collatedContent;
}

/**
 * Check if two message contents differ significantly.
 * Handles the case where DB content may have display name prefix.
 */
export function contentsDiffer(discordContent: string, dbContent: string): boolean {
  // Direct comparison first
  if (discordContent === dbContent) {
    return false;
  }

  // Never overwrite non-empty DB content with empty Discord content
  // This protects voice message transcripts (Discord shows empty, DB has transcript)
  if (discordContent.length === 0 && dbContent.length > 0) {
    return false;
  }

  // Check if DB content is the Discord content with a [Name]: prefix
  // Pattern: [DisplayName]: <actual content>
  const prefixRegex = /^\[.+?\]: (.*)$/s;
  const prefixMatch = prefixRegex.exec(dbContent);
  if (prefixMatch !== null) {
    const dbContentWithoutPrefix = prefixMatch[1];
    if (discordContent === dbContentWithoutPrefix) {
      return false; // Same content, just has display name prefix
    }
  }

  // Contents actually differ
  return true;
}

/**
 * Get the oldest timestamp from a set of observed messages.
 */
export function getOldestObservedTimestamp(messages: ObservedSyncMessage[]): Date | null {
  let oldest: Date | null = null;
  for (const msg of messages) {
    if (oldest === null || msg.createdAt < oldest) {
      oldest = msg.createdAt;
    }
  }
  return oldest;
}

/**
 * Get the lowest and highest observed Discord snowflakes, compared
 * numerically (BigInt).
 *
 * Snowflakes are time-ordered, so `lowest` and `highest` mark the oldest and
 * newest points in channel history that a snapshot could contain. Ids that are
 * not valid snowflakes are ignored; returns null when no id parses (including
 * an empty list).
 */
export function getObservedSnowflakeBounds(
  messages: ObservedSyncMessage[]
): { lowest: bigint; highest: bigint } | null {
  let lowest: bigint | null = null;
  let highest: bigint | null = null;
  for (const msg of messages) {
    if (!isValidDiscordId(msg.id)) {
      continue;
    }
    const value = BigInt(msg.id);
    if (lowest === null || value < lowest) {
      lowest = value;
    }
    if (highest === null || value > highest) {
      highest = value;
    }
  }
  return lowest === null || highest === null ? null : { lowest, highest };
}

/**
 * Whether a DB row falls inside the span a snapshot can speak for. A row is
 * judged iff at least one of its ids is a valid snowflake, NO valid id is
 * above `span.upper`, and at least one valid id lies in
 * `span.lower <= id <= span.upper` (both inclusive).
 *
 * Upper edge: a row with any id above the upper bound is not judged this
 * pass. A multi-chunk reply whose later chunk is newer than the snapshot (a
 * reroll, for example) is deferred to a later snapshot that spans it, rather
 * than judged on its older chunk.
 *
 * Lower edge: deliberately `some`-shaped. A row with one id below the lower
 * bound and another inside the span is judged; requiring every id in span
 * would leave lower-edge straddlers unjudged forever as the window moves
 * forward. The delete pass still requires all of the row's ids to be absent
 * from the snapshot.
 *
 * Unparseable ids never count either way, so a row with no parseable id is
 * not judged.
 *
 * Snowflakes are time-ordered by the moment Discord created the message, so
 * this holds exactly even when a row's createdAt differs from its Discord post
 * time (pinned by the conversation-history component tests 'a reply stamped
 * before its own post survives a snapshot that ends before the post',
 * 'soft-deletes a deleted row whose createdAt trails its own post', 'a row
 * posted just before the snapshot oldest survives although its createdAt
 * trails its post', 'a multi-chunk row with a chunk above the anchor survives
 * an anchored sync' and 'a multi-chunk row with a chunk above the newest
 * observed survives an unanchored sync'; unit tests under
 * 'isWithinObservedSpan' in conversationSyncDiff.test.ts).
 */
export function isWithinObservedSpan(
  discordMessageIds: readonly string[],
  span: { lower: bigint; upper: bigint }
): boolean {
  const values = discordMessageIds.filter(id => isValidDiscordId(id)).map(id => BigInt(id));
  if (values.length === 0) {
    return false;
  }
  if (values.some(value => value > span.upper)) {
    return false;
  }
  return values.some(value => value >= span.lower);
}
