/**
 * Unit tests for the erase of forgotten memories. Prisma is mocked here; the
 * SQL semantics (the age and visibility re-check in the delete, the fact
 * cascade) are pinned by forgottenMemoryErase.component.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { eraseForgottenMemories } from './forgottenMemoryErase.js';

const mockRetireFacts = vi.hoisted(() => vi.fn());
vi.mock('./memoryDeletionPropagation.js', () => ({
  retireFactsOfDeletedMemories: mockRetireFacts,
}));

const NOW = new Date('2026-12-23T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_TO_KEEP = 30;
const CUTOFF = new Date(NOW.getTime() - DAYS_TO_KEEP * DAY_MS);
const BATCH = SYNC_LIMITS.RETENTION_BATCH_SIZE;

function rows(count: number, prefix: string): { id: string }[] {
  return Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}` }));
}

function makePrisma(): {
  prisma: PrismaClient;
  countMemories: ReturnType<typeof vi.fn>;
  findMany: ReturnType<typeof vi.fn>;
  txDeleteMany: ReturnType<typeof vi.fn>;
  transaction: ReturnType<typeof vi.fn>;
} {
  const countMemories = vi.fn();
  const findMany = vi.fn();
  const txDeleteMany = vi.fn();
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({ memory: { deleteMany: txDeleteMany } })
  );
  const prisma = {
    memory: { count: countMemories, findMany },
    $transaction: transaction,
  } as unknown as PrismaClient;
  return { prisma, countMemories, findMany, txDeleteMany, transaction };
}

describe('eraseForgottenMemories', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mockRetireFacts.mockReset();
    mockRetireFacts.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('switch off', () => {
    it('counts the due rows and changes nothing', async () => {
      const { prisma, countMemories, findMany, transaction } = makePrisma();
      countMemories.mockResolvedValue(3);

      const result = await eraseForgottenMemories(prisma, {
        enabled: false,
        daysToKeep: DAYS_TO_KEEP,
      });

      expect(result).toEqual({ enabled: false, due: 3, erased: 0 });
      expect(countMemories).toHaveBeenCalledWith({
        where: { visibility: 'deleted', updatedAt: { lt: CUTOFF } },
      });
      expect(findMany).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      expect(mockRetireFacts).not.toHaveBeenCalled();
    });
  });

  describe('switch on', () => {
    it('runs the fact step and then the delete in one transaction, and reports the erased count', async () => {
      const { prisma, countMemories, findMany, txDeleteMany, transaction } = makePrisma();
      countMemories.mockResolvedValue(2);
      findMany.mockResolvedValueOnce(rows(2, 'a'));
      txDeleteMany.mockResolvedValueOnce({ count: 2 });

      const result = await eraseForgottenMemories(prisma, {
        enabled: true,
        daysToKeep: DAYS_TO_KEEP,
      });

      expect(result).toEqual({ enabled: true, due: 2, erased: 2 });
      expect(transaction).toHaveBeenCalledTimes(1);
      // The fact step runs before the delete: facts are found through the row.
      expect(mockRetireFacts.mock.invocationCallOrder[0]).toBeLessThan(
        txDeleteMany.mock.invocationCallOrder[0]
      );
    });

    it('DELETE carries both conditions and the batch ids, and no locked filter', async () => {
      const { prisma, countMemories, findMany, txDeleteMany } = makePrisma();
      countMemories.mockResolvedValue(2);
      findMany.mockResolvedValueOnce(rows(2, 'a'));
      txDeleteMany.mockResolvedValueOnce({ count: 2 });

      await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS_TO_KEEP });

      expect(txDeleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['a-0', 'a-1'] }, visibility: 'deleted', updatedAt: { lt: CUTOFF } },
      });
      const where = txDeleteMany.mock.calls[0]?.[0].where as Record<string, unknown>;
      expect(where).not.toHaveProperty('isLocked');
    });

    it('picks in batches of RETENTION_BATCH_SIZE with a take bound', async () => {
      const { prisma, countMemories, findMany } = makePrisma();
      countMemories.mockResolvedValue(0);
      findMany.mockResolvedValue([]);

      await eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS_TO_KEEP });

      expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ take: BATCH }));
    });

    it('runs more than one batch until a short one, summing the erased counts', async () => {
      const { prisma, countMemories, findMany, txDeleteMany, transaction } = makePrisma();
      countMemories.mockResolvedValue(2 * BATCH + 3);
      findMany
        .mockResolvedValueOnce(rows(BATCH, 'a'))
        .mockResolvedValueOnce(rows(BATCH, 'b'))
        .mockResolvedValueOnce(rows(3, 'c'));
      txDeleteMany
        .mockResolvedValueOnce({ count: BATCH })
        .mockResolvedValueOnce({ count: BATCH })
        .mockResolvedValueOnce({ count: 3 });

      const result = await eraseForgottenMemories(prisma, {
        enabled: true,
        daysToKeep: DAYS_TO_KEEP,
      });

      expect(result).toEqual({ enabled: true, due: 2 * BATCH + 3, erased: 2 * BATCH + 3 });
      expect(findMany).toHaveBeenCalledTimes(3);
      expect(transaction).toHaveBeenCalledTimes(3);
    });

    it('ends the loop when a full batch erases nothing', async () => {
      const { prisma, countMemories, findMany, txDeleteMany } = makePrisma();
      countMemories.mockResolvedValue(BATCH);
      findMany.mockResolvedValue(rows(BATCH, 'a'));
      txDeleteMany.mockResolvedValue({ count: 0 });

      const result = await eraseForgottenMemories(prisma, {
        enabled: true,
        daysToKeep: DAYS_TO_KEEP,
      });

      expect(result).toEqual({ enabled: true, due: BATCH, erased: 0 });
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('nothing is erased and the error propagates when the fact step rejects', async () => {
      const { prisma, countMemories, findMany, txDeleteMany } = makePrisma();
      countMemories.mockResolvedValue(2);
      findMany.mockResolvedValueOnce(rows(2, 'a'));
      mockRetireFacts.mockRejectedValueOnce(new Error('fact step down'));

      await expect(
        eraseForgottenMemories(prisma, { enabled: true, daysToKeep: DAYS_TO_KEEP })
      ).rejects.toThrow('fact step down');
      expect(txDeleteMany).not.toHaveBeenCalled();
    });

    it('does nothing when no row is due', async () => {
      const { prisma, countMemories, findMany, transaction } = makePrisma();
      countMemories.mockResolvedValue(0);
      findMany.mockResolvedValue([]);

      const result = await eraseForgottenMemories(prisma, {
        enabled: true,
        daysToKeep: DAYS_TO_KEEP,
      });

      expect(result).toEqual({ enabled: true, due: 0, erased: 0 });
      expect(transaction).not.toHaveBeenCalled();
    });
  });
});
