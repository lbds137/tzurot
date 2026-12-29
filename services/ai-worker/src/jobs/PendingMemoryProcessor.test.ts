/**
 * Tests for Pending Memory Processor
 *
 * Tests the job that processes pending_memory records that failed to store
 * to the vector database. Covers:
 * - Processing pending memories with retry logic
 * - Metadata validation
 * - Error handling and max attempts
 * - Statistics collection
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import {
  createFakePendingMemoryPrisma,
  type FakePendingRow,
} from '../test/mocks/PendingMemoryPrisma.mock.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

const NOW = new Date('2030-06-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const clock = { now: () => NOW };

/** Row fixture aged `ageDays` at NOW; text/metadata are distinctive for leak checks */
function makeRow(
  id: string,
  ageDays: number,
  attempts: number,
  lastAttemptAgoMs: number | null,
  metadata: unknown = {
    personaId: 'persona-123',
    personalityId: 'personality-123',
    personalityName: 'Test Personality',
    canonScope: 'global',
    createdAt: NOW.getTime(),
    channelId: 'channel-123',
  }
): FakePendingRow {
  return {
    id,
    text: `SECRET-CONVERSATION-TEXT-${id}`,
    metadata,
    attempts,
    createdAt: new Date(NOW.getTime() - ageDays * DAY),
    lastAttemptAt: lastAttemptAgoMs === null ? null : new Date(NOW.getTime() - lastAttemptAgoMs),
    error: null,
  };
}

