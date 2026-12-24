/**
 * The erase of forgotten memories: the daily retention step that takes a memory
 * hidden (`visibility = 'deleted'`) for `daysToKeep` days out of the database.
 *
 * The cutoff reads `updated_at`. Every write that hides a memory is a Prisma
 * `updateMany` (`retireMemories` / `retireMemoriesReturning`), which bumps
 * `updated_at`, so a hidden row's `updated_at` is the moment it was hidden or
 * later. The background raw-SQL writers leave `updated_at` alone, so they keep no
 * hidden row young. A reroll revive sets the row back to normal, which takes it
 * out of the sweep.
 * The lint rule `no-direct-memory-retire` holds that line except for a raw
 * `INSERT ... ON CONFLICT DO UPDATE SET visibility`, which it does not catch. Such
 * a write must set `updated_at` too, or the row is erased early.
 *
 * Each batch runs the fact step and then the delete in one transaction. The
 * delete repeats both conditions, so a row revived between the pick and the
 * delete is kept.
 */

import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { retireFactsOfDeletedMemories } from './memoryDeletionPropagation.js';

const logger = createLogger('forgotten-memory-erase');

const DAY_MS = 24 * 60 * 60 * 1000;

export interface EraseForgottenMemoriesOptions {
  /** When false, the sweep only counts the due rows and changes nothing. */
  enabled: boolean;
  /** Days a memory stays hidden before it is erased. */
  daysToKeep: number;
}

export interface EraseForgottenMemoriesResult {
  enabled: boolean;
  /** Hidden memories past the cutoff when the sweep started. */
  due: number;
  /** Rows erased by this run; always 0 when `enabled` is false. */
  erased: number;
}

/**
 * Erase the memories hidden for longer than `daysToKeep` days, when `enabled`.
 * With `enabled` false, count them and change nothing. Throws on a DB error; a
 * batch whose fact step fails erases nothing and the error propagates.
 */
export async function eraseForgottenMemories(
  prisma: PrismaClient,
  { enabled, daysToKeep }: EraseForgottenMemoriesOptions
): Promise<EraseForgottenMemoriesResult> {
  const cutoff = new Date(Date.now() - daysToKeep * DAY_MS);
  const dueWhere: Prisma.MemoryWhereInput = {
    visibility: 'deleted',
    updatedAt: { lt: cutoff },
  };
  const due = await prisma.memory.count({ where: dueWhere });

  if (!enabled) {
    logger.info({ due, daysToKeep }, 'Forgotten memories due for erase (switch off, none erased)');
    return { enabled: false, due, erased: 0 };
  }

  const batchSize = SYNC_LIMITS.RETENTION_BATCH_SIZE;
  let erased = 0;
  for (;;) {
    const batch = await prisma.memory.findMany({
      where: dueWhere,
      select: { id: true },
      take: batchSize,
    });
    if (batch.length === 0) {
      break;
    }
    const ids = batch.map(row => row.id);
    const erasedInBatch = await prisma.$transaction(async tx => {
      // Facts are found through the hidden memory row, so the facts go first: if
      // this step throws, the memory row stays and the fact stays findable.
      await retireFactsOfDeletedMemories(tx);
      // eslint-disable-next-line @tzurot/no-direct-memory-retire -- erases rows that retireMemories already hid; the sweep owns the hard delete
      const { count } = await tx.memory.deleteMany({
        where: { id: { in: ids }, visibility: 'deleted', updatedAt: { lt: cutoff } },
      });
      return count;
    }, mainPoolTransactionOptions());
    erased += erasedInBatch;
    // A short batch is the last one. A full batch that erased nothing would
    // pick the same rows again, so it also ends the loop.
    if (batch.length < batchSize || erasedInBatch === 0) {
      break;
    }
  }

  logger.info({ due, erased, daysToKeep }, 'Erased forgotten memories');
  return { enabled: true, due, erased };
}
