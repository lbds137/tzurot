/**
 * Soft-delete the rows a sync found deleted in Discord, forgetting the
 * memories that go with them: a deleted user message's linked memory and waiting
 * pending rows, and a deleted character reply's own unpinned memory. The pinned tests are in
 * `forgetDeletedMessages.test.ts` and `forgetDeletedMessages.component.test.ts`.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  cutQuotesFromMemories,
  type DeletedQuote,
  type QuoteCutResult,
  type QuotingRowScope,
} from './cutQuotedTextFromMemories.js';
import { planDeletedReplyMemories, type DeletedReplyMemoryPlan } from './deletedReplyMemories.js';
import { markDigestsPending } from './digestPending.js';
import { lockHistoryRows } from './lockHistoryRows.js';
import { propagateDeletionToFacts, warnLockedRetained } from './memoryDeletionPropagation.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';
import { findRowsQuoting, removeStoredQuotes } from './messageMetadataMerge.js';
import { keepPinnedGroups, pinnedChunkGroups } from './pinnedChunkGroups.js';
import {
  deletePendings,
  deletePendingsOfMessages,
  pendingsLeft,
  retireMemories,
  type PendingsSettled,
} from './retireMemories.js';

const logger = createLogger('forget-deleted-messages');

interface DeletedRow {
  id: string;
  role: string;
  content: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  createdAt: Date;
  discordMessageId: string[];
}

interface DeletionPlan {
  /** Rows soft-deleted this pass. */
  rows: DeletedRow[];
  /** Replies past the per-pass cap, left live for a later sync. */
  overflow: number;
  /** Replies deleted without judging their memory. */
  unobservedKept: number;
  replies: PlannedReply[];
}

interface PlannedReply {
  row: DeletedRow;
  memory: DeletedReplyMemoryPlan;
}

/** Which rows go this pass, and what each forgotten reply takes with it. Read-only. */
async function planDeletion(
  prisma: PrismaClient,
  found: DeletedRow[],
  straddlingIds: string[]
): Promise<DeletionPlan> {
  const assistant = found.filter(row => row.role === (MessageRole.Assistant as string));
  // Straddling replies use up places too: they go this pass, only unjudged.
  const overflow = new Set(assistant.slice(SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS).map(r => r.id));
  const straddling = new Set(straddlingIds);
  const judged = assistant.filter(row => !overflow.has(row.id));

  // Overflow and straddling replies are left out so they count as live twins.
  const judgedForMemory = judged.filter(row => !straddling.has(row.id));
  const alsoForgottenIds = judgedForMemory.map(row => row.id);
  // Sequential on purpose: the sync request runs before a reply is generated.
  const replies: PlannedReply[] = [];
  for (const row of judgedForMemory) {
    replies.push({ row, memory: await planDeletedReplyMemories(prisma, row, alsoForgottenIds) });
  }
  return {
    rows: found.filter(row => !overflow.has(row.id)),
    overflow: overflow.size,
    unobservedKept: judged.filter(row => straddling.has(row.id)).length,
    replies,
  };
}

/** The distinct persona and personality pairs of these rows. */
function distinctPairs(rows: DeletedRow[]): { personaId: string; personalityId: string }[] {
  const pairs = new Map(
    rows.map(({ personaId, personalityId }) => [
      `${personaId}:${personalityId}`,
      { personaId, personalityId },
    ])
  );
  return [...pairs.values()];
}

/** Mark the digests these rows may have produced. */
async function markAll(prisma: PrismaClient, rows: DeletedRow[]): Promise<void> {
  for (const pair of distinctPairs(rows)) {
    await markDigestsPending(prisma, pair);
  }
}

/**
 * What a reply whose pending row was just deleted kept. What the first plan left
 * as ambiguous is still left; and a reread that finds nothing is no miss, since
 * the reply's pending row was found.
 */
function keptAfterReplan(
  first: DeletedReplyMemoryPlan['kept'],
  replanned: DeletedReplyMemoryPlan['kept']
): DeletedReplyMemoryPlan['kept'] {
  if (first === 'ambiguous') {
    return first;
  }
  return replanned === 'unmatched' ? 'none' : replanned;
}

/**
 * A first plan's sibling ids plus the reread's: the reread no longer sees the
 * sibling pending rows just deleted.
 */