describe('PendingMemoryProcessor', () => {
  let mockPrisma: {
    persona: {
      findUnique: ReturnType<typeof vi.fn>;
    };
    pendingMemory: {
      findMany: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
      deleteMany: ReturnType<typeof vi.fn>;
      groupBy: ReturnType<typeof vi.fn>;
    };
    $disconnect: ReturnType<typeof vi.fn>;
    // The deleted-turn guard's read; the default resolves no rows.
    $queryRaw: ReturnType<typeof vi.fn>;
  };

  let mockMemoryAdapter: {
    addMemory: ReturnType<typeof vi.fn>;
  };

  const createValidMetadata = () => ({
    personaId: 'persona-123',
    personalityId: 'personality-123',
    personalityName: 'Test Personality',
    canonScope: 'global' as const,
    createdAt: Date.now(),
    channelId: 'channel-123',
  });

  beforeEach(() => {
    mockPrisma = {
      persona: {
        findUnique: vi.fn().mockResolvedValue({ id: 'persona-123' }),
      },
      pendingMemory: {
        findMany: vi.fn(),
        updateMany: vi.fn(),
        deleteMany: vi.fn(),
        groupBy: vi.fn(),
      },
      $disconnect: vi.fn(),
      $queryRaw: vi.fn().mockResolvedValue([]),
    };

    mockMemoryAdapter = {
      addMemory: vi.fn(),
    };

    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('processPendingMemories', () => {
    it('should throw without querying if memory adapter is unavailable', async () => {
      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        undefined // No memory adapter
      );

      await expect(processor.processPendingMemories()).rejects.toThrow(
        'Memory adapter unavailable'
      );
      expect(mockPrisma.pendingMemory.findMany).not.toHaveBeenCalled();
    });

    it('should return early if no pending memories exist', async () => {
      mockPrisma.pendingMemory.findMany.mockResolvedValue([]);

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter,
        clock
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      });
      expect(mockPrisma.pendingMemory.findMany).toHaveBeenCalledWith({
        where: {
          createdAt: { gte: new Date(NOW.getTime() - 7 * DAY) },
          attempts: { lt: 999 },
          OR: [
            { attempts: { lt: 3 } },
            { lastAttemptAt: { lte: new Date(NOW.getTime() - 6 * HOUR) } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        take: 100,
      });
    });

    it('should successfully process and delete pending memory', async () => {
      const pendingMemory = {
        id: 'pending-1',
        text: 'Test memory content',
        metadata: createValidMetadata(),
        attempts: 0,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockResolvedValue(undefined);
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 1,
        succeeded: 1,
        failed: 0,
        skipped: 0,
      });
      expect(mockMemoryAdapter.addMemory).toHaveBeenCalledWith(
        {
          text: 'Test memory content',
          metadata: expect.objectContaining({
            personaId: 'persona-123',
            personalityId: 'personality-123',
            canonScope: 'global',
          }),
        },
        { pendingMemoryId: 'pending-1' }
      );
      expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
      });
    });

    it('should preserve thinkingContent when re-parsing metadata on retry', async () => {
      const pendingMemory = {
        id: 'pending-thinking-1',
        text: 'Test memory content with trace',
        metadata: {
          ...createValidMetadata(),
          thinkingContent: 'Survived retry trace',
        },
        attempts: 1,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockResolvedValue(undefined);
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      await processor.processPendingMemories();

      expect(mockMemoryAdapter.addMemory).toHaveBeenCalledWith(
        {
          text: 'Test memory content with trace',
          metadata: expect.objectContaining({
            personaId: 'persona-123',
            personalityId: 'personality-123',
            thinkingContent: 'Survived retry trace',
          }),
        },
        { pendingMemoryId: 'pending-thinking-1' }
      );
    });

    it('processes a pending row that still carries retired import keys instead of rejecting it', async () => {
      const pendingMemory = {
        id: 'pending-legacy-keys-1',
        text: 'Legacy row content',
        metadata: {
          ...createValidMetadata(),
          sourceSystem: 'shapes-inc',
          isSummarized: true,
        },
        attempts: 0,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockResolvedValue(undefined);
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      await processor.processPendingMemories();

      expect(mockMemoryAdapter.addMemory).toHaveBeenCalledTimes(1);
      expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalled();
    });

    it('hands the pending row id to the memory insert', async () => {
      mockPrisma.pendingMemory.findMany.mockResolvedValue([
        {
          id: 'pending-arg',
          text: 'Test memory content',
          metadata: createValidMetadata(),
          attempts: 0,
          createdAt: new Date(),
        },
      ]);
      mockMemoryAdapter.addMemory.mockResolvedValue(['mem-1']);
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      await processor.processPendingMemories();

      expect(mockMemoryAdapter.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Test memory content' }),
        { pendingMemoryId: 'pending-arg' }
      );
    });

    describe('deleted-turn guard', () => {
      const turnRow = {
        id: 'pending-turn',
        text: 'Test memory content',
        metadata: { ...createValidMetadata(), messageIds: ['810000000000000042'] },
        attempts: 0,
        createdAt: new Date(),
      };

      it('does not store a deleted turn: pending row deleted, counted as skipped', async () => {
        mockPrisma.pendingMemory.findMany.mockResolvedValue([turnRow]);
        mockPrisma.$queryRaw.mockResolvedValue([
          { id: 'history-1', deleted_at: new Date('2026-01-02T00:00:00Z') },
        ]);
        mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

        const processor = new PendingMemoryProcessor(
          mockPrisma as unknown as PrismaClient,
          mockMemoryAdapter as unknown as PgvectorMemoryAdapter
        );

        const result = await processor.processPendingMemories();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
        expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
        expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
          where: { id: 'pending-turn' },
        });
      });

      it('counts a guard rejection as failed and keeps the pending row', async () => {
        mockPrisma.pendingMemory.findMany.mockResolvedValue([turnRow]);
        mockPrisma.$queryRaw.mockRejectedValue(new Error('connection lost'));
        mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

        const processor = new PendingMemoryProcessor(
          mockPrisma as unknown as PrismaClient,
          mockMemoryAdapter as unknown as PgvectorMemoryAdapter
        );

        const result = await processor.processPendingMemories();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
        expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
        expect(mockPrisma.pendingMemory.deleteMany).not.toHaveBeenCalled();
      });
    });

    describe('deleted-persona guard', () => {
      const personaRow = {
        id: 'pending-persona-deleted',
        text: 'Test memory content',
        metadata: { ...createValidMetadata(), messageIds: ['810000000000000042'] },
        attempts: 0,
        createdAt: new Date(),
      };

      it('drops pending row and skips isTurnDeleted and addMemory when persona is missing', async () => {
        mockPrisma.pendingMemory.findMany.mockResolvedValue([personaRow]);
        mockPrisma.persona.findUnique.mockResolvedValue(null);
        mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

        const processor = new PendingMemoryProcessor(
          mockPrisma as unknown as PrismaClient,
          mockMemoryAdapter as unknown as PgvectorMemoryAdapter
        );

        const result = await processor.processPendingMemories();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
        expect(mockPrisma.persona.findUnique).toHaveBeenCalledWith({
          where: { id: 'persona-123' },
          select: { id: true },
        });
        expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
          where: { id: 'pending-persona-deleted' },
        });
        expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
        expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
      });

      it('drops pending row as skipped when persona disappears between pre-check and addMemory error', async () => {
        mockPrisma.pendingMemory.findMany.mockResolvedValue([personaRow]);
        mockPrisma.persona.findUnique
          .mockResolvedValueOnce({ id: 'persona-123' })
          .mockResolvedValueOnce(null);
        mockMemoryAdapter.addMemory.mockRejectedValueOnce(new Error('FK violation'));
        mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

        const processor = new PendingMemoryProcessor(
          mockPrisma as unknown as PrismaClient,
          mockMemoryAdapter as unknown as PgvectorMemoryAdapter
        );

        const result = await processor.processPendingMemories();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 0, skipped: 1 });
        expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
          where: { id: 'pending-persona-deleted' },
        });
        expect(mockPrisma.pendingMemory.updateMany).not.toHaveBeenCalled();
      });

      it('counts transient persona.findUnique rejection as failed and keeps pending row for retry', async () => {
        mockPrisma.pendingMemory.findMany.mockResolvedValue([personaRow]);
        mockPrisma.persona.findUnique.mockRejectedValue(new Error('db timeout'));
        mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

        const processor = new PendingMemoryProcessor(
          mockPrisma as unknown as PrismaClient,
          mockMemoryAdapter as unknown as PgvectorMemoryAdapter
        );

        const result = await processor.processPendingMemories();

        expect(result).toEqual({ processed: 1, succeeded: 0, failed: 1, skipped: 0 });
        expect(mockPrisma.pendingMemory.deleteMany).not.toHaveBeenCalled();
        expect(mockPrisma.pendingMemory.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: 'pending-persona-deleted' } })
        );
        expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
      });
    });

    it('counts a row deleted during the save as skipped and continues the batch', async () => {
      const row = (id: string) => ({
        id,
        text: id,
        metadata: createValidMetadata(),
        attempts: 0,
        createdAt: new Date(),
      });
      mockPrisma.pendingMemory.findMany.mockResolvedValue([row('gone'), row('kept')]);
      mockMemoryAdapter.addMemory.mockResolvedValue(['mem-1']);
      mockPrisma.pendingMemory.deleteMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({ processed: 2, succeeded: 1, failed: 0, skipped: 1 });
    });

    it('continues the batch when a row is deleted while its save fails', async () => {
      const rows = [makeRow('gone', 1, 0, null), makeRow('kept', 1, 0, null)];
      const fake = createFakePendingMemoryPrisma(rows);
      const addMemory = vi
        .fn()
        .mockImplementationOnce(() => {
          fake.rows.splice(0, 1);
          return Promise.reject(new Error('Storage failed'));
        })
        .mockResolvedValueOnce(['mem-1']);

      const processor = new PendingMemoryProcessor(
        fake.prisma,
        { addMemory } as unknown as PgvectorMemoryAdapter,
        clock
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({ processed: 2, succeeded: 1, failed: 1, skipped: 0 });
      expect(fake.rows).toEqual([]);
    });

    it('should skip and mark invalid metadata records', async () => {
      const pendingMemory = {
        id: 'pending-1',
        text: 'Test memory content',
        metadata: { invalid: 'metadata' }, // Missing required fields
        attempts: 0,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 0,
        skipped: 1,
      });
      expect(mockMemoryAdapter.addMemory).not.toHaveBeenCalled();
      expect(mockPrisma.pendingMemory.updateMany).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: expect.objectContaining({
          attempts: 999, // High attempts to prevent retry
          error: expect.stringContaining('Invalid metadata'),
        }),
      });
    });

    it('should increment attempts on storage failure', async () => {
      const pendingMemory = {
        id: 'pending-1',
        text: 'Test memory content',
        metadata: createValidMetadata(),
        attempts: 0,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockRejectedValue(new Error('Storage failed'));
      mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 1,
        skipped: 0,
      });
      expect(mockPrisma.pendingMemory.updateMany).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: expect.objectContaining({
          attempts: 1,
          error: 'Storage failed',
        }),
      });
    });

    it('keeps counting attempts past the fast-retry threshold and logs the slow-retry move once', async () => {
      const pendingMemory = {
        id: 'pending-1',
        text: 'Test memory content',
        metadata: createValidMetadata(),
        attempts: 2, // Already at 2, next failure will be 3 (max)
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockRejectedValue(new Error('Storage failed again'));
      mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 1,
        succeeded: 0,
        failed: 1,
        skipped: 0,
      });
      expect(mockPrisma.pendingMemory.updateMany).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: expect.objectContaining({
          attempts: 3,
          error: 'Storage failed again',
        }),
      });
      expect(mockLogger.info).toHaveBeenCalledWith(
        { pendingId: 'pending-1', attempts: 3 },
        'Pending memory moved to slow retry'
      );
    });

    it('should process multiple pending memories', async () => {
      const pendingMemories = [
        {
          id: 'pending-1',
          text: 'Memory 1',
          metadata: createValidMetadata(),
          attempts: 0,
          createdAt: new Date(),
        },
        {
          id: 'pending-2',
          text: 'Memory 2',
          metadata: createValidMetadata(),
          attempts: 0,
          createdAt: new Date(),
        },
        {
          id: 'pending-3',
          text: 'Memory 3',
          metadata: { invalid: 'data' },
          attempts: 0,
          createdAt: new Date(),
        },
      ];

      mockPrisma.pendingMemory.findMany.mockResolvedValue(pendingMemories);
      mockMemoryAdapter.addMemory
        .mockResolvedValueOnce(undefined) // First succeeds
        .mockRejectedValueOnce(new Error('Failed')); // Second fails
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });
      mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(result).toEqual({
        processed: 3,
        succeeded: 1,
        failed: 1,
        skipped: 1,
      });
    });

    it('should handle non-Error error objects', async () => {
      const pendingMemory = {
        id: 'pending-1',
        text: 'Test memory content',
        metadata: createValidMetadata(),
        attempts: 0,
        createdAt: new Date(),
      };

      mockPrisma.pendingMemory.findMany.mockResolvedValue([pendingMemory]);
      mockMemoryAdapter.addMemory.mockRejectedValue('String error message');
      mockPrisma.pendingMemory.updateMany.mockResolvedValue({ count: 1 });

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      const result = await processor.processPendingMemories();

      expect(mockPrisma.pendingMemory.updateMany).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: expect.objectContaining({
          error: 'String error message',
        }),
      });
      expect(result.failed).toBe(1);
    });

    it('rethrows findMany errors', async () => {
      mockPrisma.pendingMemory.findMany.mockRejectedValue(new Error('Database error'));

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        mockMemoryAdapter as unknown as PgvectorMemoryAdapter
      );

      await expect(processor.processPendingMemories()).rejects.toThrow('Database error');
    });
  });

  describe('getStats', () => {
    it('should return statistics about pending memories', async () => {
      // Prisma groupBy shape: one row per distinct `attempts` value with _count._all
      mockPrisma.pendingMemory.groupBy.mockResolvedValue([
        { attempts: 0, _count: { _all: 2 } },
        { attempts: 1, _count: { _all: 1 } },
        { attempts: 2, _count: { _all: 1 } },
      ]);

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        undefined
      );

      const stats = await processor.getStats();

      expect(stats).toEqual({
        total: 4,
        byAttempts: {
          0: 2,
          1: 1,
          2: 1,
        },
      });
    });

    it('should return empty stats when no pending memories exist', async () => {
      mockPrisma.pendingMemory.groupBy.mockResolvedValue([]);

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        undefined
      );

      const stats = await processor.getStats();

      expect(stats).toEqual({
        total: 0,
        byAttempts: {},
      });
    });

    it('should handle database errors gracefully', async () => {
      mockPrisma.pendingMemory.groupBy.mockRejectedValue(new Error('Database error'));

      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        undefined
      );

      const stats = await processor.getStats();

      expect(stats).toEqual({
        total: 0,
        byAttempts: {},
      });
    });
  });

  describe('retry window over fixture rows', () => {
    async function storedTexts(rows: FakePendingRow[]): Promise<string[]> {
      const { prisma } = createFakePendingMemoryPrisma(rows);
      const adapter = { addMemory: vi.fn().mockResolvedValue(undefined) };
      const processor = new PendingMemoryProcessor(
        prisma,
        adapter as unknown as PgvectorMemoryAdapter,
        clock
      );
      await processor.processPendingMemories();
      return adapter.addMemory.mock.calls.map(call => (call[0] as { text: string }).text);
    }

    it('a 3-day-old row with attempts=5 and lastAttemptAt 7h ago is fetched', async () => {
      const row = makeRow('slow-due', 3, 5, 7 * HOUR);
      expect(await storedTexts([row])).toEqual([row.text]);
    });

    it('attempts=5, lastAttemptAt 1h ago is NOT fetched', async () => {
      expect(await storedTexts([makeRow('slow-cooling', 3, 5, 1 * HOUR)])).toEqual([]);
    });

    it('a 6-day-old slow row is still fetched; an 8-day-old one is not', async () => {
      const inside = makeRow('inside-window', 6, 5, 7 * HOUR);
      const outside = makeRow('outside-window', 8, 5, 7 * HOUR);
      expect(await storedTexts([inside, outside])).toEqual([inside.text]);
    });

    it('a 10-day-old row is not fetched for retry', async () => {
      const rows = [makeRow('old-fast', 10, 1, 8 * HOUR), makeRow('old-slow', 10, 5, 8 * HOUR)];
      expect(await storedTexts(rows)).toEqual([]);
    });

    it('fetches fast-retry rows regardless of lastAttemptAt and skips the invalid-metadata sentinel', async () => {
      const fresh = makeRow('fresh', 1, 0, null);
      const justFailed = makeRow('just-failed', 1, 2, 1 * HOUR);
      const invalid = makeRow('invalid', 1, 999, 8 * HOUR);
      expect(await storedTexts([fresh, justFailed, invalid])).toEqual([
        fresh.text,
        justFailed.text,
      ]);
    });
  });

  describe('getStuckStats', () => {
    it('10-day-old attempts=4 row counts as stuck', async () => {
      const { prisma, delegate } = createFakePendingMemoryPrisma([
        makeRow('stuck-old', 10, 4, 8 * HOUR),
        makeRow('stuck-invalid', 3, 999, 8 * HOUR),
        makeRow('healthy', 3, 4, 1 * HOUR),
        makeRow('fresh', 1, 0, null),
      ]);
      const processor = new PendingMemoryProcessor(prisma, undefined, clock);

      const stats = await processor.getStuckStats();

      expect(stats).toEqual({
        stuckCount: 2,
        oldestStuckCreatedAt: new Date(NOW.getTime() - 10 * DAY),
      });
      const where = {
        OR: [{ attempts: { gte: 999 } }, { createdAt: { lt: new Date(NOW.getTime() - 7 * DAY) } }],
      };
      expect(delegate.count).toHaveBeenCalledWith({ where });
      expect(delegate.aggregate).toHaveBeenCalledWith({ where, _min: { createdAt: true } });
      expect(delegate.findMany).not.toHaveBeenCalled();
    });

    it('reports nothing stuck when every row is healthy', async () => {
      const { prisma } = createFakePendingMemoryPrisma([makeRow('healthy', 3, 4, 1 * HOUR)]);
      const processor = new PendingMemoryProcessor(prisma, undefined, clock);

      expect(await processor.getStuckStats()).toEqual({
        stuckCount: 0,
        oldestStuckCreatedAt: null,
      });
    });

    it('rethrows when the database errors', async () => {
      const failing = {
        pendingMemory: {
          count: vi.fn().mockRejectedValue(new Error('db down')),
          aggregate: vi.fn(),
        },
      };
      const processor = new PendingMemoryProcessor(failing as unknown as PrismaClient, undefined);

      await expect(processor.getStuckStats()).rejects.toThrow('db down');
    });
  });

  describe('deleteExpired', () => {
    it('20-day-old row survives; 45-day-old row is deleted', async () => {
      const { prisma, rows, delegate } = createFakePendingMemoryPrisma([
        makeRow('young', 3, 1, null),
        makeRow('middle', 20, 9, 8 * HOUR),
        makeRow('ancient', 45, 9, 8 * HOUR),
      ]);
      const processor = new PendingMemoryProcessor(prisma, undefined, clock);

      const deleted = await processor.deleteExpired();

      expect(deleted).toBe(1);
      expect(rows.map(row => row.id)).toEqual(['young', 'middle']);
      expect(delegate.findMany).toHaveBeenCalledWith({
        where: { createdAt: { lt: new Date(NOW.getTime() - 30 * DAY) } },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
        take: 500,
      });
      expect(delegate.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['ancient'] } } });
      expect(mockLogger.info).toHaveBeenCalledWith(
        { count: 1 },
        'Deleted expired pending memories'
      );
    });

    it('deletes expired rows even when the memory adapter is unavailable', async () => {
      const { prisma, rows } = createFakePendingMemoryPrisma([makeRow('ancient', 45, 0, null)]);
      const processor = new PendingMemoryProcessor(prisma, undefined, clock);

      expect(await processor.deleteExpired()).toBe(1);
      expect(rows).toEqual([]);
    });

    it('does not call deleteMany when nothing has expired', async () => {
      const { prisma, delegate } = createFakePendingMemoryPrisma([makeRow('young', 3, 0, null)]);
      const processor = new PendingMemoryProcessor(prisma, undefined, clock);

      expect(await processor.deleteExpired()).toBe(0);
      expect(delegate.deleteMany).not.toHaveBeenCalled();
    });

    it('rethrows when the database errors', async () => {
      const failing = { pendingMemory: { findMany: vi.fn().mockRejectedValue(new Error('down')) } };
      const processor = new PendingMemoryProcessor(failing as unknown as PrismaClient, undefined);

      await expect(processor.deleteExpired()).rejects.toThrow('down');
    });
  });

  describe('logging privacy', () => {
    it('keeps row text, metadata and error content out of logger arguments', async () => {
      const invalid = makeRow('bad-meta', 1, 0, null, { leakedField: 'SECRET-METADATA-VALUE' });
      const failing = makeRow('store-fail', 1, 1, null);
      const { prisma } = createFakePendingMemoryPrisma([invalid, failing]);
      const adapter = {
        addMemory: vi.fn().mockRejectedValue(new Error('embed failed for SECRET-ERROR-CONTENT')),
      };
      const processor = new PendingMemoryProcessor(
        prisma,
        adapter as unknown as PgvectorMemoryAdapter,
        clock
      );

      await processor.processPendingMemories();

      const logged = JSON.stringify([
        mockLogger.info.mock.calls,
        mockLogger.warn.mock.calls,
        mockLogger.error.mock.calls,
        mockLogger.debug.mock.calls,
      ]);
      expect(logged).not.toContain('SECRET-CONVERSATION-TEXT');
      expect(logged).not.toContain('SECRET-METADATA-VALUE');
      expect(logged).not.toContain('SECRET-ERROR-CONTENT');
      expect(mockLogger.error).toHaveBeenCalledWith(
        { pendingId: 'bad-meta', issueCount: expect.any(Number) as number },
        'Metadata validation failed, skipping record'
      );
      expect(mockLogger.warn).toHaveBeenCalledWith(
        { pendingId: 'store-fail', attempts: 2, errorName: 'Error' },
        'Failed to store pending memory, will retry'
      );
    });
  });

  describe('disconnect', () => {
    it('should disconnect Prisma client', async () => {
      const processor = new PendingMemoryProcessor(
        mockPrisma as unknown as PrismaClient,
        undefined
      );

      await processor.disconnect();

      expect(mockPrisma.$disconnect).toHaveBeenCalled();
    });
  });
});
