/**
 * ConversationSyncService
 * Handles opportunistic synchronization between Discord and database
 *
 * Separated from ConversationHistoryService to isolate:
 * - Sync operations (detecting edits/deletes) from core CRUD operations
 * - Bot-client specific sync logic from general history management
 *
 * Edits and soft-deletes propagate cross-environment via db-sync's updated_at
 * last-write-wins column; hard deletes via the sync_tombstone AFTER DELETE trigger.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import {
  collateChunksForSync,
  contentsDiffer,
  getObservedSnowflakeBounds,
  getOldestObservedTimestamp,
  isWithinObservedSpan,
  type ObservedSyncMessage,
} from '@tzurot/common-types/services/conversationSyncDiff';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { countTextTokens } from '@tzurot/common-types/utils/tokenCounter';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';
import { forgetDeletedMessages } from './forgetDeletedMessages.js';
import {
  applyLiveDeletes,
  type ApplyLiveDeletesInput,
  type ApplyLiveDeletesResult,
} from './applyLiveDeletes.js';
import { clearDigestsUsingRows } from './digestPending.js';
import {
  propagateUserEditToMemories,
  type ConversationSyncEditHooks,
} from './memoryEditPropagation.js';
import { isMovedUserRow } from './movedUserRow.js';
import { judgeMissingUserRows, type SettledCopies, type SettledCopy } from './proxyReposts.js';
import { stripWhitespace } from './replyMemoryMatch.js';

const logger = createLogger('ConversationSyncService');

/** Result of a runSync pass. */
export interface ConversationSyncResult {
  /** Messages whose content was updated (edit detected). */
  updated: number;
  /** Messages soft-deleted (present in DB window, absent from the snapshot). */
  deleted: number;
}

/** DB record shape used by the edit-detection pass. */
interface SyncDbMessage {
  id: string;
  role: string;
  personaId: string;
  content: string;
  discordMessageId: string[];
  deletedAt: Date | null;
  createdAt: Date;
}

/**
 * Group observed Discord messages by their DB record — a chunked assistant
 * reply spans several Discord messages that all map to one row. Soft-deleted
 * rows are excluded (the delete pass owns those).
 */
function groupObservedByDbRecord(
  observedMessages: ObservedSyncMessage[],
  dbMessages: Map<string, SyncDbMessage>
): Map<string, { dbMsg: SyncDbMessage; chunks: ObservedSyncMessage[] }> {
  const dbRecordToChunks = new Map<
    string,
    { dbMsg: SyncDbMessage; chunks: ObservedSyncMessage[] }
  >();
  for (const observed of observedMessages) {
    const dbMsg = dbMessages.get(observed.id);
    if (dbMsg?.deletedAt === null) {
      const existing = dbRecordToChunks.get(dbMsg.id);
      if (existing) {
        existing.chunks.push(observed);
      } else {
        dbRecordToChunks.set(dbMsg.id, { dbMsg, chunks: [observed] });
      }
    }
  }
  return dbRecordToChunks;
}

export class ConversationSyncService {
  /** Settled answers about webhook posts, so a pass does not ask again what an earlier one learned. */
  private readonly settledCopies: SettledCopies = new TTLCache<SettledCopy>({
    ttl: PROXY_REPOST.SETTLED_TTL_MS,
    maxSize: PROXY_REPOST.SETTLED_MAX_ENTRIES,
  });

  /**
   * @param lookup Asks the message proxy about a webhook post. Required, so a
   *   caller that leaves it out does not compile instead of forgetting messages
   *   that were only reposted.
   */
  constructor(
    private prisma: PrismaClient,
    private lookup: ProxyMessageLookup,
    private readonly editHooks?: ConversationSyncEditHooks
  ) {}

