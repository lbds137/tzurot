/**
 * The server-side merge and targeted quote-removal writes for
 * `conversation_history.message_metadata`.
 *
 * Several writers key on different fields of the same JSON blob: the
 * forwarded-origin backfill owns `forwardedFrom`, the built-references write
 * owns `referencedMessages`, the retroactive incognito pass owns `incognito` /
 * `incognitoKind`, the reroll abort tombstone owns `abortedRerollAttempts`,
 * and the deletion pass (`removeStoredQuotes`) strips matching entries from
 * `referencedMessages` (removing the key via `- 'referencedMessages'` when
 * none remain). A read-modify-write is safe only for a SOLE writer — if
 * another commits between the read and the UPDATE, the spread writes back a
 * blob that never contained its key, and it is gone with no error and no log.
 * Postgres's `||` / `jsonb_set` / `-` operate server-side in one statement,
 * which removes the hazard entirely rather than narrowing the window.
 *
 * Every UPDATE of this column must come through here. Row CREATION is the one
 * exception: `ConversationHistoryService.addMessage` sets `messageMetadata`
 * in its `create()`. Creation cannot race the FIRST write because the row does
 * not exist until `create()` returns; the safety of that path rests on
 * bot-client awaiting the persist before the message id is shared onward (an
 * assumption this package does not enforce; the row id is publicly
 * re-derivable, so non-existence is not a secrecy guarantee). What the
 * invariant forbids is a second read-modify-write of an EXISTING row. The
 * client type does not prevent one — it exposes the full
 * `conversationHistory.update()` — so the lint rule
 * `@tzurot/no-message-metadata-rmw` rejects `messageMetadata` in
 * update/updateMany/updateManyAndReturn/upsert payloads. "Every UPDATE must
 * come through here" is enforced only for Prisma-client payloads written
 * literally in the call; the rule's header lists what it cannot see (variables,
 * spreads, nested relation writes, aliased receivers, dynamic computed keys,
 * raw SQL).
 *
 * For `mergeMessageMetadata` and `markHistoryWindowIncognito`, a stored value
 * that is not a JSON object is replaced by `{}` before the merge, so real
 * array or scalar data in the column would be discarded silently. That is
 * intentional: the column's application type is an object, so a non-object
 * value is already corrupt. `findRowsQuoting` and `removeStoredQuotes` guard
 * `referencedMessages` with `jsonb_typeof(...) = 'array'` inside `CASE` and
 * leave non-object or non-array rows untouched.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type MessageMetadata } from '@tzurot/common-types/types/schemas/message';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type RawCapableConversationHistoryClient } from './ConversationMessageMapper.js';

const logger = createLogger('MessageMetadataMerge');

/**
 * Outcome of a merge attempt.
 *
 * `missing` and `failed` are both "the write did not land", but they are
 * different events: one is the ordinary result of the target row not existing,
 * the other is a database problem. Collapsing them into a boolean makes the
 * caller's log a claim it cannot support.
 */
export type MessageMetadataMergeResult = 'updated' | 'missing' | 'failed';

/**
 * Merge `patch` into a row's `message_metadata`, touching nothing else.
 *
 * `updated_at` is bumped EXPLICITLY by default because raw SQL bypasses
 * Prisma's `@updatedAt`, and `conversation_history` is sync-tracked — dev/prod
 * reconcile last-write-wins on that column, so leaving it stale would let a
 * sync silently revert a semantic write. Callers writing non-semantic
 * housekeeping (such as hourly sweep `lastCheckedAt` stamps or candidate
 * pruning) pass `bumpUpdatedAt: false` so their writes never win LWW over a
 * semantic move or delete in the other environment (`03-database.md`).
 *
 * @param patch - The keys to set. Merged shallowly at the TOP level only —
 *   `||` replaces a key's whole value rather than deep-merging it, so a caller
 *   owning a nested object must pass that object complete. It also cannot
 *   REMOVE a key: `||` adds and replaces, and a patch of `{k: null}` stores a
 *   JSON null rather than dropping `k`. Key removal lives in
 *   `removeStoredQuotes` below, which uses `- 'referencedMessages'` when no
 *   entry remains.
 */
