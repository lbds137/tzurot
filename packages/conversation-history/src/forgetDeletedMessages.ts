/**
 * Soft-delete the rows a sync found deleted in Discord, forgetting the
 * memories that go with them: a deleted user message's linked memory, and a
 * deleted character reply's own unpinned memory. The pinned tests are in
 * `forgetDeletedMessages.test.ts` and `forgetDeletedMessages.component.test.ts`.
 */

import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { planDeletedReplyMemories, type DeletedReplyMemoryPlan } from './deletedReplyMemories.js';
import { markDigestsPending } from './digestPending.js';
import { propagateDeletionToFacts, warnLockedRetained } from './memoryDeletionPropagation.js';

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
  const overflow = new Set(assistant.slice(SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS).map(r => r.id));
  const straddling = new Set(straddlingIds);
  const judged = assistant.filter(row => !overflow.has(row.id));

  // Sequential on purpose: the sync request runs before a reply is generated.
  const replies: PlannedReply[] = [];
  for (const row of judged.filter(r => !straddling.has(r.id))) {
    replies.push({ row, memory: await planDeletedReplyMemories(prisma, row) });
  }
  return {
    rows: found.filter(row => !overflow.has(row.id)),
    overflow: overflow.size,
    unobservedKept: judged.filter(row => straddling.has(row.id)).length,
    replies,
  };
}

/** The distinct persona and personality pairs whose digest these rows may have produced. */
function digestPairs(rows: DeletedRow[]): { personaId: string; personalityId: string }[] {
  const pairs = new Map(
    rows.map(({ personaId, personalityId }) => [
      `${personaId}:${personalityId}`,
      { personaId, personalityId },
    ])
  );
  return [...pairs.values()];
}

async function markAll(prisma: PrismaClient, rows: DeletedRow[]): Promise<void> {
  for (const pair of digestPairs(rows)) {
    await markDigestsPending(prisma, pair);
  }
}

/** Pinned chunks read per page while looking for the groups a pin protects. */
const PINNED_ROWS_TAKE = 50;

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
 * Delete the planned pending rows, then read again what each of those replies
 * owns: a retry may have stored its memory since the plan was read. A reply with
 * no pending row keeps its plan. Returns the final plans, in order.
 */
async function deletePendingsAndReplan(
  tx: Prisma.TransactionClient,
  replies: PlannedReply[]
): Promise<DeletedReplyMemoryPlan[]> {
  const pendingIds = replies.flatMap(({ memory }) => memory.pendingIds);
  if (pendingIds.length > 0) {
    await tx.pendingMemory.deleteMany({ where: { id: { in: pendingIds } } });
  }
  const final: DeletedReplyMemoryPlan[] = [];
  for (const { row, memory } of replies) {
    if (memory.pendingIds.length === 0) {
      final.push(memory);
      continue;
    }
    const replanned = await planDeletedReplyMemories(tx, row);
    final.push({
      ...replanned,
      pendingIds: memory.pendingIds,
      kept: keptAfterReplan(memory.kept, replanned.kept),
    });
  }
  return final;
}

/**
 * The chunk groups with a pinned chunk among those the two memory writes could
 * reach: the planned groups and the groups of the deleted messages.
 */
async function pinnedChunkGroups(
  tx: Prisma.TransactionClient,
  chunkGroupIds: string[],
  discordIds: string[]
): Promise<string[]> {
  if (chunkGroupIds.length === 0 && discordIds.length === 0) {
    return [];
  }
  const found = new Set<string>();
  let pageSize: number;
  // Each full page adds at least one new group, and the next read excludes those
  // found, so none is lost on a full page.
  do {
    const rows = await tx.memory.findMany({
      where: {
        visibility: 'normal',
        isLocked: true,
        chunkGroupId: { not: null, notIn: [...found] },
        OR: [{ chunkGroupId: { in: chunkGroupIds } }, { messageIds: { hasSome: discordIds } }],
      },
      select: { chunkGroupId: true },
      orderBy: { id: 'asc' },
      take: PINNED_ROWS_TAKE,
    });
    for (const { chunkGroupId } of rows) {
      if (chunkGroupId !== null) {
        found.add(chunkGroupId);
      }
    }
    pageSize = rows.length;
  } while (pageSize === PINNED_ROWS_TAKE);
  return [...found];
}