  /**
   * Apply live Discord MESSAGE_DELETE / MESSAGE_DELETE_BULK events immediately
   * across all characters and personas in the channel, sharing `settledCopies`
   * and `editHooks` with opportunistic sync. Throws on pre-commit errors.
   */
  applyLiveDeletes(input: ApplyLiveDeletesInput): Promise<ApplyLiveDeletesResult> {
    return applyLiveDeletes(
      {
        prisma: this.prisma,
        lookup: this.lookup,
        settled: this.settledCopies,
        editHooks: this.editHooks,
      },
      input
    );
  }

  /**
   * Run the full opportunistic edit/delete sync for one channel+personality
   * against a snapshot of observed Discord messages.
   *
   * This is THE sync algorithm — api-gateway's `/internal/conversation/sync`
   * endpoint is its only caller. Idempotent: re-running an already-applied
   * snapshot finds zero work.
   *
   * Errors are swallowed into logs (matching the defensive style of the
   * individual operations below) — sync is opportunistic and must never fail
   * the surrounding flow.
   *
   * @param observedBefore Exclusive upper bound of the snapshot (the fetch's
   *   `before` id; omitted for an unbounded fetch, when the bound falls back to the
   *   newest observed id). Bounds the delete window; see applyDeletes.
   */
  async runSync(
    channelId: string,
    personalityId: string,
    observedMessages: ObservedSyncMessage[],
    observedBefore?: string
  ): Promise<ConversationSyncResult> {
    const result: ConversationSyncResult = { updated: 0, deleted: 0 };

    try {
      if (observedMessages.length === 0) {
        return result;
      }

      result.updated = await this.applyEdits(channelId, personalityId, observedMessages);
      result.deleted = await this.applyDeletes(
        channelId,
        personalityId,
        observedMessages,
        observedBefore
      );

      if (result.updated > 0 || result.deleted > 0) {
        logger.info(
          { channelId, personalityId, updated: result.updated, deleted: result.deleted },
          'Opportunistic sync completed'
        );
      }

      return result;
    } catch (error) {
      logger.error({ channelId, personalityId, err: error }, 'Sync failed');
      return result;
    }
  }

  /**
   * Edit-detection pass: group observed messages by their DB record (chunked
   * assistant replies span several Discord messages), collate, and update
   * rows whose content genuinely differs. A user row moved to a proxy's copy is
   * skipped: its two ids are one message, not two chunks, and its stored text stays.
   */
  private async applyEdits(
    channelId: string,
    personalityId: string,
    observedMessages: ObservedSyncMessage[]
  ): Promise<number> {
    const dbMessages = await this.getMessagesByDiscordIds(
      observedMessages.map(m => m.id),
      channelId,
      personalityId
    );

    if (dbMessages.size === 0) {
      logger.debug(
        { channelId, observedCount: observedMessages.length },
        'No matching DB messages for sync'
      );
      return 0;
    }

    const dbRecordToChunks = groupObservedByDbRecord(observedMessages, dbMessages);

    let updated = 0;
    // Rows whose wording changed, for the recap clear. A whitespace-only update
    // (chunk joins lose newlines) is left out: ConversationSyncService.component.test.ts.
    const rewordedIds: string[] = [];
    for (const [dbId, { dbMsg, chunks }] of dbRecordToChunks) {
      if (isMovedUserRow(dbMsg)) {
        continue;
      }
      const collatedContent = collateChunksForSync(dbId, dbMsg, chunks);
      if (collatedContent === null || !contentsDiffer(collatedContent, dbMsg.content)) {
        continue;
      }
      if (!(await this.updateMessageContent(dbId, collatedContent))) {
        continue;
      }
      updated++;
      if (stripWhitespace(collatedContent) !== stripWhitespace(dbMsg.content)) {
        rewordedIds.push(dbId);
        await this.propagateUserEdit(channelId, personalityId, dbMsg, collatedContent);
      }
      logger.debug({ messageId: dbId, chunkCount: chunks.length }, 'Synced edited message');
    }
    await clearDigestsUsingRows(this.prisma, { personalityId, rowIds: rewordedIds });
    return updated;
  }

