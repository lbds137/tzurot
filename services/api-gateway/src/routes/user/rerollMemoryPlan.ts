/**
 * Which long-term memories a reroll removes: the old reply's, found without
 * touching them.
 *
 * A triggered reply's memory keys on the trigger message id, so the edit-sync
 * planner finds it (`planExchangeMemorySync`). A reply with no trigger (a
 * weigh-in) stores a memory with EMPTY `messageIds`; those are found by the
 * exact reply text inside the window a worker can store one
 * (`planUntriggeredExchange`).
 */

import { findImmediateTriggerRow } from '@tzurot/conversation-history';
import {
  planExchangeMemorySync,
  type EditedReplyRow,
  type MemorySyncBlockReason,
} from './historyEditMemory.js';
import { type MemoryPlanClient, type PlanExclusions } from './historyEditMemorySiblings.js';
import { planUntriggeredExchange } from './historyEditMemoryUntriggered.js';

/** What a reroll removes from memory, or why it must not proceed. */
export type RerollMemoryRemovalPlan =
  | { kind: 'none' }
  | { kind: 'remove'; memoryIds: string[]; pendingIds: string[] }
  | { kind: 'blocked'; reason: MemorySyncBlockReason };

/** Plan the removal of `row`'s memories, leaving `excluded` rows (the new reply's) alone. Read-only. */
export async function planRerollMemoryRemoval(
  prisma: MemoryPlanClient,
  row: EditedReplyRow,
  excluded: PlanExclusions = {}
): Promise<RerollMemoryRemovalPlan> {
  const trigger = await findImmediateTriggerRow(prisma, {
    channelId: row.channelId,
    personalityId: row.personalityId,
    personaId: row.personaId,
    createdAt: row.createdAt,
  });
  const plan =
    trigger !== null
      ? await planExchangeMemorySync(prisma, row, undefined, {
          ...excluded,
          includeStaleOrphans: true,
          allowUntriggeredFallback: false,
          caller: 'reroll',
        })
      : await planUntriggeredExchange(prisma, row, undefined, {
          ...excluded,
          caller: 'reroll',
        });
  return plan.kind === 'sync'
    ? { kind: 'remove', memoryIds: plan.memoryIds, pendingIds: plan.pendingIds }
    : plan;
}
