/**
 * Reply-memory plan helpers for `forgetDeletedMessages`: retiring planned
 * pending rows and re-planning those replies inside the commit transaction,
 * and counting distinct sibling memory ids.
 *
 * Pinned in `forgetDeletedReplyPlans.test.ts` and `forgetDeletedMessages.test.ts`.
 */

import { type Prisma } from '@tzurot/common-types/services/prisma';
import { planDeletedReplyMemories, type DeletedReplyMemoryPlan } from './deletedReplyMemories.js';
import { deletePendings, pendingsLeft, type PendingsSettled } from './retireMemories.js';

export interface PlannedReplyRow {
  id: string;
  role: string;
  content: string;
  channelId: string;
  personaId: string;
  personalityId: string;
  createdAt: Date;
  discordMessageId: string[];
}

export interface PlannedReply {
  row: PlannedReplyRow;
  memory: DeletedReplyMemoryPlan;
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
export function countSiblings(replies: DeletedReplyMemoryPlan[]): number {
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

/**
 * Delete the planned pending rows, then read again what each of those replies
 * owns: a retry may have stored its memory since the plan was read. A reply with
 * no pending row keeps its plan. A pending row the reread finds is deleted too.
 * Returns the final plans, in order, and the settled proof for the memory step.
 */
export async function deletePendingsAndReplan(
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
