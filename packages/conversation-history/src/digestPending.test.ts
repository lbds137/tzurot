import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { clearDigestsUsingRows, markDigestsPending } from './digestPending.js';

const { mockError } = vi.hoisted(() => ({ mockError: vi.fn() }));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mockError }),
  };
});

const NOW = new Date('2026-06-04T14:00:00.000Z');

describe('clearDigestsUsingRows', () => {
  const updateMany = vi.fn();
  const prisma = { personaPersonalityDigest: { updateMany } } as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    updateMany.mockResolvedValue({ count: 1 });
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes nothing without row ids', async () => {
    await clearDigestsUsingRows(prisma, { personalityId: 'personality-1', rowIds: [] });

    expect(updateMany).not.toHaveBeenCalled();
  });

  it('re-queues the personality digests that used any of the rows', async () => {
    await clearDigestsUsingRows(prisma, {
      personalityId: 'personality-1',
      rowIds: ['row-1', 'row-2'],
    });

    expect(updateMany).toHaveBeenCalledWith({
      where: { personalityId: 'personality-1', sourceRowIds: { hasSome: ['row-1', 'row-2'] } },
      data: {
        digestText: null,
        digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
        requestedAt: NOW,
      },
    });
  });

  it('logs ids and does not throw when the write fails', async () => {
    const err = new Error('db down');
    updateMany.mockRejectedValue(err);

    await expect(
      clearDigestsUsingRows(prisma, { personalityId: 'personality-1', rowIds: ['row-1'] })
    ).resolves.toBeUndefined();

    expect(mockError).toHaveBeenCalledWith(
      { err, personalityId: 'personality-1', rowIds: ['row-1'] },
      expect.any(String)
    );
  });
});

describe('markDigestsPending', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('nulls the digest text and re-queues the rows the where selects', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    const prisma = { personaPersonalityDigest: { updateMany } } as unknown as PrismaClient;

    const result = await markDigestsPending(prisma, {
      personaId: 'persona-1',
      personalityId: 'personality-1',
    });

    expect(result).toEqual({ count: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { personaId: 'persona-1', personalityId: 'personality-1' },
      data: {
        digestText: null,
        digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
        requestedAt: NOW,
      },
    });
  });
});
