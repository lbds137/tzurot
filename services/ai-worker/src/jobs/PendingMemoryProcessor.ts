/**
 * Pending Memory Processor
 *
 * Processes pending_memory records that failed to store to the vector database.
 * Runs as a scheduled job to retry failed memory storage operations.
 */

import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { deletePendings, isTurnDeleted } from '@tzurot/conversation-history';
import { type PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import { MemoryMetadataSchema } from '../services/PgvectorTypes.js';
import {
  PENDING_MEMORY_RETRY,
  buildExpiredWhere,
  buildRetryEligibleWhere,
  buildStuckWhere,
} from './pendingMemoryRetry.js';

const logger = createLogger('PendingMemoryProcessor');

interface ProcessingStats {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
}

interface PendingMemoryRecord {
  id: string;
  text: string;
  metadata: unknown;
  attempts: number;
}

export interface PendingMemoryProcessorOptions {
  /** Clock used for every retry/expiry window; defaults to the wall clock */
  now?: () => Date;
}

export class PendingMemoryProcessor {
  private memoryAdapter: PgvectorMemoryAdapter | undefined;
  /** Public so the sweep dates its alert with the same clock as the queries. */
  readonly now: () => Date;

  constructor(
    private prisma: PrismaClient,
    memoryAdapter: PgvectorMemoryAdapter | undefined,
    options: PendingMemoryProcessorOptions = {}
  ) {
    this.memoryAdapter = memoryAdapter;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Process pending memories that are inside the retry window and due for an attempt
   */
  async processPendingMemories(): Promise<ProcessingStats> {
    const adapter = this.memoryAdapter;
    if (!adapter) {
      logger.warn('Memory adapter unavailable, failing the run');
      throw new Error('Memory adapter unavailable');
    }

    try {
      const stats: ProcessingStats = { processed: 0, succeeded: 0, failed: 0, skipped: 0 };
      const pendingMemories = await this.fetchPendingMemories();

      if (pendingMemories.length === 0) {
        logger.debug('No pending memories to process');
        return stats;
      }

      logger.info({ count: pendingMemories.length }, 'Processing pending memories');

      for (const pending of pendingMemories) {
        stats.processed++;
        await this.processSingleMemory(pending, stats, adapter);
      }

      logger.info({ ...stats }, 'Batch complete');
      return stats;
    } catch (error) {
      logger.error({ err: error }, 'Failed to process pending memories');
      throw error;
    }
  }

  private async fetchPendingMemories(): Promise<PendingMemoryRecord[]> {
    return this.prisma.pendingMemory.findMany({
      where: buildRetryEligibleWhere(this.now()),
      orderBy: { createdAt: 'asc' },
      take: PENDING_MEMORY_RETRY.FETCH_BATCH,
    });
  }

  private async processSingleMemory(
    pending: PendingMemoryRecord,
    stats: ProcessingStats,
    adapter: PgvectorMemoryAdapter
  ): Promise<void> {
    const validationResult = MemoryMetadataSchema.safeParse(pending.metadata);

    if (!validationResult.success) {
      await this.handleInvalidMetadata(pending, validationResult.error);
      stats.skipped++;
      return;
    }

    const { personaId, personalityId, messageIds } = validationResult.data;

    try {
      const persona = await this.prisma.persona.findUnique({
        where: { id: personaId },
        select: { id: true },
      });
      if (persona === null) {
        await deletePendings(this.prisma, { id: pending.id });
        stats.skipped++;
        logger.info(
          { pendingMemoryId: pending.id, personaId },
          'Dropped pending memory for a deleted persona'
        );
        return;
      }

      // Same check as storeInteraction: a turn whose trigger message was deleted
      // is not stored. A throw here reaches handleStorageFailure.
      if (
        await isTurnDeleted(this.prisma, {
          personaId,
          personalityId,
          messageIds: messageIds ?? [],
        })
      ) {
        await deletePendings(this.prisma, { id: pending.id });
        stats.skipped++;
        logger.info({ pendingMemoryId: pending.id }, 'Skipped pending memory for a deleted turn');
        return;
      }
      // The pending id makes the insert conditional on the row still existing.
      await adapter.addMemory(
        { text: pending.text, metadata: validationResult.data },
        { pendingMemoryId: pending.id }
      );
      // eslint-disable-next-line @tzurot/no-direct-memory-retire -- the guarded insert stored the memory under this row just before; this removes the row after a successful store
      const removed = await this.prisma.pendingMemory.deleteMany({ where: { id: pending.id } });
      if (removed.count === 0) {
        stats.skipped++;
        logger.debug(
          { pendingMemoryId: pending.id },
          'Pending memory gone: deleted by the user or finished by another run'
        );
        return;
      }
      stats.succeeded++;
      logger.debug({ pendingMemoryId: pending.id }, 'Successfully stored pending memory');
    } catch (error) {
      if (await this.dropIfPersonaDeleted(pending.id, personaId)) {
        stats.skipped++;
        return;
      }
      await this.handleStorageFailure(pending, error);
      stats.failed++;
    }
  }

  private async dropIfPersonaDeleted(pendingId: string, personaId: string): Promise<boolean> {
    try {
      const persona = await this.prisma.persona.findUnique({
        where: { id: personaId },
        select: { id: true },
      });
      if (persona !== null) {
        return false;
      }
      await deletePendings(this.prisma, { id: pendingId });
      logger.info(
        { pendingMemoryId: pendingId, personaId },
        'Dropped pending memory for a deleted persona'
      );
      return true;
    } catch {
      return false;
    }
  }

  private async handleInvalidMetadata(
    pending: PendingMemoryRecord,
    error: { message: string; issues: readonly unknown[] }
  ): Promise<void> {
    logger.error(
      { pendingId: pending.id, issueCount: error.issues.length },
      'Metadata validation failed, skipping record'
    );
    await this.prisma.pendingMemory.updateMany({
      where: { id: pending.id },
      data: {
        attempts: PENDING_MEMORY_RETRY.INVALID_METADATA_ATTEMPTS,
        lastAttemptAt: this.now(),
        error: `Invalid metadata: ${error.message}`,
      },
    });
  }

  private async handleStorageFailure(pending: PendingMemoryRecord, error: unknown): Promise<void> {
    const newAttempts = pending.attempts + 1;

    await this.prisma.pendingMemory.updateMany({
      where: { id: pending.id },
      data: {
        attempts: newAttempts,
        lastAttemptAt: this.now(),
        error: error instanceof Error ? error.message : String(error),
      },
    });

    if (newAttempts === PENDING_MEMORY_RETRY.FAST_ATTEMPTS) {
      logger.info(
        { pendingId: pending.id, attempts: newAttempts },
        'Pending memory moved to slow retry'
      );
    } else {
      logger.warn(
        {
          pendingId: pending.id,
          attempts: newAttempts,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        'Failed to store pending memory, will retry'
      );
    }
  }

  /**
   * Delete rows past the deletion age so conversation text does not outlive its
   * retention window. Independent of the memory adapter.
   */
  async deleteExpired(): Promise<number> {
    try {
      const expired = await this.prisma.pendingMemory.findMany({
        where: buildExpiredWhere(this.now()),
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: PENDING_MEMORY_RETRY.DELETE_BATCH,
      });
      if (expired.length === 0) {
        return 0;
      }
      // eslint-disable-next-line @tzurot/no-direct-memory-retire -- expired rows are given up without a memory, so there is no memory to retire
      const result = await this.prisma.pendingMemory.deleteMany({
        where: { id: { in: expired.map(row => row.id) } },
      });
      logger.info({ count: result.count }, 'Deleted expired pending memories');
      return result.count;
    } catch (error) {
      logger.error({ err: error }, 'Failed to delete expired pending memories');
      throw error;
    }
  }

  /**
   * Count rows that will not be retried again (invalid metadata, or past the
   * retry window) and the creation time of the oldest.
   */
  async getStuckStats(): Promise<{ stuckCount: number; oldestStuckCreatedAt: Date | null }> {
    try {
      const where = buildStuckWhere(this.now());
      const [stuckCount, oldest] = await Promise.all([
        this.prisma.pendingMemory.count({ where }),
        this.prisma.pendingMemory.aggregate({ where, _min: { createdAt: true } }),
      ]);
      return { stuckCount, oldestStuckCreatedAt: oldest._min.createdAt };
    } catch (error) {
      logger.error({ err: error }, 'Failed to get stuck stats');
      throw error;
    }
  }

  /**
   * Get statistics about pending memories
   */
  async getStats(): Promise<{
    total: number;
    byAttempts: Record<number, number>;
  }> {
    try {
      // groupBy at the DB layer instead of fetching all rows — memory is
      // bounded by the count of distinct attempt values (~retry step count),
      // not the row count, so a stuck-job incident can't OOM this call.
      const grouped = await this.prisma.pendingMemory.groupBy({
        by: ['attempts'],
        _count: { _all: true },
      });

      const byAttempts: Record<number, number> = {};
      let total = 0;
      for (const row of grouped) {
        byAttempts[row.attempts] = row._count._all;
        total += row._count._all;
      }

      return { total, byAttempts };
    } catch (error) {
      logger.error({ err: error }, 'Failed to get stats');
      return { total: 0, byAttempts: {} };
    }
  }

  /**
   * Cleanup - disconnect Prisma
   */
  async disconnect(): Promise<void> {
    await this.prisma.$disconnect();
  }
}