function carriedSiblingIds(
  first: DeletedReplyMemoryPlan,
  replanned: DeletedReplyMemoryPlan
): Pick<DeletedReplyMemoryPlan, 'siblingIds'> {
  return { siblingIds: [...(first.siblingIds ?? []), ...(replanned.siblingIds ?? [])] };
}

/**
 * How many distinct planned ids were found only for the other messages a reply
 * answered. One reply's own memory can be another's sibling in the same pass, so
 * an id that is primary for any reply is not counted.
 */
function countSiblings(replies: DeletedReplyMemoryPlan[]): number {
  const primary = new Set<string>();
  const sibling = new Set<string>();
  for (const reply of replies) {
    const found = new Set(reply.siblingIds);
    for (const id of [...reply.memoryIds, ...reply.chunkGroupIds, ...reply.pendingIds]) {
      (found.has(id) ? sibling : primary).add(id);
    }
  }
  return [...sibling].filter(id => !primary.has(id)).length;
}

/** The ids without repeats: replies in one pass can plan the same row. */
function distinct(ids: string[]): string[] {
  return [...new Set(ids)];
}

/** Earliest `createdAt` among `rows`, or null when empty. */
function oldestCreatedAt(rows: DeletedRow[]): Date | null {
  if (rows.length === 0) {
    return null;
  }
  let oldest = rows[0].createdAt.getTime();
  for (const row of rows) {
    const time = row.createdAt.getTime();
    if (time < oldest) {
      oldest = time;
    }
  }
  return new Date(oldest);
}

/**
 * Delete the planned pending rows, then read again what each of those replies
 * owns: a retry may have stored its memory since the plan was read. A reply with
 * no pending row keeps its plan. A pending row the reread finds is deleted too.
 * Returns the final plans, in order, and the settled proof for the memory step.
 */
async function deletePendingsAndReplan(
  tx: Prisma.TransactionClient,
  replies: PlannedReply[]
): Promise<{ plans: DeletedReplyMemoryPlan[]; settled: PendingsSettled }> {
  const pendingIds = replies.flatMap(({ memory }) => memory.pendingIds);
  // Only witnesses the order: its count and reason are the last delete's, not totals.
  let settled = pendingsLeft('no planned reply had one');
  if (pendingIds.length > 0) {
    settled = await deletePendings(tx, { id: { in: pendingIds } });
  }
  const alsoForgottenIds = replies.map(({ row }) => row.id);
  const final: DeletedReplyMemoryPlan[] = [];
  for (const { row, memory } of replies) {
    if (memory.pendingIds.length === 0) {
      final.push(memory);
      continue;
    }
    const replanned = await planDeletedReplyMemories(tx, row, alsoForgottenIds);
    // One enqueued since the first plan would store the memory after this pass.
    if (replanned.pendingIds.length > 0) {
      settled = await deletePendings(tx, { id: { in: replanned.pendingIds } });
    }
    final.push({
      ...replanned,
      pendingIds: [...memory.pendingIds, ...replanned.pendingIds],
      ...carriedSiblingIds(memory, replanned),
      kept: keptAfterReplan(memory.kept, replanned.kept),
    });
  }
  return { plans: final, settled };
}

/**
 * Delete the pending rows that wait on the deleted USER messages, within each
 * row's own character and persona, so a retry stores no memory of a message that
 * is gone. Returns the last delete's proof, or `settled` when no user row has an id.
 */
async function deleteUserPendings(
  tx: Prisma.TransactionClient,
  settled: PendingsSettled,
  rows: DeletedRow[]
): Promise<PendingsSettled> {
  const userRows = rows.filter(row => row.role === (MessageRole.User as string));
  let last = settled;
  for (const { personaId, personalityId } of distinctPairs(userRows)) {
    const messageIds = userRows
      .filter(row => row.personaId === personaId && row.personalityId === personalityId)
      .flatMap(row => row.discordMessageId)
      .filter(id => id.length > 0);
    if (messageIds.length > 0) {
      last = await deletePendingsOfMessages(tx, { messageIds, personalityId, personaId });
    }
  }
  return last;
}

/**
 * Soft-delete the planned memories and those of the deleted messages. Returns how
 * many changed. `settled` is the pending steps' proof: it must come from
 * `deletePendingsAndReplan` and `deleteUserPendings` in this same transaction.
 */
