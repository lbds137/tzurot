import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  CHUNK_PREFIX_LENGTH,
  chunkPrefix,
  findUntriggeredMemoryCandidates,
  UNTRIGGERED_CANDIDATES,
} from './untriggeredMemoryCandidates.js';

const NOW = new Date('2026-06-04T14:00:00.000Z');
const CREATED = new Date('2026-06-04T13:00:00.000Z');
const ROW = {
  content: 'r'.repeat(CHUNK_PREFIX_LENGTH + 5),
  channelId: 'channel-1',
  personaId: 'persona-1',
  personalityId: 'personality-1',
  createdAt: CREATED,
};
// Not the reply or its start, so each use is visible in the queries.
const PREFILTER = 'prefilter text';
const ORDER = [{ createdAt: 'asc' }, { id: 'asc' }];

describe('findUntriggeredMemoryCandidates', () => {
  const memoryFindMany = vi.fn();
  const pendingFindMany = vi.fn();
  const prisma = {
    memory: { findMany: memoryFindMany },
    pendingMemory: { findMany: pendingFindMany },
  } as unknown as PrismaClient;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    memoryFindMany.mockResolvedValue([{ id: 'm' }]);
    pendingFindMany.mockResolvedValue([{ id: 'p' }]);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads both tables, bounded, scoped to the reply', async () => {
    const result = await findUntriggeredMemoryCandidates(prisma, ROW, PREFILTER);

    expect(result).toEqual({ memories: [{ id: 'm' }], pendings: [{ id: 'p' }] });
    expect(memoryFindMany).toHaveBeenCalledWith({
      where: {
        personaId: 'persona-1',
        personalityId: 'personality-1',
        channelId: 'channel-1',
        visibility: 'normal',
        type: 'memory',
        isSummarized: false,
        messageIds: { isEmpty: true },
        createdAt: { gte: CREATED, lte: NOW },
        OR: [
          { content: { contains: PREFILTER } },
          {
            chunkGroupId: { not: null },
            content: { contains: ROW.content.slice(0, CHUNK_PREFIX_LENGTH) },
          },
        ],
      },
      select: { id: true, content: true, isLocked: true, chunkGroupId: true },
      orderBy: ORDER,
      take: UNTRIGGERED_CANDIDATES,
    });
    expect(pendingFindMany).toHaveBeenCalledWith({
      where: {
        personaId: 'persona-1',
        personalityId: 'personality-1',
        createdAt: { gte: CREATED, lte: NOW },
        metadata: { path: ['channelId'], equals: 'channel-1' },
        text: { contains: PREFILTER },
      },
      select: { id: true, text: true, metadata: true },
      orderBy: ORDER,
      take: UNTRIGGERED_CANDIDATES,
    });
  });

  it('escapes LIKE syntax in every searched value, after cutting the reply’s start', async () => {
    const head = 'r'.repeat(CHUNK_PREFIX_LENGTH - 1);
    await findUntriggeredMemoryCandidates(prisma, { ...ROW, content: `${head}%tail` }, 'a\\b 5%_');

    const escaped = 'a\\\\b 5\\%\\_';
    expect(memoryFindMany.mock.calls[0][0].where.OR).toEqual([
      { content: { contains: escaped } },
      { chunkGroupId: { not: null }, content: { contains: `${head}\\%` } },
    ]);
    expect(pendingFindMany.mock.calls[0][0].where.text).toEqual({ contains: escaped });
  });

  it('searches for a start that holds no half of a surrogate pair', async () => {
    const head = 'a'.repeat(CHUNK_PREFIX_LENGTH - 1);
    await findUntriggeredMemoryCandidates(prisma, { ...ROW, content: `${head}😀 tail` }, PREFILTER);

    expect(memoryFindMany.mock.calls[0][0].where.OR[1].content).toEqual({ contains: head });
  });

  it('reads the pending rows before the memories', async () => {
    await findUntriggeredMemoryCandidates(prisma, ROW, PREFILTER);

    expect(pendingFindMany.mock.invocationCallOrder[0]).toBeLessThan(
      memoryFindMany.mock.invocationCallOrder[0]
    );
  });

  it('leaves excluded rows out of both reads', async () => {
    await findUntriggeredMemoryCandidates(prisma, ROW, PREFILTER, {
      excludeMemoryIds: ['m-x'],
      excludePendingIds: ['p-x'],
    });

    expect(memoryFindMany.mock.calls[0][0].where.id).toEqual({ notIn: ['m-x'] });
    expect(pendingFindMany.mock.calls[0][0].where.id).toEqual({ notIn: ['p-x'] });
  });

  it('caps the createdAt window at maxCreatedAt when provided', async () => {
    const cap = new Date('2026-06-04T13:01:00.000Z');
    await findUntriggeredMemoryCandidates(prisma, ROW, PREFILTER, { maxCreatedAt: cap });

    expect(memoryFindMany.mock.calls[0][0].where.createdAt).toEqual({ gte: CREATED, lte: cap });
    expect(pendingFindMany.mock.calls[0][0].where.createdAt).toEqual({ gte: CREATED, lte: cap });
  });
});

describe('chunkPrefix', () => {
  it('drops a surrogate pair that straddles the cut', () => {
    expect(chunkPrefix(`${'a'.repeat(79)}😀 tail`)).toBe('a'.repeat(79));
  });

  it('keeps a surrogate pair that ends at the cut', () => {
    expect(chunkPrefix(`${'a'.repeat(78)}😀 tail`)).toBe(`${'a'.repeat(78)}😀`);
  });
});
