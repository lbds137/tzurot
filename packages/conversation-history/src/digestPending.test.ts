import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import { markDigestsPending } from './digestPending.js';

const NOW = new Date('2026-06-04T14:00:00.000Z');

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
