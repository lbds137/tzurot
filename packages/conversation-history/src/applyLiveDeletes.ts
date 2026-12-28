/**
 * Apply live Discord MESSAGE_DELETE / MESSAGE_DELETE_BULK events immediately.
 *
 * Every unknown defers: a partially deleted multi-chunk row records its known
 * deleted ids in `messageMetadata.deletedMessageIds` under `lockHistoryRows`
 * and stays live until all needed ids are gone; a user row requires absence
 * evidence covering the message and its PluralKit repost window before
 * `judgeMissingUserRows` decides whether to forget it. Opportunistic sync
 * remains the backstop for anything deferred or missed.
 *
 * Ids the live-row lookup did not return — which includes ids whose row fell
 * past the row cap — are returned as `unmatched` and also have their stored
 * quotes cleared across history, memories, and pending memories; clearing
 * their quotes is still right because those messages were deleted too. A
 * PluralKit original counts too, on purpose and with no lookup, because a
 * quote kept under the original id would not be cleared when the copy is
 * deleted later.
 *
 * Pinned in `applyLiveDeletes.test.ts` and `applyLiveDeletes.component.test.ts`.
 */

import { isValidDiscordId } from '@tzurot/common-types/constants/discord';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { clearUnstoredQuotes } from './clearUnstoredQuotes.js';
import { forgetDeletedMessages } from './forgetDeletedMessages.js';
import { lockHistoryRows } from './lockHistoryRows.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import { mergeMessageMetadata } from './messageMetadataMerge.js';
import { isMovedUserRow } from './movedUserRow.js';
import { judgeMissingUserRows, type RateLimitState, type SettledCopies } from './proxyReposts.js';

const logger = createLogger('apply-live-deletes');

export interface LiveDeleteEvidenceMessage {
  discordMessageId: string;
  foreignWebhook?: { applicationId?: string };
}

export interface LiveDeleteEvidence {
  observedBefore: string;
  complete: boolean;
  messages: readonly LiveDeleteEvidenceMessage[];
}

export interface ApplyLiveDeletesInput {
  channelId: string;
  deletedMessageIds: readonly string[];
  evidence?: LiveDeleteEvidence;
}

export interface ApplyLiveDeletesDeps {
  prisma: PrismaClient;
  lookup: ProxyMessageLookup;
  settled: SettledCopies;
  rateLimit?: RateLimitState;
  editHooks?: ConversationSyncEditHooks;
}

export interface ApplyLiveDeletesResult {
  forgotten: number;
  needsEvidence: string[];
  deferred: string[];
  unmatched: string[];
}

interface ReadyRow {
  id: string;
  role: string;
  needed: string[];
  incomingNeeded: string[];
}

function addAll(target: Set<string>, items: readonly string[]): void {
  for (const item of items) {
    target.add(item);
  }
}

/**
 * The Discord ids whose deletion is required before `row` is considered gone.
 * A user row moved to a PluralKit copy depends only on the copy's id (index 0);
 * other rows require every non-empty id they hold.
 */
function neededIdsForRow(row: { role: string; discordMessageId: string[] }): string[] {
  if (isMovedUserRow(row)) {
    return [row.discordMessageId[0]];
  }
  return [...new Set(row.discordMessageId.filter(id => id.length > 0))];
}

/** Valid snowflakes already recorded in `messageMetadata.deletedMessageIds` that this row needs. */
function readRecordedDeletedIds(metadata: unknown, neededSet: ReadonlySet<string>): string[] {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
    return [];
  }
  const raw = (metadata as Record<string, unknown>).deletedMessageIds;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (entry): entry is string =>
      typeof entry === 'string' && isValidDiscordId(entry) && neededSet.has(entry)
  );
}

/** Newest valid Discord snowflake in `ids`, or null when none is valid. */
function newestValidId(ids: readonly string[]): bigint | null {
  let newest: bigint | null = null;
  for (const id of ids) {
    if (isValidDiscordId(id)) {
      const value = BigInt(id);
      if (newest === null || value > newest) {
        newest = value;
      }
    }
  }
  return newest;
}

/** Oldest Discord snowflake in an evidence page, or null when the page is empty. */
function findOldestPageId(messages: readonly LiveDeleteEvidenceMessage[]): bigint | null {
  let oldest: bigint | null = null;
  for (const message of messages) {
    const value = BigInt(message.discordMessageId);
    if (oldest === null || value < oldest) {
      oldest = value;
    }
  }
  return oldest;
}

interface MatchedHistoryRow {
  id: string;
  role: string;
  discordMessageId: string[];
  messageMetadata: unknown;
}

interface LockedPartialRow extends MatchedHistoryRow {
  deletedAt: Date | null;
}

type RowClassification =
  | { kind: 'unrelated'; deferredIds: string[] }
  | { kind: 'ready'; row: ReadyRow }
  | { kind: 'partial'; union: string[]; incomingNeeded: string[] };