/** Soft-delete the planned memories and those of the deleted messages. Returns how many changed. */
async function deleteMemories(
  tx: Prisma.TransactionClient,
  replies: DeletedReplyMemoryPlan[],
  discordIds: string[]
): Promise<number> {
  const memoryIds = replies.flatMap(reply => reply.memoryIds);
  const chunkGroupIds = replies.flatMap(reply => reply.chunkGroupIds);
  // A pin may land after the plan was read, so both memory writes re-assert it:
  // on the row itself, and on every chunk of a group holding a pinned one.
  const unpinned = { visibility: 'normal', isLocked: false };
  const pinned = await pinnedChunkGroups(tx, chunkGroupIds, discordIds);
  // The null arm is needed because SQL `NOT IN` is never true for NULL.
  const keepPinnedGroups = { OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: pinned } }] };
  let changed = 0;
  if (memoryIds.length > 0 || chunkGroupIds.length > 0) {
    const { count } = await tx.memory.updateMany({
      where: {
        AND: [
          { OR: [{ id: { in: memoryIds } }, { chunkGroupId: { in: chunkGroupIds } }] },
          keepPinnedGroups,
        ],
        ...unpinned,
      },
      data: { visibility: 'deleted' },
    });
    changed += count;
  }
  if (discordIds.length > 0) {
    const { count } = await tx.memory.updateMany({
      where: { messageIds: { hasSome: discordIds }, AND: [keepPinnedGroups], ...unpinned },
      data: { visibility: 'deleted' },
    });
    changed += count;
  }
  return changed;
}

interface CommittedDeletion {
  /** History rows soft-deleted. */
  deleted: number;
  /** Memory rows the two writes changed. */
  memoriesForgotten: number;
  /** What each judged reply took with it, as planned in the transaction. */
  replies: DeletedReplyMemoryPlan[];
}

/** The one transaction: pending rows, then memories, then the history rows. An error undoes all. */
async function commitDeletion(
  prisma: PrismaClient,
  plan: DeletionPlan,
  discordIds: string[]
): Promise<CommittedDeletion> {
  return prisma.$transaction(async tx => {
    const replies = await deletePendingsAndReplan(tx, plan.replies);
    const memoriesForgotten = await deleteMemories(tx, replies, discordIds);
    const { count } = await tx.conversationHistory.updateMany({
      where: { id: { in: plan.rows.map(row => row.id) }, deletedAt: null },
      data: { deletedAt: new Date() },
    });
    return { deleted: count, memoriesForgotten, replies };
  }, mainPoolTransactionOptions());
}

/** Everything after the commit: the deletion stands, so nothing here may throw. */
async function followUpDeletion(
  prisma: PrismaClient,
  plan: DeletionPlan,
  discordIds: string[],
  memoriesChanged: boolean
): Promise<void> {
  if (memoriesChanged) {
    // Catches its own errors.
    await propagateDeletionToFacts(prisma);
  }
  try {
    await markAll(prisma, plan.rows);
  } catch (err) {
    logger.error({ err }, 'Failed to re-mark digests pending after a deletion (non-fatal)');
  }
  if (discordIds.length > 0) {
    try {
      await warnLockedRetained(prisma, discordIds);
    } catch (err) {
      logger.error({ err }, 'Failed to count pinned memories kept by a deletion (non-fatal)');
    }
  }
}

/** Returns how many history rows were soft-deleted. Throws only before the commit. */
export async function forgetDeletedMessages(
  prisma: PrismaClient,
  messageIds: string[],
  straddlingIds: string[] = []
): Promise<number> {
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
  await markAll(prisma, plan.rows);
  const { deleted, memoriesForgotten, replies } = await commitDeletion(prisma, plan, discordIds);
  await followUpDeletion(prisma, plan, discordIds, memoriesForgotten > 0);

  if (plan.overflow > 0) {
    logger.warn(
      { overflow: plan.overflow },
      'More deleted replies than one pass forgets; the rest stay live for the next sync'
    );
  }
  // `repliesForgotten` and the three id lists are what was PLANNED: a pin landing
  // after the plan leaves a row, and `memoriesForgotten` is what the writes changed.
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
      memoryIds: replies.flatMap(r => r.memoryIds),
      chunkGroupIds: replies.flatMap(r => r.chunkGroupIds),
      pendingIds: replies.flatMap(r => r.pendingIds),
    },
    `Soft deleted ${deleted} messages`
  );
  return deleted;
}
