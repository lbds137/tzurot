/**
 * The purge of memories that have no trigger message (a weigh-in stores EMPTY
 * `messageIds`), which a purge by message id cannot find. A memory is taken by
 * scope (channel, character, persona), not by matching it to a reply: every one
 * stored since the oldest history row of the scope goes, except imports and
 * rows of another type than `memory`. A pin on any chunk keeps its whole chunk
 * group. Tests: `purgeUntriggeredMemories.test.ts` and
 * `ConversationRetentionService.component.test.ts`.
 */

import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { propagateDeletionToFacts } from './memoryDeletionPropagation.js';
import { keepPinnedGroups, pinnedGroupsWithin } from './pinnedChunkGroups.js';

const logger = createLogger('purge-untriggered-memories');

interface PurgeScope {
  channelId: string;
  personalityId: string;
  /** Absent or empty: every persona, as `clearHistory` reads it. */
  personaId?: string;
}

interface PurgeCounts {
  memoriesForgotten: number;
  pendingDeleted: number;
  pinnedKept: number;
}

/** Pending rows first, then the memories: ai-worker's guarded insert checks the pending row. */
async function purgeWithin(
  tx: Prisma.TransactionClient,
  channelId: string,
  who: { personalityId: string; personaId?: string },
  createdAt: { gte: Date; lte: Date }
): Promise<PurgeCounts> {
  const pending = await tx.pendingMemory.deleteMany({
    where: {
      ...who,
      createdAt,
      AND: [
        { metadata: { path: ['channelId'], equals: channelId } },
        {
          OR: [
            { metadata: { path: ['messageIds'], equals: [] } },
            // A missing key.
            { metadata: { path: ['messageIds'], equals: Prisma.DbNull } },
          ],
        },
      ],
    },
  });
  const reach = { ...who, channelId, createdAt };
  const untriggered = {
    ...reach,
    messageIds: { isEmpty: true },
    type: 'memory',
    isSummarized: false,
    visibility: 'normal',
  };
  // Read right before the write, and `isLocked` stays on the write itself: a pin
  // may land at any time.
  const pinned = await pinnedGroupsWithin(tx, reach);
  const memories = await tx.memory.updateMany({
    where: { ...untriggered, isLocked: false, AND: [keepPinnedGroups(pinned)] },
    data: { visibility: 'deleted' },
  });
  return {
    memoriesForgotten: memories.count,
    pendingDeleted: pending.count,
    // Whatever matches and is still normal is what a pin kept.
    pinnedKept: await tx.memory.count({ where: untriggered }),
  };
}

/**
 * Call BEFORE the history rows are deleted: the oldest of them opens the window.
 * Throws on a DB error before the commit, with both writes rolled back.
 */
export async function forgetUntriggeredMemories(
  prisma: PrismaClient,
  { channelId, personalityId, personaId }: PurgeScope
): Promise<void> {
  const who = {
    personalityId,
    ...(personaId !== undefined && personaId.length > 0 && { personaId }),
  };
  // Soft-deleted rows count: the purge removes them too.
  const oldest = await prisma.conversationHistory.findFirst({
    where: { channelId, ...who },
    orderBy: { createdAt: 'asc' },
    select: { createdAt: true },
  });
  if (oldest === null) {
    return;
  }
  // Not verified: assumes the clock that stamps a memory and the one behind the
  // history row's time agree.
  const window = { gte: oldest.createdAt, lte: new Date() };
  const counts = await prisma.$transaction(
    tx => purgeWithin(tx, channelId, who, window),
    mainPoolTransactionOptions()
  );
  if (counts.memoriesForgotten > 0) {
    // Catches its own errors.
    await propagateDeletionToFacts(prisma);
  }
  if (Object.values(counts).some(count => count > 0)) {
    logger.info({ ...counts }, 'Purged memories of turns without a trigger message');
  }
}