function classifyRow(row: MatchedHistoryRow, requestIdSet: ReadonlySet<string>): RowClassification {
  const needed = neededIdsForRow(row);
  const incomingNeeded = needed.filter(id => requestIdSet.has(id));
  if (incomingNeeded.length === 0) {
    return {
      kind: 'unrelated',
      deferredIds: row.discordMessageId.filter(id => requestIdSet.has(id)),
    };
  }
  const existingSet = new Set(readRecordedDeletedIds(row.messageMetadata, new Set(needed)));
  const union = needed.filter(id => existingSet.has(id) || requestIdSet.has(id));
  if (union.length === needed.length) {
    return { kind: 'ready', row: { id: row.id, role: row.role, needed, incomingNeeded } };
  }
  return { kind: 'partial', union, incomingNeeded };
}

type PartialRowOutcome =
  { kind: 'promoted'; row: ReadyRow } | { kind: 'deferred'; ids: string[] } | null;

/** Process one locked partial-chunk row inside the transaction. */
async function processLockedPartialRow(
  tx: Parameters<typeof lockHistoryRows>[0] & Parameters<typeof mergeMessageMetadata>[0],
  row: LockedPartialRow,
  requestIdSet: ReadonlySet<string>
): Promise<PartialRowOutcome> {
  if (row.deletedAt !== null) {
    return null;
  }
  const classification = classifyRow(row, requestIdSet);
  if (classification.kind === 'unrelated') {
    return { kind: 'deferred', ids: classification.deferredIds };
  }
  if (classification.kind === 'ready') {
    return { kind: 'promoted', row: classification.row };
  }
  const status = await mergeMessageMetadata(
    tx,
    row.id,
    { deletedMessageIds: classification.union },
    { operation: 'live-delete-partial-chunk' }
  );
  if (status === 'failed') {
    throw new Error(`Failed to merge deletedMessageIds for history row ${row.id}`);
  }
  return { kind: 'deferred', ids: classification.incomingNeeded };
}

/**
 * Record partial-chunk deletes under row locks in one transaction. Any row
 * whose union now covers all of its needed ids (e.g. from a concurrent chunk
 * delete) is promoted into the returned ready-to-forget list instead of writing
 * partial metadata.
 */
async function recordPartialChunkDeletes(
  prisma: PrismaClient,
  candidateIds: readonly string[],
  requestIdSet: ReadonlySet<string>,
  deferredSet: Set<string>
): Promise<ReadyRow[]> {
  const promoted: ReadyRow[] = [];
  const partialDeferred: string[] = [];

  await prisma.$transaction(async tx => {
    const uniqueIds = [...new Set(candidateIds)].sort((a, b) => a.localeCompare(b));
    await lockHistoryRows(tx, uniqueIds);
    const freshRows = await tx.conversationHistory.findMany({
      where: { id: { in: uniqueIds } },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: uniqueIds.length,
    });

    for (const row of freshRows) {
      const outcome = await processLockedPartialRow(tx, row, requestIdSet);
      if (outcome === null) {
        continue;
      }
      if (outcome.kind === 'promoted') {
        promoted.push(outcome.row);
      } else {
        partialDeferred.push(...outcome.ids);
      }
    }
  }, mainPoolTransactionOptions());

  addAll(deferredSet, partialDeferred);
  return promoted;
}

/** Forget history rows in bounded batches, letting pre-commit errors propagate. */
async function forgetInBatches(
  prisma: PrismaClient,
  rowIds: readonly string[],
  batchSize: number,
  editHooks?: ConversationSyncEditHooks
): Promise<number> {
  let forgotten = 0;
  for (let i = 0; i < rowIds.length; i += batchSize) {
    const batch = rowIds.slice(i, i + batchSize);
    forgotten += await forgetDeletedMessages(prisma, batch, [], editHooks);
  }
  return forgotten;
}

/** Judge ready user rows against optional absence evidence and forget confirmed deletions. */
async function handleReadyUserRows(
  deps: ApplyLiveDeletesDeps,
  input: ApplyLiveDeletesInput,
  userRows: readonly ReadyRow[],
  needsEvidenceSet: Set<string>,
  deferredSet: Set<string>
): Promise<number> {
  const { evidence } = input;
  if (evidence === undefined) {
    for (const row of userRows) {
      addAll(needsEvidenceSet, row.incomingNeeded);
    }
    return 0;
  }

  const pageIdSet = new Set(evidence.messages.map(m => m.discordMessageId));
  const observedBeforeBigInt = BigInt(evidence.observedBefore);
  const oldestPageId = findOldestPageId(evidence.messages);

  const eligible: ReadyRow[] = [];
  for (const row of userRows) {
    const newest = newestValidId(row.needed);
    const stillOnDiscord = row.needed.some(id => pageIdSet.has(id));
    const outOfWindow =
      newest === null ||
      stillOnDiscord ||
      newest >= observedBeforeBigInt ||
      (!evidence.complete && (oldestPageId === null || newest < oldestPageId));
    if (outOfWindow) {
      addAll(deferredSet, row.incomingNeeded);
    } else {
      eligible.push(row);
    }
  }

  if (eligible.length === 0) {
    return 0;
  }

  const rowById = new Map(eligible.map(row => [row.id, row]));
  const verdicts = await judgeMissingUserRows({
    prisma: deps.prisma,
    lookup: deps.lookup,
    settled: deps.settled,
    ...(deps.rateLimit !== undefined && { rateLimit: deps.rateLimit }),
    channelId: input.channelId,
    rows: eligible.map(row => ({ id: row.id, discordMessageId: row.needed })),
    observedMessages: evidence.messages.map(message => ({
      id: message.discordMessageId,
      ...(message.foreignWebhook !== undefined && { foreignWebhook: message.foreignWebhook }),
    })),
    upperBound: observedBeforeBigInt - 1n,
    now: Date.now(),
  });

  for (const id of [...verdicts.deferred, ...verdicts.kept]) {
    const row = rowById.get(id);
    if (row !== undefined) {
      addAll(deferredSet, row.incomingNeeded);
    }
  }

  // User rows do not run reply-memory sibling scans, so MAX_MESSAGE_BATCH applies rather than MAX_REPLY_FORGETS_PER_PASS.
  return forgetInBatches(deps.prisma, verdicts.gone, SYNC_LIMITS.MAX_MESSAGE_BATCH, deps.editHooks);
}