  /** Propagate a non-whitespace user edit to linked memories non-fatally. */
  private async propagateUserEdit(
    channelId: string,
    personalityId: string,
    dbMsg: SyncDbMessage,
    newUserContent: string
  ): Promise<void> {
    if (dbMsg.role !== (MessageRole.User as string) || this.editHooks === undefined) {
      return;
    }
    try {
      await propagateUserEditToMemories(
        this.prisma,
        {
          channelId,
          personalityId,
          personaId: dbMsg.personaId,
          discordMessageIds: dbMsg.discordMessageId,
          previousUserContent: dbMsg.content,
          newUserContent,
        },
        this.editHooks
      );
    } catch (error) {
      logger.error(
        { err: error, messageId: dbMsg.id, channelId, personalityId },
        'Failed to propagate user edit to memories'
      );
    }
  }

  /**
   * Delete-detection pass: DB rows inside the observed window whose Discord
   * IDs are all absent from the snapshot were deleted on Discord —
   * soft-delete them (the updated_at bump propagates the deletion via db-sync).
   *
   * The window is [oldest observed snowflake, upper snowflake bound], both
   * inclusive and judged by snowflake order (the createdAt prefilter starts
   * SYNC_CREATED_AT_LEAD_BUDGET_MS before the oldest observed time but is not
   * the lower edge: a row posted just before the snapshot's oldest message may
   * carry a later createdAt, and must survive;
   * pinned by the component test 'a row posted just before the snapshot oldest
   * survives although its createdAt trails its post'). The upper bound: when
   * `observedBefore` is a valid Discord id the bound is `observedBefore - 1`
   * (inclusive), so a row is judged only when it has no id at or after
   * the anchor (upper = anchor - 1) and some id inside the span: a message
   * deleted between the snapshot's newest message and the anchor is
   * soft-deleted that turn, while the anchor itself and anything
   * after it (the trigger, its reply) are never judged. Pinned by the component
   * tests 'a before-bounded snapshot (triggered reroll) leaves the trigger and
   * reply rows live' and 'soft-deletes a message deleted between the snapshot
   * newest and the anchor', and by the unit test 'bounds the delete window just
   * below observedBefore'.
   *
   * The createdAt prefilter reaches SYNC_CREATED_AT_LEAD_BUDGET_MS before the
   * oldest observed createdAt, so a row stamped up to that much before its
   * post is still judged (pinned by the component test 'soft-deletes a deleted
   * row stamped before the snapshot oldest when its snowflake is inside the
   * span'); a larger lead leaves the row unjudged that pass, which fails safe
   * (no live row is deleted).
   *
   * A multi-chunk row is judged by `isWithinObservedSpan` per edge. Upper: any
   * id above the bound defers the whole row to a later snapshot that spans it
   * (a reroll whose later chunk is newer than the snapshot is not judged on its
   * older chunk). Lower: one in-span id suffices, so a row whose chunks
   * straddle the lower bound is judged, and it is soft-deleted only when all
   * of its ids are absent from the snapshot. Pinned by the component tests 'a
   * multi-chunk row with a chunk above the anchor survives an anchored sync'
   * and 'a multi-chunk row with a chunk above the newest observed survives an
   * unanchored sync', and the unit tests under 'isWithinObservedSpan' ('is
   * false when a row has an id above the upper bound, even with another id
   * inside the span', 'is true when one id is below the span and another is
   * inside it').
   *
   * Without a usable anchor the bound falls back to the newest observed
   * snowflake (inclusive): a message deleted after it is left for a later
   * snapshot that spans it. Pinned by the component test 'without an anchor, a
   * message deleted after the snapshot newest is judged by a later snapshot
   * that spans it' and the unit test 'falls back to the newest observed
   * snowflake when observedBefore is not a snowflake'.
   *
   * A missing USER row is judged once more before it is deleted: PluralKit may
   * have replaced the message with a copy (`judgeMissingUserRows`). Only a row it
   * calls gone goes on; a moved or undecided one stays live.
   */
  private async applyDeletes(
    channelId: string,
    personalityId: string,
    observedMessages: ObservedSyncMessage[],
    observedBefore?: string
  ): Promise<number> {
    const oldestObservedTime = getOldestObservedTimestamp(observedMessages);
    // Unreachable via runSync (it returns early on an empty snapshot) — kept
    // as a backstop honoring getOldestObservedTimestamp's null contract so
    // this method stays safe if it ever gains another caller.
    if (oldestObservedTime === null) {
      return 0;
    }

    const bounds = getObservedSnowflakeBounds(observedMessages);
    const upperSnowflakeBound =
      observedBefore !== undefined && isValidDiscordId(observedBefore)
        ? BigInt(observedBefore) - 1n
        : (bounds?.highest ?? null);
    const lowerSnowflakeBound = bounds?.lowest ?? null;
    const snowflakeSpan =
      lowerSnowflakeBound !== null && upperSnowflakeBound !== null
        ? { lower: lowerSnowflakeBound, upper: upperSnowflakeBound }
        : null;

    const dbMessagesInWindow = await this.getMessagesInTimeWindow(
      channelId,
      personalityId,
      new Date(oldestObservedTime.getTime() - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS),
      SYNC_LIMITS.DEFAULT_TIME_WINDOW_LIMIT,
      snowflakeSpan
    );

    const observedIdSet = new Set(observedMessages.map(m => m.id));
    const missing = dbMessagesInWindow.filter(
      dbMsg => !dbMsg.discordMessageId.some(id => observedIdSet.has(id))
    );
    const { kept, deferred } = await judgeMissingUserRows({
      prisma: this.prisma,
      lookup: this.lookup,
      settled: this.settledCopies,
      channelId,
      rows: missing.filter(dbMsg => dbMsg.role === (MessageRole.User as string)),
      observedMessages,
      upperBound: upperSnowflakeBound,
      now: Date.now(),
    });
    const spared = new Set([...kept, ...deferred]);
    const deleted = missing.filter(dbMsg => !spared.has(dbMsg.id));
    if (deleted.length === 0) {
      return 0;
    }

    // A row with an id below the snapshot's oldest has a chunk that is merely
    // unobserved, so its absence says nothing about that chunk.
    const straddling = deleted.filter(dbMsg =>
      dbMsg.discordMessageId.some(
        id =>
          isValidDiscordId(id) && lowerSnowflakeBound !== null && BigInt(id) < lowerSnowflakeBound
      )
    );
    const deleteCount = await this.softDeleteMessages(
      deleted.map(dbMsg => dbMsg.id),
      straddling.map(dbMsg => dbMsg.id)
    );
    logger.info(
      { channelId, deletedCount: deleteCount },
      'Soft deleted messages not found in Discord'
    );
    return deleteCount;
  }