async function deleteMemories(
  tx: Prisma.TransactionClient,
  settled: PendingsSettled,
  replies: DeletedReplyMemoryPlan[],
  discordIds: string[]
): Promise<number> {
  const memoryIds = replies.flatMap(reply => reply.memoryIds);
  const chunkGroupIds = replies.flatMap(reply => reply.chunkGroupIds);
  // A pin may land after the plan was read, so both memory writes re-assert it:
  // on the row itself, and on every chunk of a group holding a pinned one.
  const keepPinned = keepPinnedGroups(await pinnedChunkGroups(tx, chunkGroupIds, discordIds));
  let changed = 0;
  if (memoryIds.length > 0 || chunkGroupIds.length > 0) {
    changed += await retireMemories(tx, settled, {
      AND: [
        { OR: [{ id: { in: memoryIds } }, { chunkGroupId: { in: chunkGroupIds } }] },
        keepPinned,
      ],
      visibility: 'normal',
    });
  }
  if (discordIds.length > 0) {
    changed += await retireMemories(tx, settled, {
      messageIds: { hasSome: discordIds },
      AND: [keepPinned],
      visibility: 'normal',
    });
  }
  return changed;
}

interface CommittedDeletion {
  /** History rows soft-deleted. */
  deleted: number;
  /** Memory rows the two writes changed. */
  memoriesForgotten: number;
  /** History rows whose stored quotes of the deleted messages were removed. */
  quotesRemoved: number;
  /** Surviving quoting rows' scopes and Discord ids, for cutting memory quote blocks. */
  quotingRows: QuotingRowScope[];
  /** What each judged reply took with it, as planned in the transaction. */
  replies: DeletedReplyMemoryPlan[];
}

/**
 * The one transaction: finds rows quoting the deleted messages, locks the union
 * of planned and quoting history rows once in id order (matching the reroll
 * commit), then retires pending rows, then memories, then soft-deletes the
 * planned history rows and strips stored quotes from the quoting rows. An error
 * undoes all.
 */