function findUnmatchedIds(ids: readonly string[], rows: readonly MatchedHistoryRow[]): string[] {
  const matchedIds = new Set<string>();
  for (const row of rows) {
    addAll(matchedIds, row.discordMessageId);
  }
  return ids.filter(id => !matchedIds.has(id));
}

function classifyMatchedRows(
  rows: readonly MatchedHistoryRow[],
  requestIdSet: ReadonlySet<string>,
  deferredSet: Set<string>
): { readyRows: ReadyRow[]; partialCandidateIds: string[] } {
  const readyRows: ReadyRow[] = [];
  const partialCandidateIds: string[] = [];

  for (const row of rows) {
    const classification = classifyRow(row, requestIdSet);
    switch (classification.kind) {
      case 'unrelated':
        addAll(deferredSet, classification.deferredIds);
        break;
      case 'ready':
        readyRows.push(classification.row);
        break;
      case 'partial':
        partialCandidateIds.push(row.id);
        break;
    }
  }
  return { readyRows, partialCandidateIds };
}

/**
 * Apply live Discord delete events for one channel across all characters and
 * personas. Pre-commit errors propagate to the caller rather than being
 * swallowed.
 */
export async function applyLiveDeletes(
  deps: ApplyLiveDeletesDeps,
  input: ApplyLiveDeletesInput
): Promise<ApplyLiveDeletesResult> {
  const ids = [...new Set(input.deletedMessageIds)];
  if (ids.length === 0) {
    return { forgotten: 0, needsEvidence: [], deferred: [], unmatched: [] };
  }

  const rows = await deps.prisma.conversationHistory.findMany({
    where: {
      channelId: input.channelId,
      deletedAt: null,
      discordMessageId: { hasSome: ids },
    },
    select: {
      id: true,
      role: true,
      discordMessageId: true,
      messageMetadata: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
  });

  if (rows.length === SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP) {
    logger.warn(
      {
        channelId: input.channelId,
        requestedCount: ids.length,
        cap: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
      },
      'Live delete lookup hit row cap; remaining rows deferred to sync'
    );
  }

  const requestIdSet = new Set(ids);
  const unmatched = findUnmatchedIds(ids, rows);
  const needsEvidenceSet = new Set<string>();
  const deferredSet = new Set<string>();
  const { readyRows, partialCandidateIds } = classifyMatchedRows(rows, requestIdSet, deferredSet);

  if (partialCandidateIds.length > 0) {
    const promoted = await recordPartialChunkDeletes(
      deps.prisma,
      partialCandidateIds,
      requestIdSet,
      deferredSet
    );
    readyRows.push(...promoted);
  }

  const assistantIds = readyRows
    .filter(row => row.role !== (MessageRole.User as string))
    .map(row => row.id);
  const userRows = readyRows.filter(row => row.role === (MessageRole.User as string));

  const forgotten =
    (await forgetInBatches(
      deps.prisma,
      assistantIds,
      SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS,
      deps.editHooks
    )) + (await handleReadyUserRows(deps, input, userRows, needsEvidenceSet, deferredSet));

  // An error here fails the whole report on purpose so the bot's retry of the
  // report repeats this step; the cost is that a report failing every attempt
  // also loses its `needsEvidence` and `unmatched`. Opportunistic sync is the
  // backstop for stored rows.
  await clearUnstoredQuotes(deps.prisma, unmatched, deps.editHooks);

  const needsEvidence = ids.filter(id => needsEvidenceSet.has(id));
  const deferred = ids.filter(id => deferredSet.has(id));

  if (forgotten > 0 || needsEvidence.length > 0 || deferred.length > 0) {
    logger.info(
      {
        channelId: input.channelId,
        requestedCount: ids.length,
        forgotten,
        needsEvidenceCount: needsEvidence.length,
        deferredCount: deferred.length,
        unmatchedCount: unmatched.length,
      },
      'Applied live Discord deletes'
    );
  }

  return { forgotten, needsEvidence, deferred, unmatched };
}