  /**
   * Bulk soft delete messages that opportunistic sync found deleted in Discord,
   * forgetting their memories in the same transaction (see
   * `forgetDeletedMessages`). Rows past the batch bound or the per-pass reply
   * cap are left live for a later sync.
   *
   * It does not ask whether a message proxy reposted a user message: it deletes
   * what it is given. A caller holding a Discord deletion judges it first, as
   * `applyDeletes` does with `judgeMissingUserRows`.
   *
   * @param messageIds Array of internal database message IDs to soft delete
   * @param straddlingIds Rows with a chunk older than the observed span: deleted,
   *   but their reply memory is not judged
   * @returns Number of messages successfully soft deleted
   */
  async softDeleteMessages(messageIds: string[], straddlingIds: string[] = []): Promise<number> {
    if (messageIds.length === 0) {
      return 0;
    }

    try {
      // Soft delete: the @updatedAt bump propagates the deletion to the other
      // environment via db-sync's last-write-wins column comparison (no
      // app-level tombstone — hard deletes use the AFTER DELETE trigger).
      return await forgetDeletedMessages(this.prisma, messageIds, straddlingIds, this.editHooks);
    } catch (error) {
      logger.error({ err: error, count: messageIds.length }, `Failed to bulk soft delete messages`);
      return 0;
    }
  }

