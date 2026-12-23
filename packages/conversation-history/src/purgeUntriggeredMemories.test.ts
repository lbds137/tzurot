import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { forgetUntriggeredMemories } from './purgeUntriggeredMemories.js';

const { mockLoggerInfo, mockPropagateDeletionToFacts } = vi.hoisted(() => ({
  mockLoggerInfo: vi.fn(),
  mockPropagateDeletionToFacts: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: mockLoggerInfo, warn: vi.fn(), error: vi.fn() }),
  };
});
vi.mock('./memoryDeletionPropagation.js', () => ({
  propagateDeletionToFacts: mockPropagateDeletionToFacts,
}));

const NOW = new Date('2025-11-18T00:00:00Z');
const OLDEST = new Date('2025-11-01T00:00:00Z');
const SCOPE = { channelId: 'c1', personalityId: 'char-1', personaId: 'persona-1' };
const WHO = { personalityId: 'char-1', personaId: 'persona-1' };
const WINDOW = { gte: OLDEST, lte: NOW };

describe('forgetUntriggeredMemories', () => {
  const events: string[] = [];
  const tx = {
    pendingMemory: { deleteMany: vi.fn() },
    memory: { findMany: vi.fn(), updateMany: vi.fn(), count: vi.fn() },
  };
  const findFirst = vi.fn();
  const $transaction = vi.fn();
  const prisma = {
    conversationHistory: { findFirst },
    $transaction,
  } as unknown as PrismaClient;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    events.length = 0;
    findFirst.mockResolvedValue({ createdAt: OLDEST });
    tx.pendingMemory.deleteMany.mockResolvedValue({ count: 0 });
    tx.memory.findMany.mockResolvedValue([]);
    tx.memory.updateMany.mockResolvedValue({ count: 0 });
    tx.memory.count.mockResolvedValue(0);
    $transaction.mockImplementation(async (run: (client: typeof tx) => Promise<unknown>) => {
      const result = await run(tx);
      events.push('committed');
      return result;
    });
    mockPropagateDeletionToFacts.mockImplementation(async () => {
      events.push('facts');
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the oldest history row of the scope, soft-deleted ones included', async () => {
    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(findFirst).toHaveBeenCalledWith({
      where: { channelId: 'c1', ...WHO },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
  });

  it('writes nothing when the scope has no history rows', async () => {
    findFirst.mockResolvedValue(null);

    await forgetUntriggeredMemories(prisma, SCOPE);

    expect($transaction).not.toHaveBeenCalled();
    expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
  });

  it('deletes pending rows, then reads the pins, then updates the memories', async () => {
    await forgetUntriggeredMemories(prisma, SCOPE);

    const pendingAt = tx.pendingMemory.deleteMany.mock.invocationCallOrder[0];
    const pinnedAt = tx.memory.findMany.mock.invocationCallOrder[0];
    const updateAt = tx.memory.updateMany.mock.invocationCallOrder[0];
    expect(pendingAt).toBeLessThan(pinnedAt);
    expect(pinnedAt).toBeLessThan(updateAt);
    expect($transaction).toHaveBeenCalledWith(expect.any(Function), mainPoolTransactionOptions());
  });

  it('bounds both writes by scope, channel and one window', async () => {
    tx.memory.findMany.mockResolvedValue([{ chunkGroupId: 'g1' }]);
    // The clock moves during the first write: later writes must reuse the window.
    tx.pendingMemory.deleteMany.mockImplementation(async () => {
      vi.setSystemTime(new Date(NOW.getTime() + 60_000));
      return { count: 0 };
    });

    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(tx.pendingMemory.deleteMany).toHaveBeenCalledWith({
      where: {
        ...WHO,
        createdAt: WINDOW,
        AND: [
          { metadata: { path: ['channelId'], equals: 'c1' } },
          {
            OR: [
              { metadata: { path: ['messageIds'], equals: [] } },
              { metadata: { path: ['messageIds'], equals: Prisma.DbNull } },
            ],
          },
        ],
      },
    });
    expect(tx.memory.findMany.mock.calls[0][0].where).toEqual({
      ...WHO,
      channelId: 'c1',
      createdAt: WINDOW,
      visibility: 'normal',
      isLocked: true,
      chunkGroupId: { not: null, notIn: [] },
    });
    expect(tx.memory.updateMany).toHaveBeenCalledWith({
      where: {
        ...WHO,
        channelId: 'c1',
        createdAt: WINDOW,
        messageIds: { isEmpty: true },
        type: 'memory',
        isSummarized: false,
        visibility: 'normal',
        isLocked: false,
        AND: [{ OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: ['g1'] } }] }],
      },
      data: { visibility: 'deleted' },
    });
  });

  it('counts what a pin kept after the update, over the same rows', async () => {
    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(tx.memory.count).toHaveBeenCalledWith({
      where: {
        ...WHO,
        channelId: 'c1',
        createdAt: WINDOW,
        messageIds: { isEmpty: true },
        type: 'memory',
        isSummarized: false,
        visibility: 'normal',
      },
    });
    expect(tx.memory.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      tx.memory.count.mock.invocationCallOrder[0]
    );
  });

  it.each([undefined, ''])('filters no persona when personaId is %j', async personaId => {
    await forgetUntriggeredMemories(prisma, { ...SCOPE, personaId });

    expect(findFirst.mock.calls[0][0].where).toEqual({
      channelId: 'c1',
      personalityId: 'char-1',
    });
    expect(tx.pendingMemory.deleteMany.mock.calls[0][0].where).not.toHaveProperty('personaId');
    expect(tx.memory.updateMany.mock.calls[0][0].where).not.toHaveProperty('personaId');
  });

  it('retires facts after the commit when a memory changed', async () => {
    tx.memory.updateMany.mockResolvedValue({ count: 2 });

    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(mockPropagateDeletionToFacts).toHaveBeenCalledWith(prisma);
    expect(events).toEqual(['committed', 'facts']);
  });

  it('leaves facts alone when only pending rows went', async () => {
    tx.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
  });

  it('rejects and retires no facts when a write fails', async () => {
    tx.memory.updateMany.mockRejectedValue(new Error('refused'));

    await expect(forgetUntriggeredMemories(prisma, SCOPE)).rejects.toThrow('refused');

    expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
  });

  it('logs counts only', async () => {
    tx.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });
    tx.memory.updateMany.mockResolvedValue({ count: 2 });
    tx.memory.count.mockResolvedValue(3);

    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { memoriesForgotten: 2, pendingDeleted: 1, pinnedKept: 3 },
      'Purged memories of turns without a trigger message'
    );
  });

  it('stays silent when every count is zero', async () => {
    await forgetUntriggeredMemories(prisma, SCOPE);

    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });
});
