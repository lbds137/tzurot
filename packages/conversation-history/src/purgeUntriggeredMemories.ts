/**
 * The purge of memories that have no trigger message (a weigh-in stores EMPTY
 * `messageIds`), which a purge by message id cannot find. A memory is taken by
 * scope (channel, character, persona), not by matching it to a reply: every one
 * stored since the oldest history row of the scope goes, except summarized rows
 * and rows of another type than `memory`. With no history row in scope nothing
 * is touched. `isSummarized: false` leaves out old imported rows; rows from the
 * current importer have no channel, so the channel filter leaves them out. A pin
 * on any chunk keeps its whole chunk group; a pin that lands between the pin
 * read and the write keeps its own chunk, while its siblings can still go.
 * Tests: `purgeUntriggeredMemories.test.ts` and
 * `ConversationRetentionService.component.test.ts`.
 */

import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { keepPinnedGroups, pinnedGroupsWithin } from './pinnedChunkGroups.js';
import { deletePendings, retireMemories } from './retireMemories.js';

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

/**
 * Pending rows first, then the memories: ai-worker's guarded insert checks the
 * pending row. This is one unbatched transaction, while `clearHistory` batches;
 * weigh-ins are expected to be few (not measured).
 */
async function purgeWithin(
  tx: Prisma.TransactionClient,
  channelId: string,
  who: { personalityId: string; personaId?: string },
  createdAt: { gte: Date }
): Promise<PurgeCounts> {
  const pending = await deletePendings(tx, {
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
  const memoriesForgotten = await retireMemories(tx, pending, {
    ...untriggered,
    AND: [keepPinnedGroups(pinned)],
  });
  return {
    memoriesForgotten,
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
  // Lower bound only. A memory is stamped after its reply is generated, by
  // another service's clock; agreement of the clocks is not verified.
  const window = { gte: oldest.createdAt };
  const counts = await prisma.$transaction(
    tx => purgeWithin(tx, channelId, who, window),
    mainPoolTransactionOptions()
  );
  if (Object.values(counts).some(count => count > 0)) {
    logger.info({ ...counts }, 'Purged memories of turns without a trigger message');
  }
}