  /**
   * Update message content when edit is detected during sync
   * Also updates editedAt timestamp and recomputes token count
   *
   * @param messageId Internal database message ID
   * @param newContent Updated content from Discord
   * @returns true if message was updated
   */
  async updateMessageContent(messageId: string, newContent: string): Promise<boolean> {
    try {
      const tokenCount = countTextTokens(newContent);

      await this.prisma.conversationHistory.update({
        where: { id: messageId },
        data: {
          content: newContent,
          tokenCount,
          editedAt: new Date(),
        },
      });

      logger.debug({ messageId, tokenCount }, 'Updated message content');
      return true;
    } catch (error) {
      logger.error({ err: error, messageId }, 'Failed to update message content');
      return false;
    }
  }

  /**
   * Get messages by Discord message IDs for sync comparison
   * Returns messages that have the specified Discord IDs (including soft-deleted)
   *
   * @param discordMessageIds Array of Discord message IDs to look up
   * @param channelId Optional channel ID filter for performance
   * @param personalityId Optional personality ID filter for performance
   * @returns Map of Discord message ID to message data
   */
  async getMessagesByDiscordIds(
    discordMessageIds: string[],
    channelId?: string,
    personalityId?: string
  ): Promise<Map<string, SyncDbMessage>> {
    if (discordMessageIds.length === 0) {
      return new Map();
    }

    try {
      const messages = await this.prisma.conversationHistory.findMany({
        where: {
          discordMessageId: { hasSome: discordMessageIds },
          ...(channelId !== undefined && { channelId }),
          ...(personalityId !== undefined && { personalityId }),
        },
        select: {
          id: true,
          role: true,
          personaId: true,
          content: true,
          discordMessageId: true,
          deletedAt: true,
          createdAt: true,
        },
        // Live rows first (a reroll leaves a soft-deleted row beside its live
        // replacement, sharing Discord ids), so the `take` bound keeps them and
        // the map below resolves each id deterministically.
        orderBy: [
          { deletedAt: { sort: 'asc', nulls: 'first' } },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        // Bounded query: allow margin for chunked messages, cap at MAX_DISCORD_ID_LOOKUP
        take: Math.min(discordMessageIds.length * 2, SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP),
      });

      // Create a map from Discord message ID to message data
      // Note: A DB message can have multiple Discord IDs (chunked messages)
      const resultMap = new Map<string, SyncDbMessage>();

      // Use Set for O(1) lookup instead of O(n) array includes
      const requestedIds = new Set(discordMessageIds);
      for (const msg of messages) {
        for (const discordId of msg.discordMessageId) {
          // A soft-deleted row never shadows a live one that shares the id.
          const shadowsLive =
            msg.deletedAt !== null && resultMap.get(discordId)?.deletedAt === null;
          if (requestedIds.has(discordId) && !shadowsLive) {
            resultMap.set(discordId, msg);
          }
        }
      }

      logger.debug(
        { dbMessageCount: resultMap.size, discordIdCount: discordMessageIds.length },
        'Found DB messages for Discord IDs'
      );
      return resultMap;
    } catch (error) {
      logger.error({ err: error }, 'Failed to get messages by Discord IDs');
      return new Map();
    }
  }

  /**
   * Get all non-deleted messages in a time window for a channel/personality
   * Used to detect deleted messages during sync (messages in DB but not in Discord)
   *
   * @param channelId Channel ID
   * @param personalityId Personality ID
   * @param since Only get messages after this timestamp
   * @param limit Maximum number of messages to return (default
   *   SYNC_LIMITS.DEFAULT_TIME_WINDOW_LIMIT, bounded for safety)
   * @param snowflakeSpan Inclusive span by Discord snowflake order. Omitted: no
   *   snowflake filter. An object: only rows with no parseable id above `upper`
   *   and at least one parseable id inside `[lower, upper]` are returned. null:
   *   the snapshot has no placeable bound, so nothing is returned without
   *   querying and no truncation warning is logged. The `take` bound applies
   *   before this filter: rows are ordered createdAt asc, and the lead-budget
   *   window's rows count against `take` whether or not they fall inside the
   *   span. Cap math:
   *   bot-client snapshots hold at most `MESSAGE_LIMITS.MAX_EXTENDED_CONTEXT`
   *   messages while `take` defaults to `SYNC_LIMITS.DEFAULT_TIME_WINDOW_LIMIT`,
   *   so the chat path has headroom of
   *   `SYNC_LIMITS.DEFAULT_TIME_WINDOW_LIMIT - MESSAGE_LIMITS.MAX_EXTENDED_CONTEXT`
   *   rows for rows outside the snowflake span (e.g. rows whose createdAt
   *   precedes their Discord post). A reroll anchored far back in history can
   *   fill `take` with rows past the anchor; those rows are outside the span, so
   *   the cut costs no judgments. The log fires only when the query returned
   *   more than `limit` rows (real truncation), never on a null span: at `warn`
   *   when the first cut row (`rows[limit]`) is inside the span or there is no
   *   span filter, and at `info` when it is outside, since that cut most likely
   *   cost no judgment. Only the first cut row is checked; rows are ordered by
   *   createdAt, not snowflake, so later cut rows are not checked.
   * @returns Array of messages with their Discord IDs
   */
  async getMessagesInTimeWindow(
    channelId: string,
    personalityId: string,
    since: Date,
    limit: number = SYNC_LIMITS.DEFAULT_TIME_WINDOW_LIMIT,
    snowflakeSpan?: { lower: bigint; upper: bigint } | null
  ): Promise<
    {
      id: string;
      role: string;
      discordMessageId: string[];
      createdAt: Date;
    }[]
  > {
    try {
      if (snowflakeSpan === null) {
        return [];
      }
      const rows = await this.prisma.conversationHistory.findMany({
        where: {
          channelId,
          personalityId,
          deletedAt: null, // Only non-deleted messages
          createdAt: { gte: since },
          discordMessageId: { isEmpty: false }, // Must have Discord ID to compare
        },
        select: {
          id: true,
          role: true,
          discordMessageId: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
        // Bounded query to prevent OOM; one extra row detects truncation
        take: limit + 1,
      });
      const truncated = rows.length > limit;
      const kept = truncated ? rows.slice(0, limit) : rows;
      const result =
        snowflakeSpan === undefined
          ? kept
          : kept.filter(row => isWithinObservedSpan(row.discordMessageId, snowflakeSpan));
      if (truncated) {
        // Fail-safe: rows past the `take` are never judged, so they are never
        // wrongly deleted; the log surfaces that rows past the limit were
        // not judged this pass. The first cut row decides the level: outside
        // the span it would not have been judged anyway, so cutting it cost no
        // judgment and the log is info. Later cut rows are not checked.
        const boundaryRow = rows[limit];
        const boundaryInSpan =
          snowflakeSpan === undefined ||
          isWithinObservedSpan(boundaryRow.discordMessageId, snowflakeSpan);
        const fields = {
          channelId,
          personalityId,
          limit,
          judgedCount: result.length,
          outsideSpanCount: kept.length - result.length,
          boundaryInSpan,
        };
        const message = 'Sync window hit its row limit; rows past it were not judged this pass';
        if (boundaryInSpan) {
          logger.warn(fields, message);
        } else {
          logger.info(fields, message);
        }
      }
      return result;
    } catch (error) {
      logger.error({ err: error }, `Failed to get messages in time window`);
      return [];
    }
  }
}
