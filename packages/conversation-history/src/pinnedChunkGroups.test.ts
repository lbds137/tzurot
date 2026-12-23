import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  keepPinnedGroups,
  pinnedChunkGroups,
  pinnedGroupsWithin,
  PINNED_ROWS_TAKE,
} from './pinnedChunkGroups.js';

const page = (count: number, chunkGroupId: string) =>
  Array.from({ length: count }, () => ({ chunkGroupId }));

describe('pinnedChunkGroups', () => {
  const findMany = vi.fn();
  const prisma = { memory: { findMany } } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([]);
  });

  it('issues no query with neither groups nor messages', async () => {
    expect(await pinnedChunkGroups(prisma, [], [])).toEqual([]);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('reads the pinned chunks reachable through either input', async () => {
    findMany.mockResolvedValue([{ chunkGroupId: 'g1' }, { chunkGroupId: null }]);

    expect(await pinnedChunkGroups(prisma, ['g1'], [])).toEqual(['g1']);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        visibility: 'normal',
        isLocked: true,
        chunkGroupId: { not: null, notIn: [] },
        OR: [{ chunkGroupId: { in: ['g1'] } }, { messageIds: { hasSome: [] } }],
      },
      select: { chunkGroupId: true },
      orderBy: { id: 'asc' },
      take: PINNED_ROWS_TAKE,
    });
  });

  it('reads again after a full page, excluding the groups found', async () => {
    findMany
      .mockResolvedValueOnce(page(PINNED_ROWS_TAKE, 'g1'))
      .mockResolvedValueOnce(page(PINNED_ROWS_TAKE - 1, 'g2'));

    expect(await pinnedChunkGroups(prisma, [], ['d1'])).toEqual(['g1', 'g2']);

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0].where.chunkGroupId).toEqual({ not: null, notIn: ['g1'] });
  });
});

describe('pinnedGroupsWithin', () => {
  const findMany = vi.fn();
  const prisma = { memory: { findMany } } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([]);
  });

  it('reads within the reach, which cannot override the pin keys', async () => {
    findMany.mockResolvedValue([{ chunkGroupId: 'g1' }]);

    expect(
      await pinnedGroupsWithin(prisma, { channelId: 'c1', visibility: 'deleted', isLocked: false })
    ).toEqual(['g1']);

    expect(findMany).toHaveBeenCalledWith({
      where: {
        channelId: 'c1',
        visibility: 'normal',
        isLocked: true,
        chunkGroupId: { not: null, notIn: [] },
      },
      select: { chunkGroupId: true },
      orderBy: { id: 'asc' },
      take: PINNED_ROWS_TAKE,
    });
  });

  it('reads again after a full page, keeping the reach', async () => {
    findMany
      .mockResolvedValueOnce(page(PINNED_ROWS_TAKE, 'g1'))
      .mockResolvedValueOnce(page(1, 'g2'));

    expect(await pinnedGroupsWithin(prisma, { channelId: 'c1' })).toEqual(['g1', 'g2']);

    expect(findMany).toHaveBeenCalledTimes(2);
    expect(findMany.mock.calls[1][0].where).toMatchObject({
      channelId: 'c1',
      chunkGroupId: { not: null, notIn: ['g1'] },
    });
  });
});

describe('keepPinnedGroups', () => {
  it('keeps rows with no group beside those of unpinned groups', () => {
    expect(keepPinnedGroups(['g1'])).toEqual({
      OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: ['g1'] } }],
    });
  });
});