async function commitDeletion(
  prisma: PrismaClient,
  plan: DeletionPlan,
  discordIds: string[],
  loadQuotingRows: boolean
): Promise<CommittedDeletion> {
  return prisma.$transaction(async tx => {
    const plannedIds = plan.rows.map(row => row.id);
    const oldest = oldestCreatedAt(plan.rows);
    const quotingIds =
      oldest === null
        ? []
        : await findRowsQuoting(
            tx,
            discordIds,
            new Date(oldest.getTime() - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS)
          );
    await lockHistoryRows(tx, distinct([...plannedIds, ...quotingIds]));
    let quotingRows: QuotingRowScope[] = [];
    if (loadQuotingRows && quotingIds.length > 0) {
      const plannedSet = new Set(plannedIds);
      const survivingIds = quotingIds.filter(id => !plannedSet.has(id));
      if (survivingIds.length > 0) {
        const fetched = await tx.conversationHistory.findMany({
          where: { id: { in: survivingIds } },
          select: {
            channelId: true,
            personalityId: true,
            personaId: true,
            discordMessageId: true,
          },
          take: survivingIds.length,
        });
        quotingRows = fetched.map(row => ({
          channelId: row.channelId,
          personalityId: row.personalityId,
          personaId: row.personaId,
          discordMessageIds: row.discordMessageId,
        }));
      }
    }
    const { plans: replies, settled: repliesSettled } = await deletePendingsAndReplan(
      tx,
      plan.replies
    );
    const settled = await deleteUserPendings(tx, repliesSettled, plan.rows);
    const memoriesForgotten = await deleteMemories(tx, settled, replies, discordIds);
    const { count } = await tx.conversationHistory.updateMany({
      where: { id: { in: plannedIds }, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    const quotesRemoved = await removeStoredQuotes(tx, quotingIds, discordIds);
    return { deleted: count, memoriesForgotten, quotesRemoved, quotingRows, replies };
  }, mainPoolTransactionOptions());
}

const ZERO_QUOTE_CUT: QuoteCutResult = {
  memoriesCut: 0,
  pendingsCut: 0,
  lockedSkipped: 0,
  chunkedSkipped: 0,
};

interface FollowUpContext {
  readonly plan: DeletionPlan;
  readonly discordIds: string[];
  readonly memoriesChanged: boolean;
  readonly quotingRows: QuotingRowScope[];
  readonly deletedQuotes: DeletedQuote[];
  readonly hooks?: ConversationSyncEditHooks;
}

/** Everything after the commit: the deletion stands, so nothing here may throw. */
async function followUpDeletion(
  prisma: PrismaClient,
  context: FollowUpContext
): Promise<QuoteCutResult | null> {
  let quoteCut: QuoteCutResult | null = null;
  if (context.hooks !== undefined) {
    if (context.quotingRows.length > 0 && context.deletedQuotes.length > 0) {
      try {
        quoteCut = await cutQuotesFromMemories(
          prisma,
          { quotingRows: context.quotingRows, deletedQuotes: context.deletedQuotes },
          context.hooks
        );
      } catch (err) {
        logger.error({ err }, 'Failed to cut deleted quotes from memories (non-fatal)');
        quoteCut = ZERO_QUOTE_CUT;
      }
    } else {
      quoteCut = ZERO_QUOTE_CUT;
    }
  }
  if (context.memoriesChanged) {
    // Catches its own errors.
    await propagateDeletionToFacts(prisma);
  }
  try {
    await markAll(prisma, context.plan.rows);
  } catch (err) {
    logger.error({ err }, 'Failed to re-mark digests pending after a deletion (non-fatal)');
  }
  if (context.discordIds.length > 0) {
    try {
      await warnLockedRetained(prisma, context.discordIds);
    } catch (err) {
      logger.error({ err }, 'Failed to count pinned memories kept by a deletion (non-fatal)');
    }
  }
  return quoteCut;
}

/** Returns how many history rows were soft-deleted. Throws only before the commit. */
export async function forgetDeletedMessages(
  prisma: PrismaClient,
  messageIds: string[],
  straddlingIds: string[] = [],
  hooks?: ConversationSyncEditHooks
): Promise<number> {
  const startedAt = Date.now();
  const found = await prisma.conversationHistory.findMany({
    where: { id: { in: messageIds }, deletedAt: null },
    select: {
      id: true,
      role: true,
      content: true,
      channelId: true,
      personaId: true,
      personalityId: true,
      createdAt: true,
      discordMessageId: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: Math.min(messageIds.length, SYNC_LIMITS.MAX_MESSAGE_BATCH),
  });
  if (found.length === 0) {
    return 0;
  }

  const plan = await planDeletion(prisma, found, straddlingIds);
  const discordIds = plan.rows.flatMap(row => row.discordMessageId).filter(id => id.length > 0);
  const deletedQuotes: DeletedQuote[] = plan.rows.flatMap(row =>
    row.discordMessageId
      .filter(id => id.length > 0)
      .map(discordMessageId => ({ discordMessageId, content: row.content }))
  );
  await markAll(prisma, plan.rows);
  const { deleted, memoriesForgotten, quotesRemoved, quotingRows, replies } = await commitDeletion(
    prisma,
    plan,
    discordIds,
    hooks !== undefined
  );
  const quoteCut = await followUpDeletion(prisma, {
    plan,
    discordIds,
    memoriesChanged: memoriesForgotten > 0,
    quotingRows,
    deletedQuotes,
    hooks,
  });

  if (plan.overflow > 0) {
    logger.warn(
      { overflow: plan.overflow },
      'More deleted replies than one pass forgets; the rest stay live for the next sync'
    );
  }
  // `repliesForgotten`, `siblingsForgotten` and the three id lists are what was
  // PLANNED: a pin landing after the plan leaves a row, and `memoriesForgotten` is
  // what the writes changed.
  logger.info(
    {
      count: deleted,
      repliesForgotten: replies.filter(
        r => r.memoryIds.length + r.chunkGroupIds.length + r.pendingIds.length > 0
      ).length,
      pinnedKept: replies.filter(r => r.kept === 'pinned').length,
      ambiguousKept: replies.filter(r => r.kept === 'ambiguous').length,
      unmatchedKept: replies.filter(r => r.kept === 'unmatched').length,
      unobservedKept: plan.unobservedKept,
      memoriesForgotten,
      quotesRemoved,
      ...(quoteCut !== null && {
        quoteMemoriesCut: quoteCut.memoriesCut,
        quotePendingsCut: quoteCut.pendingsCut,
        quoteLockedSkipped: quoteCut.lockedSkipped,
        quoteChunkedSkipped: quoteCut.chunkedSkipped,
      }),
      siblingsForgotten: countSiblings(replies),
      memoryIds: distinct(replies.flatMap(r => r.memoryIds)),
      chunkGroupIds: distinct(replies.flatMap(r => r.chunkGroupIds)),
      pendingIds: distinct(replies.flatMap(r => r.pendingIds)),
      durationMs: Date.now() - startedAt,
    },
    `Soft deleted ${deleted} messages`
  );
  return deleted;
}
