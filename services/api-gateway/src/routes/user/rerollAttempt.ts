/**
 * What the reroll routes share about one attempt: the history row's metadata
 * (stored turn mode and kind, abort tombstones), the row lock that serializes a
 * commit against an abort, and the abort transaction itself.
 *
 * Commit and abort each lock the OLD row (`SELECT … FOR UPDATE`) before they
 * decide anything. Whichever gets the lock first wins: a commit that lands
 * first makes the abort report `committed` and remove nothing; an abort that
 * lands first leaves a tombstone (the attempt id in the old row's
 * `messageMetadata.abortedRerollAttempts`) that the commit refuses on. The
 * tombstone, not memory existence, is the signal: an incognito attempt has no
 * memories to look for.
 */

import type { Prisma } from '@tzurot/common-types/services/prisma';
import { MessageRole } from '@tzurot/common-types/constants/message';
import {
  ABORTED_REROLL_ATTEMPTS_KEPT,
  incognitoKindSchema,
  type IncognitoKind,
  type TurnMode,
} from '@tzurot/common-types/types/schemas/message';
import {
  leavesNoTrace,
  resolveStoredTurnMode,
  stricterTurnMode,
} from '@tzurot/common-types/utils/storedTurnMode';
import { generateRerolledConversationHistoryUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { mergeMessageMetadata, propagateDeletionToFacts } from '@tzurot/conversation-history';
import type { RouteDeps } from '../routeDeps.js';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { sha256Hex } from '@tzurot/common-types/utils/sha256Hex';
import {
  liveSuccessorMemory,
  readAttemptMemory,
  readSuccessorCandidates,
} from './rerollJobResult.js';

const TOMBSTONE_KEY = 'abortedRerollAttempts';

/** Most personas of one owner the abort's pending-row delete is limited to. */
const OWNED_PERSONA_LOOKUP_CAP = 5000;

/** A row's `messageMetadata` as a plain object (empty when absent or not an object). */
export function metadataRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

/** Whether the stored turn mode (see `resolveStoredTurnMode`) leaves no trace. */
export function storedIncognito(row: { messageMetadata: unknown }): boolean {
  return leavesNoTrace(row.messageMetadata);
}

/**
 * The stored anonymity kind. A row without `turnMode` gives its stored kind, or
 * undefined for a legacy row or an unrecognised value. A row with `turnMode`
 * derives it from the resolved mode, so it agrees with `storedIncognito`.
 */
export function storedIncognitoKind(row: { messageMetadata: unknown }): IncognitoKind | undefined {
  const metadata = metadataRecord(row.messageMetadata);
  if (metadata.turnMode === undefined) {
    const parsed = incognitoKindSchema.safeParse(metadata.incognitoKind);
    return parsed.success ? parsed.data : undefined;
  }
  const mode = resolveStoredTurnMode(metadata);
  if (mode === null || mode.leavesTrace) {
    return undefined;
  }
  return mode.knowsYou ? 'session' : 'summon';
}

/** The mode fields the new row records. */
export interface CommittedMode {
  incognito: boolean;
  incognitoKind: IncognitoKind | undefined;
  turnMode: TurnMode | undefined;
}

/**
 * The new row's mode: the stricter of every opinion present (the old row's
 * resolved mode, the body's `turnMode`, and what the body's `incognito` and kind
 * imply). `oldMetadata` must be the row as read under the lock. `turnMode` is
 * returned only when the row or the body carried one: the old marks alone cannot
 * say whether the past was used. The kind is returned only for an incognito
 * reply whose row or body gave a kind or a `turnMode`.
 */
export function committedMode(
  oldMetadata: unknown,
  body: { incognito?: boolean; incognitoKind?: IncognitoKind; turnMode?: TurnMode }
): CommittedMode {
  const old = metadataRecord(oldMetadata);
  const opinions = [
    resolveStoredTurnMode(oldMetadata),
    body.turnMode ?? null,
    body.incognito === undefined
      ? null
      : resolveStoredTurnMode({
          incognito: body.incognito,
          incognitoKind: body.incognitoKind,
        }),
  ].filter(opinion => opinion !== null);
  const mode = opinions.length === 0 ? null : opinions.reduce(stricterTurnMode);
  const carriedTurnMode = old.turnMode !== undefined || body.turnMode !== undefined;
  const gaveKind =
    carriedTurnMode ||
    body.incognitoKind !== undefined ||
    incognitoKindSchema.safeParse(old.incognitoKind).success;
  const incognito = mode !== null && !mode.leavesTrace;
  return {
    incognito,
    incognitoKind: incognito && gaveKind ? (mode.knowsYou ? 'session' : 'summon') : undefined,
    turnMode: carriedTurnMode ? (mode ?? undefined) : undefined,
  };
}

/**
 * The new row's metadata: the old row's keys (minus its abort tombstones, which
 * name attempts against THAT row) with an explicit `incognito` boolean, so a
 * non-incognito reply never reads back as a legacy row. The kind is written only
 * for an incognito reply. An omitted `turnMode` leaves the old row's key as is.
 */
export function committedRowMetadata(
  oldMetadata: unknown,
  incognito: boolean,
  kind: IncognitoKind | undefined,
  turnMode?: TurnMode
): Prisma.InputJsonObject {
  const {
    [TOMBSTONE_KEY]: _tombstones,
    incognitoKind: _oldKind,
    ...kept
  } = metadataRecord(oldMetadata);
  return {
    ...kept,
    incognito,
    ...(incognito && kind !== undefined ? { incognitoKind: kind } : {}),
    ...(turnMode !== undefined ? { turnMode } : {}),
  };
}

function tombstones(metadata: unknown): string[] {
  const list = metadataRecord(metadata)[TOMBSTONE_KEY];
  return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : [];
}

export function isTombstoned(metadata: unknown, attemptId: string): boolean {
  return tombstones(metadata).includes(attemptId);
}

/** The tombstone list with `attemptId` appended (newest last, bounded). */
export function nextTombstones(metadata: unknown, attemptId: string): string[] {
  const known = tombstones(metadata);
  const next = known.includes(attemptId) ? known : [...known, attemptId];
  return next.slice(-ABORTED_REROLL_ATTEMPTS_KEPT);
}

type Tx = Prisma.TransactionClient;

/** Lock the history row for the rest of the transaction; commit and abort queue behind each other here. */
export async function lockHistoryRow(tx: Tx, rowId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM conversation_history WHERE id = ${rowId}::uuid FOR UPDATE`;
}

/** The new row id when this attempt's commit already landed (its deterministic row is live), else null. */
export async function findCommittedAttempt(
  db: Pick<Tx, 'conversationHistory'>,
  rowId: string,
  attemptId: string,
  ownerScope: Prisma.ConversationHistoryWhereInput
): Promise<string | null> {
  const newId = generateRerolledConversationHistoryUuid(rowId, attemptId);
  const landed = await db.conversationHistory.findFirst({
    where: { id: newId, role: MessageRole.Assistant, deletedAt: null, ...ownerScope },
    select: { id: true },
  });
  return landed === null ? null : newId;
}

/** The `$transaction` options the reroll transactions share, resolved once at load like the pool. */
export const REROLL_TRANSACTION_OPTIONS = mainPoolTransactionOptions();

/** Interactive-transaction timeout for the reroll commit and abort (see `mainPoolTransactionOptions`). */
export const REROLL_TRANSACTION_TIMEOUT_MS = REROLL_TRANSACTION_OPTIONS.timeout;

export interface AbortOutcome {
  committed: boolean;
  removedMemories: number;
  oldRowLive: boolean;
  oldRowContentDigest: string | null;
}

export interface AbortArgs {
  prisma: RouteDeps['prisma'];
  rowId: string;
  attemptId: string;
  /** The generation job whose stored result lists the attempt's memories. */
  jobId: string;
  ownerScope: Prisma.ConversationHistoryWhereInput;
  /** The old row's persona, personality and the persona's owner (the requesting user). */
  row: { personaId: string; personalityId: string; ownerId: string };
  newMemoryIds: string[];
  newPendingIds: string[];
  keepMemoryIds: string[];
}

/**
 * Abort an attempt under the row lock. When the commit already landed nothing is
 * removed. Otherwise the attempt is tombstoned and its memories removed:
 * exactly the reported ids outside the keep set, constrained to the requesting
 * user and personality (a sibling persona's memory the worker wrote for a
 * coalesced reply is cleaned too), unlocked only.
 *
 * The row's other job results are read BEFORE the lock (an unindexed JSON-path
 * scan whose fields never change once written; a commit waiting on this lock
 * would otherwise sit behind it). Only the lookup of which successor row is
 * live runs under the lock. The read happens on every abort, though only a
 * late one uses it, because the lock is what says whether the abort is late.
 */
export async function abortRerollAttempt(args: AbortArgs): Promise<AbortOutcome> {
  const { prisma, rowId, attemptId, ownerScope, row } = args;
  const successorCandidates = await readSuccessorCandidates(prisma, { rowId, attemptId });
  const result = await prisma.$transaction(async tx => {
    await lockHistoryRow(tx, rowId);
    if ((await findCommittedAttempt(tx, rowId, attemptId, ownerScope)) !== null) {
      // The commit soft-deleted the old row.
      return { committed: true, removedMemories: 0, oldRowLive: false, oldRowContentDigest: null };
    }
    const current = await tx.conversationHistory.findUnique({
      where: { id: rowId },
      select: { messageMetadata: true, content: true, deletedAt: true },
    });
    const oldRowLive = current?.deletedAt === null;
    // Merged server-side (the only sanctioned write of an existing row's
    // metadata); the row lock held here keeps the list read above current.
    const tombstoned = await mergeMessageMetadata(
      tx,
      rowId,
      { abortedRerollAttempts: nextTombstones(current?.messageMetadata, attemptId) },
      { operation: 'reroll-abort-tombstone' }
    );
    if (tombstoned !== 'updated') {
      throw new Error('Reroll abort could not record its tombstone');
    }
    const keep = new Set(args.keepMemoryIds);
    const keepPending = new Set<string>();
    if (!oldRowLive) {
      // A late abort: the row was replaced by another attempt's commit. Ids are
      // content-addressed, so this attempt may list a memory that attempt owns.
      const owned = await liveSuccessorMemory(tx, successorCandidates);
      owned.memoryIds.forEach(id => keep.add(id));
      owned.pendingIds.forEach(id => keepPending.add(id));
    }
    const recorded = await readAttemptMemory(tx, { jobId: args.jobId, rowId, attemptId });
    // A matching job result names every memory the attempt wrote (or a retry of
    // a listed pending row would write), whatever persona (a coalesced reply
    // writes other users' memories), so only the personality and the lock bound
    // the delete. Without one, the caller's ids are limited to the requesting
    // user's personas.
    const memoryIds = (recorded?.memoryIds ?? args.newMemoryIds).filter(id => !keep.has(id));
    const pendingIds = (recorded?.pendingIds ?? args.newPendingIds).filter(
      id => !keepPending.has(id)
    );
    // `PendingMemory` has no persona relation, so the owner limit is by id list.
    const ownerPersonaIds =
      recorded === null
        ? (
            await tx.persona.findMany({
              where: { ownerId: row.ownerId },
              select: { id: true },
              orderBy: { id: 'asc' },
              take: OWNED_PERSONA_LOOKUP_CAP,
            })
          ).map(persona => persona.id)
        : null;
    // Must precede the memory update: the retry inserts only while its pending
    // row exists.
    // eslint-disable-next-line @tzurot/no-direct-memory-retire -- not moved to retireMemories yet (TASK-1869)
    await tx.pendingMemory.deleteMany({
      where: {
        id: { in: pendingIds },
        ...(ownerPersonaIds !== null ? { personaId: { in: ownerPersonaIds } } : {}),
        personalityId: row.personalityId,
      },
    });
    // eslint-disable-next-line @tzurot/no-direct-memory-retire -- not moved to retireMemories yet (TASK-1869)
    const removed = await tx.memory.updateMany({
      where: {
        id: { in: memoryIds },
        personalityId: row.personalityId,
        ...(recorded === null ? { persona: { ownerId: row.ownerId } } : {}),
        isLocked: false,
      },
      data: { visibility: 'deleted' },
    });
    return {
      committed: false,
      removedMemories: removed.count,
      oldRowLive,
      oldRowContentDigest: oldRowLive && current !== null ? sha256Hex(current.content) : null,
    };
  }, REROLL_TRANSACTION_OPTIONS);
  if (result.removedMemories > 0) {
    await propagateDeletionToFacts(prisma);
  }
  return result;
}