export async function mergeMessageMetadata(
  prisma: RawCapableConversationHistoryClient,
  id: string,
  patch: MessageMetadata,
  context: { operation: string; bumpUpdatedAt?: boolean }
): Promise<MessageMetadataMergeResult> {
  try {
    // Serialized once so the parameter is a single jsonb value; the tagged
    // template parameterizes it, so no user-derived text reaches the SQL text.
    const serialized = JSON.stringify(patch);

    const rowsAffected =
      context.bumpUpdatedAt === false
        ? await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = CASE WHEN jsonb_typeof(message_metadata) = 'object'
                                  THEN message_metadata ELSE '{}'::jsonb END
                             || ${serialized}::jsonb
      WHERE id = ${id}::uuid
    `
        : await prisma.$executeRaw`
      UPDATE conversation_history
      SET message_metadata = CASE WHEN jsonb_typeof(message_metadata) = 'object'
                                  THEN message_metadata ELSE '{}'::jsonb END
                             || ${serialized}::jsonb,
          updated_at = NOW()
      WHERE id = ${id}::uuid
    `;

    return rowsAffected === 0 ? 'missing' : 'updated';
  } catch (error) {
    logger.warn({ err: error, id, operation: context.operation }, 'Metadata merge failed');
    return 'failed';
  }
}

export interface MarkHistoryIncognitoWindowInput {
  /** Persona UUIDs whose rows are covered; an empty array matches nothing. */
  personaIds: string[];
  /** Specific personality UUID, or omit to cover all personalities for the personas. */
  personalityId?: string;
  cutoff: Date;
}

export interface MarkHistoryIncognitoWindowResult {
  markedCount: number;
  affectedPersonalityIds: string[];
}

const RETROACTIVE_INCOGNITO_PATCH = JSON.stringify({
  incognito: true,
  incognitoKind: 'session',
} satisfies Pick<MessageMetadata, 'incognito' | 'incognitoKind'>);

/**
 * Retroactively mark non-deleted, non-incognito `conversation_history` rows in
 * the given personas' recent time window as session-incognito (`{ incognito: true,
 * incognitoKind: 'session' }`) via server-side JSONB merge.
 *
 * Keeps all `conversation_history.message_metadata` UPDATEs inside this module
 * so concurrent keys (`forwardedFrom`, `referencedMessages`, etc.) are
 * preserved, already-incognito rows (including `incognitoKind: 'summon'`) are
 * left untouched, and `updated_at` is bumped for db-sync.
 *
 * Errors propagate rather than returning a status enum: callers run this inside
 * an interactive Prisma transaction, where swallowing a SQL error would leave
 * the transaction aborted (`25P02`) for subsequent statements.
 */
export async function markHistoryWindowIncognito(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  input: MarkHistoryIncognitoWindowInput
): Promise<MarkHistoryIncognitoWindowResult> {
  const personalityFilter =
    input.personalityId !== undefined
      ? Prisma.sql`AND personality_id = ${input.personalityId}::uuid`
      : Prisma.empty;

  // The `locked` CTE takes the row locks in id order, the order
  // `lockHistoryRows` uses. It exposes only `id`, so the bare column names in
  // the UPDATE stay unambiguous. The unit test pins the SQL text; the locking
  // between two sessions is not verified.
  const rows = await prisma.$queryRaw<{ personality_id: string }[]>`
    WITH patch AS (SELECT ${RETROACTIVE_INCOGNITO_PATCH}::jsonb AS value),
    locked AS (
      SELECT id FROM conversation_history
      WHERE persona_id = ANY(${input.personaIds}::uuid[])
        AND created_at >= ${input.cutoff}
        AND deleted_at IS NULL
        AND (message_metadata->>'incognito') IS DISTINCT FROM 'true'
        ${personalityFilter}
      ORDER BY id
      FOR UPDATE
    )
    UPDATE conversation_history
    SET message_metadata = CASE WHEN jsonb_typeof(message_metadata) = 'object'
                                THEN message_metadata ELSE '{}'::jsonb END
                           || patch.value,
        updated_at = NOW()
    FROM patch, locked
    WHERE conversation_history.id = locked.id
    RETURNING personality_id
  `;

  return {
    markedCount: rows.length,
    affectedPersonalityIds: [...new Set(rows.map(row => row.personality_id))],
  };
}

/**
 * Find `conversation_history` row ids whose `message_metadata.referencedMessages`
 * array holds an entry whose `discordMessageId` is in `discordIds`, bounded to
 * `created_at >= createdSince`.
 *
 * Deliberately NOT scoped by channel, persona, or personality: a DM row can
 * quote a message from another channel, and another character's row in the
 * same channel is rendered too. Soft-deleted rows are included (harmless, and
 * the reroll path can still read one).
 *
 * Empty `discordIds` returns immediately with no query. Errors propagate so an
 * enclosing transaction does not continue in an aborted state (`25P02`).
 */
export async function findRowsQuoting(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  discordIds: string[],
  createdSince: Date
): Promise<string[]> {
  if (discordIds.length === 0) {
    return [];
  }

  // `CASE` guards `jsonb_array_elements` behind `jsonb_typeof = 'array'`
  // (Postgres does not promise predicate order in a `WHERE` conjunction;
  // pinned in `forgetDeletedMessages.component.test.ts`).
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id
    FROM conversation_history
    WHERE created_at >= ${createdSince}
      AND CASE
            WHEN jsonb_typeof(message_metadata) = 'object'
             AND jsonb_typeof(message_metadata -> 'referencedMessages') = 'array'
            THEN EXISTS (
              SELECT 1
              FROM jsonb_array_elements(message_metadata -> 'referencedMessages') AS elem
              WHERE (elem ->> 'discordMessageId') = ANY(${discordIds}::text[])
            )
            ELSE false
          END
  `;

  return rows.map(row => row.id);
}

/**
 * Remove stored quote entries whose `discordMessageId` is in `discordIds` from
 * `message_metadata.referencedMessages` across `rowIds` in one UPDATE.
 *
 * Remaining entries keep their original order; an entry with no
 * `discordMessageId` is kept (`COALESCE(..., false)` avoids dropping rows where
 * `NULL = ANY(...)` evaluates to NULL). When no entry remains, the
 * `referencedMessages` key is removed (`- 'referencedMessages'`) and every
 * sibling metadata key survives. Sets `updated_at = NOW()` because
 * `conversation_history` is sync-tracked (dev/prod LWW).
 *
 * Returns the number of rows changed. Empty inputs return `0` with no query.
 * Errors propagate so an enclosing transaction rolls back cleanly.
 */
export async function removeStoredQuotes(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  rowIds: string[],
  discordIds: string[]
): Promise<number> {
  if (rowIds.length === 0 || discordIds.length === 0) {
    return 0;
  }

  // `matched AS MATERIALIZED` evaluates the `CASE` array guard before
  // `filtered` calls `jsonb_array_elements`.
  return tx.$executeRaw`
    WITH matched AS MATERIALIZED (
      SELECT id, message_metadata
      FROM conversation_history
      WHERE id = ANY(${rowIds}::uuid[])
        AND CASE
              WHEN jsonb_typeof(message_metadata) = 'object'
               AND jsonb_typeof(message_metadata -> 'referencedMessages') = 'array'
              THEN EXISTS (
                SELECT 1
                FROM jsonb_array_elements(message_metadata -> 'referencedMessages') AS elem
                WHERE (elem ->> 'discordMessageId') = ANY(${discordIds}::text[])
              )
              ELSE false
            END
    ),
    filtered AS (
      SELECT
        m.id,
        (
          SELECT jsonb_agg(e.elem ORDER BY e.ord)
          FROM jsonb_array_elements(m.message_metadata -> 'referencedMessages') WITH ORDINALITY AS e(elem, ord)
          WHERE NOT COALESCE((e.elem ->> 'discordMessageId') = ANY(${discordIds}::text[]), false)
        ) AS remaining
      FROM matched m
    )
    UPDATE conversation_history ch
    SET message_metadata = CASE
          WHEN f.remaining IS NULL THEN ch.message_metadata - 'referencedMessages'
          ELSE jsonb_set(ch.message_metadata, '{referencedMessages}', f.remaining)
        END,
        updated_at = NOW()
    FROM filtered f
    WHERE ch.id = f.id
  `;
}

type RawExecuteTx = Pick<Prisma.TransactionClient, '$executeRaw'>;

function hasAuthorTarget(rowIds: readonly string[], authorDiscordId: string): boolean {
  return rowIds.length > 0 && authorDiscordId.length > 0;
}

/** Row IDs partitioned by whether they quote or forward the departed author. */
export interface AuthorMetadataRows {
  readonly quotingIds: string[];
  readonly forwardedIds: string[];
}

/**
 * Find `conversation_history` row ids whose `message_metadata` either quotes
 * `authorDiscordId` (`referencedMessages[].authorDiscordId`) or attributes a
 * forward to `authorDiscordId` (`forwardedFrom.authorId`) in ONE table scan.
 *
 * Unbounded in time (account deletion clears older surviving rows too) and
 * unscoped by channel, persona, personality, or `deleted_at`. Empty
 * `authorDiscordId` returns empty arrays with no query. Pinned in
 * `messageMetadataMerge.test.ts` and `AccountDeletionService.component.test.ts`.
 */
export async function findRowsWithAuthorMetadata(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  authorDiscordId: string
): Promise<AuthorMetadataRows> {
  if (authorDiscordId.length === 0) {
    return { quotingIds: [], forwardedIds: [] };
  }

  const rows = await tx.$queryRaw<{ id: string; hasQuote: boolean; hasForward: boolean }[]>`
    SELECT id, has_quote AS "hasQuote", has_forward AS "hasForward"
    FROM (
      SELECT
        id,
        CASE
          WHEN jsonb_typeof(message_metadata) = 'object'
           AND jsonb_typeof(message_metadata -> 'referencedMessages') = 'array'
          THEN EXISTS (
            SELECT 1
            FROM jsonb_array_elements(message_metadata -> 'referencedMessages') AS elem
            WHERE (elem ->> 'authorDiscordId') = ${authorDiscordId}
          )
          ELSE false
        END AS has_quote,
        CASE
          WHEN jsonb_typeof(message_metadata) = 'object'
           AND jsonb_typeof(message_metadata -> 'forwardedFrom') = 'object'
          THEN (message_metadata -> 'forwardedFrom' ->> 'authorId') = ${authorDiscordId}
          ELSE false
        END AS has_forward
      FROM conversation_history
    ) matched
    WHERE has_quote OR has_forward
  `;

  const quotingIds: string[] = [];
  const forwardedIds: string[] = [];
  for (const row of rows) {
    if (row.hasQuote) {
      quotingIds.push(row.id);
    }
    if (row.hasForward) {
      forwardedIds.push(row.id);
    }
  }
  return { quotingIds, forwardedIds };
}

/**
 * Remove stored quote entries whose `authorDiscordId` equals `authorDiscordId`
 * from `message_metadata.referencedMessages` across `rowIds` in one UPDATE.
 *
 * Preserves original order and entries missing `authorDiscordId`, drops
 * `'referencedMessages'` when no entry remains while keeping sibling keys, and
 * bumps `updated_at = NOW()` for sync-tracked LWW. Returns `0` with no query on
 * empty inputs. Pinned in `messageMetadataMerge.test.ts` and
 * `AccountDeletionService.component.test.ts`.
 */
export async function removeStoredQuotesByAuthor(
  tx: RawExecuteTx,
  rowIds: string[],
  authorDiscordId: string
): Promise<number> {
  if (!hasAuthorTarget(rowIds, authorDiscordId)) {
    return 0;
  }

  return tx.$executeRaw`
    WITH matched AS MATERIALIZED (
      SELECT id, message_metadata
      FROM conversation_history
      WHERE id = ANY(${rowIds}::uuid[])
        AND CASE
              WHEN jsonb_typeof(message_metadata) = 'object'
               AND jsonb_typeof(message_metadata -> 'referencedMessages') = 'array'
              THEN EXISTS (
                SELECT 1
                FROM jsonb_array_elements(message_metadata -> 'referencedMessages') AS elem
                WHERE (elem ->> 'authorDiscordId') = ${authorDiscordId}
              )
              ELSE false
            END
    ),
    filtered AS (
      SELECT
        m.id,
        (
          SELECT jsonb_agg(e.elem ORDER BY e.ord)
          FROM jsonb_array_elements(m.message_metadata -> 'referencedMessages') WITH ORDINALITY AS e(elem, ord)
          WHERE NOT COALESCE((e.elem ->> 'authorDiscordId') = ${authorDiscordId}, false)
        ) AS remaining
      FROM matched m
    )
    UPDATE conversation_history ch
    SET message_metadata = CASE
          WHEN f.remaining IS NULL THEN ch.message_metadata - 'referencedMessages'
          ELSE jsonb_set(ch.message_metadata, '{referencedMessages}', f.remaining)
        END,
        updated_at = NOW()
    FROM filtered f
    WHERE ch.id = f.id
  `;
}

/**
 * Remove `forwardedFrom` from `message_metadata` on matching `rowIds` where
 * `forwardedFrom.authorId` equals `authorDiscordId`, preserving `isForwarded`
 * and all sibling keys and bumping `updated_at = NOW()`. Returns `0` with no
 * query on empty inputs. Pinned in `messageMetadataMerge.test.ts` and
 * `AccountDeletionService.component.test.ts`.
 */
export async function clearForwardedOriginByAuthor(
  tx: RawExecuteTx,
  rowIds: string[],
  authorDiscordId: string
): Promise<number> {
  if (!hasAuthorTarget(rowIds, authorDiscordId)) {
    return 0;
  }

  return tx.$executeRaw`
    UPDATE conversation_history
    SET message_metadata = message_metadata - 'forwardedFrom',
        updated_at = NOW()
    WHERE id = ANY(${rowIds}::uuid[])
      AND CASE
            WHEN jsonb_typeof(message_metadata) = 'object'
             AND jsonb_typeof(message_metadata -> 'forwardedFrom') = 'object'
            THEN (message_metadata -> 'forwardedFrom' ->> 'authorId') = ${authorDiscordId}
            ELSE false
          END
  `;
}

/**
 * Remove `proxyRepostDeferral` from `message_metadata` on the named rows in
 * one UPDATE, bumping `updated_at = NOW()` for cross-environment LWW sync.
 *
 * Rows without an object `message_metadata` carrying `proxyRepostDeferral`
 * are left untouched so `updated_at` does not move on a no-op. Empty `rowIds`
 * returns `0` with no query.
 */
export async function clearProxyRepostDeferrals(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  rowIds: string[]
): Promise<number> {
  if (rowIds.length === 0) {
    return 0;
  }

  return tx.$executeRaw`
    UPDATE conversation_history
    SET message_metadata = message_metadata - 'proxyRepostDeferral',
        updated_at = NOW()
    WHERE id = ANY(${rowIds}::uuid[])
      AND CASE
            WHEN jsonb_typeof(message_metadata) = 'object'
            THEN message_metadata ? 'proxyRepostDeferral'
            ELSE false
          END
  `;
}

/** Live user history row carrying a pending `proxyRepostDeferral` entry. */
export interface DeferredRepostRow {
  id: string;
  channelId: string;
  discordMessageId: string[];
  messageMetadata: unknown;
  createdAt: Date;
}

interface RawDeferredRepostRow {
  id: string;
  channel_id: string;
  discord_message_id: string[];
  message_metadata: unknown;
  created_at: Date | string;
}

/**
 * Find up to `limit` live user rows carrying `message_metadata.proxyRepostDeferral`,
 * ordered least-recently-checked (`lastCheckedAt`, with unchecked rows first)
 * then oldest `deferredAt` first so rows rotate fairly across lookup-capped sweeps.
 */
export async function findDeferredRepostRows(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  limit: number
): Promise<DeferredRepostRow[]> {
  if (limit <= 0) {
    return [];
  }

  const rows = await prisma.$queryRaw<RawDeferredRepostRow[]>`
    SELECT id, channel_id, discord_message_id, message_metadata, created_at
    FROM conversation_history
    WHERE deleted_at IS NULL
      AND role = 'user'
      AND jsonb_typeof(message_metadata) = 'object'
      AND message_metadata ? 'proxyRepostDeferral'
    ORDER BY COALESCE(message_metadata->'proxyRepostDeferral'->>'lastCheckedAt', '') ASC,
             (message_metadata->'proxyRepostDeferral'->>'deferredAt') ASC NULLS LAST,
             id ASC
    LIMIT ${limit}
  `;

  return rows.map(row => ({
    id: row.id,
    channelId: row.channel_id,
    discordMessageId: row.discord_message_id,
    messageMetadata: row.message_metadata,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
  }));
}
