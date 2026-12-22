/**
 * Which long-term memories a reroll removes: the old reply's, found without
 * touching them.
 *
 * A triggered reply's memory keys on the trigger message id, so the edit-sync
 * planner finds it (`planExchangeMemorySync`). A reply with no trigger (a
 * weigh-in) stores a memory with EMPTY `messageIds`; those are found by the
 * exact reply text inside the window a worker can store one.
 */

import {
  findImmediateTriggerRow,
  findUntriggeredMemoryCandidates,
  pendingMessageIds,
  storedReply,
} from '@tzurot/conversation-history';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  planExchangeMemorySync,
  type EditedReplyRow,
  type MemorySyncBlockReason,
} from './historyEditMemory.js';
import { type PlanExclusions } from './historyEditMemorySiblings.js';

const logger = createLogger('user-history-reroll-memory-plan');

/** What a reroll removes from memory, or why it must not proceed. */
export type RerollMemoryRemovalPlan =
  | { kind: 'none' }
  | { kind: 'remove'; memoryIds: string[]; pendingIds: string[] }
  | { kind: 'blocked'; reason: MemorySyncBlockReason };

/** Plan the removal of `row`'s memories, leaving `excluded` rows (the new reply's) alone. Read-only. */
export async function planRerollMemoryRemoval(
  prisma: PrismaClient,
  row: EditedReplyRow,
  excluded: PlanExclusions = {}
): Promise<RerollMemoryRemovalPlan> {
  const trigger = await findImmediateTriggerRow(prisma, {
    channelId: row.channelId,
    personalityId: row.personalityId,
    personaId: row.personaId,
    createdAt: row.createdAt,
  });
  if (trigger !== null) {
    const plan = await planExchangeMemorySync(prisma, row, undefined, {
      ...excluded,
      includeStaleOrphans: true,
    });
    return plan.kind === 'sync'
      ? { kind: 'remove', memoryIds: plan.memoryIds, pendingIds: plan.pendingIds }
      : plan;
  }
  return planUntriggered(prisma, row, excluded);
}

async function planUntriggered(
  prisma: PrismaClient,
  row: EditedReplyRow,
  excluded: PlanExclusions
): Promise<RerollMemoryRemovalPlan> {
  // An empty reply identifies nothing: `contains: ''` matches every untriggered
  // memory, so refuse rather than match them all.
  if (row.content.trim() === '') {
    logger.warn({ rowId: row.id }, 'Untriggered reroll of an empty reply; reroll blocked');
    return { kind: 'blocked', reason: 'ambiguous' };
  }
  const { memories: memoryCandidates, pendings: pendingCandidates } =
    await findUntriggeredMemoryCandidates(prisma, row, row.content, excluded);

  // Any chunk candidate blocks the reroll.
  if (memoryCandidates.some(memory => memory.chunkGroupId !== null)) {
    return { kind: 'blocked', reason: 'chunked' };
  }
  const memories = memoryCandidates.filter(memory => storedReply(memory.content) === row.content);
  const pendings = pendingCandidates.filter(
    pending =>
      pendingMessageIds(pending.metadata).length === 0 && storedReply(pending.text) === row.content
  );

  if (memories.length > 1 || pendings.length > 1) {
    logger.warn(
      { rowId: row.id, memoryMatches: memories.length, pendingMatches: pendings.length },
      'Ambiguous untriggered memory match; reroll blocked'
    );
    return { kind: 'blocked', reason: 'ambiguous' };
  }
  const memory = memories.at(0);
  if (memory?.isLocked === true) {
    return { kind: 'blocked', reason: 'locked' };
  }
  if (memory !== undefined && memory.chunkGroupId !== null) {
    return { kind: 'blocked', reason: 'chunked' };
  }
  const memoryIds = memory === undefined ? [] : [memory.id];
  const pendingIds = pendings.map(pending => pending.id);
  return memoryIds.length === 0 && pendingIds.length === 0
    ? { kind: 'none' }
    : { kind: 'remove', memoryIds, pendingIds };
}
