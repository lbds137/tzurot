/**
 * Unit tests for `proxyRepostDeferralStore`: checking, parsing, merging,
 * recording, and pruning `message_metadata.proxyRepostDeferral`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type ProxyRepostDeferral } from '@tzurot/common-types/types/schemas/message';

const { mockLockHistoryRows, mockMergeMessageMetadata } = vi.hoisted(() => ({
  mockLockHistoryRows: vi.fn(),
  mockMergeMessageMetadata: vi.fn(),
}));

vi.mock('./lockHistoryRows.js', () => ({
  lockHistoryRows: mockLockHistoryRows,
}));

vi.mock('./messageMetadataMerge.js', () => ({
  mergeMessageMetadata: mockMergeMessageMetadata,
}));

import {
  filterLockedDeferredRows,
  hasProxyRepostDeferralKey,
  mergeProxyRepostDeferral,
  parseProxyRepostDeferral,
  recordProxyRepostDeferrals,
  updateDeferredAfterSweep,
} from './proxyRepostDeferralStore.js';

const sf = (n: number) => String(100000000000000000n + BigInt(n));

function makePrisma() {
  const tx = {
    conversationHistory: {
      findMany: vi.fn().mockResolvedValue([]),
    },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
  };
  return { prisma, tx };
}

describe('hasProxyRepostDeferralKey', () => {
  it('returns false for null, undefined, primitives, arrays, functions, and objects without the own key', () => {
    expect(hasProxyRepostDeferralKey(null)).toBe(false);
    expect(hasProxyRepostDeferralKey(undefined)).toBe(false);
    expect(hasProxyRepostDeferralKey('str')).toBe(false);
    expect(hasProxyRepostDeferralKey(123)).toBe(false);
    expect(hasProxyRepostDeferralKey(true)).toBe(false);
    expect(hasProxyRepostDeferralKey([])).toBe(false);
    expect(hasProxyRepostDeferralKey(Object.assign([], { proxyRepostDeferral: {} }))).toBe(false);
    expect(hasProxyRepostDeferralKey(Object.assign(() => {}, { proxyRepostDeferral: {} }))).toBe(
      false
    );
    expect(hasProxyRepostDeferralKey({})).toBe(false);
    expect(hasProxyRepostDeferralKey({ other: 1 })).toBe(false);
    expect(hasProxyRepostDeferralKey(Object.create({ proxyRepostDeferral: {} }))).toBe(false);
  });

  it('returns true for plain objects carrying an own proxyRepostDeferral key (valid or corrupt)', () => {
    expect(hasProxyRepostDeferralKey({ proxyRepostDeferral: 'corrupt' })).toBe(true);
    expect(hasProxyRepostDeferralKey({ proxyRepostDeferral: undefined })).toBe(true);
    expect(
      hasProxyRepostDeferralKey({
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          candidateCopyIds: [],
          copyMayFollow: true,
        },
      })
    ).toBe(true);
  });
});

describe('parseProxyRepostDeferral', () => {
  it('returns null for absent, primitive, array, function, or invalid metadata', () => {
    const valid: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T12:00:00.000Z',
      candidateCopyIds: [],
      copyMayFollow: true,
    };
    expect(parseProxyRepostDeferral(null)).toBeNull();
    expect(parseProxyRepostDeferral(undefined)).toBeNull();
    expect(parseProxyRepostDeferral('str')).toBeNull();
    expect(parseProxyRepostDeferral(123)).toBeNull();
    expect(parseProxyRepostDeferral(true)).toBeNull();
    expect(parseProxyRepostDeferral([])).toBeNull();
    expect(parseProxyRepostDeferral(Object.assign([], { proxyRepostDeferral: valid }))).toBeNull();
    expect(
      parseProxyRepostDeferral(Object.assign(() => {}, { proxyRepostDeferral: valid }))
    ).toBeNull();
    expect(parseProxyRepostDeferral({})).toBeNull();
    expect(parseProxyRepostDeferral({ other: 1 })).toBeNull();
    expect(
      parseProxyRepostDeferral({
        proxyRepostDeferral: { deferredAt: 'invalid', candidateCopyIds: [], copyMayFollow: true },
      })
    ).toBeNull();
  });

  it('parses a valid deferral', () => {
    const deferral: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T12:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [sf(2)],
      copyMayFollow: false,
    };
    expect(parseProxyRepostDeferral({ proxyRepostDeferral: deferral })).toEqual(deferral);
  });
});

describe('mergeProxyRepostDeferral', () => {
  it('handles existing === null with and without deferredMessageId and deduplicates incoming ids', () => {
    const withoutId = mergeProxyRepostDeferral(null, {
      deferredAt: '2026-06-01T10:00:00.000Z',
      candidateCopyIds: [sf(1), sf(1), sf(2)],
      copyMayFollow: true,
    });
    expect(withoutId).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      candidateCopyIds: [sf(1), sf(2)],
      copyMayFollow: true,
    });
    expect('deferredMessageId' in withoutId).toBe(false);
    expect('lastCheckedAt' in withoutId).toBe(false);

    const withId = mergeProxyRepostDeferral(null, {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(9),
      lastCheckedAt: '2026-06-01T10:30:00.000Z',
      candidateCopyIds: [],
      copyMayFollow: false,
    });
    expect(withId).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(9),
      lastCheckedAt: '2026-06-01T10:30:00.000Z',
      candidateCopyIds: [],
      copyMayFollow: false,
    });
  });

  it('preserves earliest deferredAt, existing deferredMessageId, and existing lastCheckedAt (backfilling from incoming when absent)', () => {
    const existing: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      lastCheckedAt: '2026-06-01T10:30:00.000Z',
      candidateCopyIds: [sf(2)],
      copyMayFollow: true,
    };
    const incoming: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T11:00:00.000Z',
      deferredMessageId: sf(99),
      lastCheckedAt: '2026-06-01T11:30:00.000Z',
      candidateCopyIds: [sf(2), sf(3)],
      copyMayFollow: false,
    };

    expect(mergeProxyRepostDeferral(existing, incoming)).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      lastCheckedAt: '2026-06-01T10:30:00.000Z',
      candidateCopyIds: [sf(2), sf(3)],
      copyMayFollow: false,
    });

    const existingWithoutChecked: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [sf(2)],
      copyMayFollow: true,
    };
    expect(mergeProxyRepostDeferral(existingWithoutChecked, incoming).lastCheckedAt).toBe(
      '2026-06-01T11:30:00.000Z'
    );
  });

  it.each([
    [null, true, true],
    [null, false, false],
    [true, true, true],
    [true, false, false],
    [false, true, false],
    [false, false, false],
  ] as const)(
    'computes copyMayFollow for existing=%s and incoming=%s -> %s',
    (existingFlag, incomingFlag, expected) => {
      const existing: ProxyRepostDeferral | null =
        existingFlag === null
          ? null
          : {
              deferredAt: '2026-06-01T10:00:00.000Z',
              candidateCopyIds: [],
              copyMayFollow: existingFlag,
            };
      const merged = mergeProxyRepostDeferral(existing, {
        deferredAt: '2026-06-01T11:00:00.000Z',
        deferredMessageId: sf(1),
        candidateCopyIds: [],
        copyMayFollow: incomingFlag,
      });
      expect(merged.copyMayFollow).toBe(expected);
    }
  );

  it('deduplicates and caps candidateCopyIds when combined or existing already hits DEFERRED_MAX_CANDIDATES', () => {
    const existingIds = Array.from({ length: 40 }, (_, i) => sf(i + 1));
    const incomingIds = Array.from({ length: 30 }, (_, i) => sf(i + 30));

    const combined = mergeProxyRepostDeferral(
      {
        deferredAt: '2026-06-01T10:00:00.000Z',
        candidateCopyIds: existingIds,
        copyMayFollow: true,
      },
      {
        deferredAt: '2026-06-01T11:00:00.000Z',
        candidateCopyIds: incomingIds,
        copyMayFollow: true,
      }
    );

    expect(combined.candidateCopyIds).toHaveLength(PROXY_REPOST.DEFERRED_MAX_CANDIDATES);
    expect(new Set(combined.candidateCopyIds).size).toBe(PROXY_REPOST.DEFERRED_MAX_CANDIDATES);
    expect(combined.candidateCopyIds.slice(0, 40)).toEqual(existingIds);

    const fullExisting = Array.from({ length: PROXY_REPOST.DEFERRED_MAX_CANDIDATES }, (_, i) =>
      sf(i + 1)
    );
    const alreadyFull = mergeProxyRepostDeferral(
      {
        deferredAt: '2026-06-01T10:00:00.000Z',
        candidateCopyIds: fullExisting,
        copyMayFollow: true,
      },
      {
        deferredAt: '2026-06-01T11:00:00.000Z',
        candidateCopyIds: [sf(999)],
        copyMayFollow: true,
      }
    );
    expect(alreadyFull.candidateCopyIds).toEqual(fullExisting);
  });
});

describe('recordProxyRepostDeferrals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockMergeMessageMetadata.mockResolvedValue('updated');
  });

  it('is a no-op when entries is empty', async () => {
    const { prisma } = makePrisma();
    await recordProxyRepostDeferrals(prisma as unknown as PrismaClient, []);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('locks sorted unique ids, queries bounded rows, skips deleted/moved/unchanged/unknown rows, and merges changed ones', async () => {
    const { prisma, tx } = makePrisma();
    const existingUnchanged: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(10),
      candidateCopyIds: [sf(11)],
      copyMayFollow: false,
    };
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-a',
        deletedAt: null,
        discordMessageId: [sf(1)],
        messageMetadata: null,
      },
      {
        id: 'row-b',
        deletedAt: new Date(),
        discordMessageId: [sf(2)],
        messageMetadata: null,
      },
      {
        id: 'row-c',
        deletedAt: null,
        discordMessageId: [sf(99), sf(3)],
        messageMetadata: null,
      },
      {
        id: 'row-d',
        deletedAt: null,
        discordMessageId: [sf(10)],
        messageMetadata: { proxyRepostDeferral: existingUnchanged },
      },
      {
        id: 'row-unknown',
        deletedAt: null,
        discordMessageId: [sf(77)],
        messageMetadata: null,
      },
    ]);

    await recordProxyRepostDeferrals(prisma as unknown as PrismaClient, [
      {
        rowId: 'row-d',
        deferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          deferredMessageId: sf(10),
          candidateCopyIds: [sf(11)],
          copyMayFollow: true,
        },
      },
      {
        rowId: 'row-b',
        deferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          deferredMessageId: sf(2),
          candidateCopyIds: [],
          copyMayFollow: true,
        },
      },
      {
        rowId: 'row-c',
        deferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          deferredMessageId: sf(3),
          candidateCopyIds: [],
          copyMayFollow: true,
        },
      },
      {
        rowId: 'row-a',
        deferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          deferredMessageId: sf(1),
          candidateCopyIds: [sf(5)],
          copyMayFollow: false,
        },
      },
    ]);

    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      mainPoolTransactionOptions()
    );
    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, ['row-a', 'row-b', 'row-c', 'row-d']);
    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-a', 'row-b', 'row-c', 'row-d'] } },
      select: {
        id: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 4,
    });
    expect(mockMergeMessageMetadata).toHaveBeenCalledTimes(1);
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-a',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T12:00:00.000Z',
          deferredMessageId: sf(1),
          candidateCopyIds: [sf(5)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
  });

  it('merges duplicate rowId entries before DB read and writes without mismatch skip when deferredMessageId is undefined', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-dup',
        deletedAt: null,
        discordMessageId: ['not-a-snowflake'],
        messageMetadata: null,
      },
    ]);

    await recordProxyRepostDeferrals(prisma as unknown as PrismaClient, [
      {
        rowId: 'row-dup',
        deferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          candidateCopyIds: [sf(2)],
          copyMayFollow: true,
        },
      },
      {
        rowId: 'row-dup',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          candidateCopyIds: [sf(3)],
          copyMayFollow: false,
        },
      },
    ]);

    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, ['row-dup']);
    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 1 })
    );
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-dup',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          candidateCopyIds: [sf(2), sf(3)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
  });

  it('writes whenever any existing deferral field changes (backfilled deferredMessageId, backfilled lastCheckedAt, copyMayFollow flip, added candidate, deduplicated element)', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-backfill-id',
        deletedAt: null,
        discordMessageId: [sf(1)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            candidateCopyIds: [sf(2)],
            copyMayFollow: false,
          },
        },
      },
      {
        id: 'row-backfill-checked',
        deletedAt: null,
        discordMessageId: [sf(11)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(11),
            candidateCopyIds: [sf(12)],
            copyMayFollow: false,
          },
        },
      },
      {
        id: 'row-flip-flag',
        deletedAt: null,
        discordMessageId: [sf(3)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(3),
            candidateCopyIds: [sf(4)],
            copyMayFollow: true,
          },
        },
      },
      {
        id: 'row-add-candidate',
        deletedAt: null,
        discordMessageId: [sf(5)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(5),
            candidateCopyIds: [sf(6)],
            copyMayFollow: false,
          },
        },
      },
      {
        id: 'row-same-len-diff-elem',
        deletedAt: null,
        discordMessageId: [sf(7)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(7),
            candidateCopyIds: [sf(8), sf(8)],
            copyMayFollow: false,
          },
        },
      },
    ]);

    await recordProxyRepostDeferrals(prisma as unknown as PrismaClient, [
      {
        rowId: 'row-backfill-id',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          deferredMessageId: sf(1),
          candidateCopyIds: [sf(2)],
          copyMayFollow: false,
        },
      },
      {
        rowId: 'row-backfill-checked',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          deferredMessageId: sf(11),
          lastCheckedAt: '2026-06-01T11:00:00.000Z',
          candidateCopyIds: [sf(12)],
          copyMayFollow: false,
        },
      },
      {
        rowId: 'row-flip-flag',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          deferredMessageId: sf(3),
          candidateCopyIds: [sf(4)],
          copyMayFollow: false,
        },
      },
      {
        rowId: 'row-add-candidate',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          deferredMessageId: sf(5),
          candidateCopyIds: [sf(60)],
          copyMayFollow: false,
        },
      },
      {
        rowId: 'row-same-len-diff-elem',
        deferral: {
          deferredAt: '2026-06-01T11:00:00.000Z',
          deferredMessageId: sf(7),
          candidateCopyIds: [sf(9)],
          copyMayFollow: false,
        },
      },
    ]);

    expect(mockMergeMessageMetadata).toHaveBeenCalledTimes(5);
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-backfill-checked',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(11),
          lastCheckedAt: '2026-06-01T11:00:00.000Z',
          candidateCopyIds: [sf(12)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-backfill-id',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(1),
          candidateCopyIds: [sf(2)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-flip-flag',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(3),
          candidateCopyIds: [sf(4)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-add-candidate',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(5),
          candidateCopyIds: [sf(6), sf(60)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-same-len-diff-elem',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(7),
          candidateCopyIds: [sf(8), sf(9)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral' }
    );
  });

  it('throws when mergeMessageMetadata returns failed', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      { id: 'row-a', deletedAt: null, discordMessageId: [sf(1)], messageMetadata: null },
    ]);
    mockMergeMessageMetadata.mockResolvedValueOnce('failed');

    await expect(
      recordProxyRepostDeferrals(prisma as unknown as PrismaClient, [
        {
          rowId: 'row-a',
          deferral: {
            deferredAt: '2026-06-01T12:00:00.000Z',
            deferredMessageId: sf(1),
            candidateCopyIds: [],
            copyMayFollow: true,
          },
        },
      ])
    ).rejects.toThrow(/Failed to merge proxyRepostDeferral/);
  });
});

describe('updateDeferredAfterSweep', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockMergeMessageMetadata.mockResolvedValue('updated');
  });

  it('is a no-op without opening a transaction when ruledOutIds is empty and checkedAt is undefined', async () => {
    const { prisma } = makePrisma();
    await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
      rowId: 'row-a',
      ruledOutIds: [],
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('stamps lastCheckedAt without pruning when ruledOutIds is empty and checkedAt is provided', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-stamp',
        deletedAt: null,
        discordMessageId: [sf(1)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(1),
            candidateCopyIds: [sf(2)],
            copyMayFollow: true,
          },
        },
      },
    ]);

    await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
      rowId: 'row-stamp',
      ruledOutIds: [],
      checkedAt: '2026-06-01T12:00:00.000Z',
      expectedFirstMessageId: sf(1),
    });

    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-stamp',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(1),
          lastCheckedAt: '2026-06-01T12:00:00.000Z',
          candidateCopyIds: [sf(2)],
          copyMayFollow: true,
        },
      },
      { operation: 'proxy-repost-deferral-sweep-update', bumpUpdatedAt: false }
    );
  });

  it('prunes ruled-out candidates and updates lastCheckedAt while preserving newer candidates and deferral metadata', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-a',
        deletedAt: null,
        discordMessageId: [sf(1)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(1),
            lastCheckedAt: '2026-06-01T11:00:00.000Z',
            candidateCopyIds: [sf(2), sf(3), sf(4)],
            copyMayFollow: false,
          },
        },
      },
    ]);

    await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
      rowId: 'row-a',
      ruledOutIds: [sf(2)],
      checkedAt: '2026-06-01T12:00:00.000Z',
      expectedFirstMessageId: sf(1),
    });

    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      mainPoolTransactionOptions()
    );
    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, ['row-a']);
    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: 'row-a' },
      select: {
        id: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 1,
    });
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-a',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(1),
          lastCheckedAt: '2026-06-01T12:00:00.000Z',
          candidateCopyIds: [sf(3), sf(4)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral-sweep-update', bumpUpdatedAt: false }
    );
  });

  it('prunes when expectedFirstMessageId and checkedAt are omitted, preserving existing lastCheckedAt or omitting absent optional fields', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany
      .mockResolvedValueOnce([
        {
          id: 'row-no-id',
          deletedAt: null,
          discordMessageId: [sf(99)],
          messageMetadata: {
            proxyRepostDeferral: {
              deferredAt: '2026-06-01T10:00:00.000Z',
              candidateCopyIds: [sf(2), sf(3)],
              copyMayFollow: true,
            },
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'row-keep-checked',
          deletedAt: null,
          discordMessageId: [sf(99)],
          messageMetadata: {
            proxyRepostDeferral: {
              deferredAt: '2026-06-01T10:00:00.000Z',
              lastCheckedAt: '2026-06-01T11:00:00.000Z',
              candidateCopyIds: [sf(2), sf(3)],
              copyMayFollow: true,
            },
          },
        },
      ]);

    await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
      rowId: 'row-no-id',
      ruledOutIds: [sf(2)],
    });
    const written1 = mockMergeMessageMetadata.mock.calls[0][2] as {
      proxyRepostDeferral: ProxyRepostDeferral;
    };
    expect(written1.proxyRepostDeferral).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      candidateCopyIds: [sf(3)],
      copyMayFollow: true,
    });
    expect('deferredMessageId' in written1.proxyRepostDeferral).toBe(false);
    expect('lastCheckedAt' in written1.proxyRepostDeferral).toBe(false);

    await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
      rowId: 'row-keep-checked',
      ruledOutIds: [sf(2)],
    });
    const written2 = mockMergeMessageMetadata.mock.calls[1][2] as {
      proxyRepostDeferral: ProxyRepostDeferral;
    };
    expect(written2.proxyRepostDeferral).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      lastCheckedAt: '2026-06-01T11:00:00.000Z',
      candidateCopyIds: [sf(3)],
      copyMayFollow: true,
    });
  });

  it('skips writing when the row is missing, deleted, moved, missing valid deferral, or neither candidates nor lastCheckedAt changed', async () => {
    const baseDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      lastCheckedAt: '2026-06-01T11:00:00.000Z',
      candidateCopyIds: [sf(2)],
      copyMayFollow: false,
    };

    const cases: {
      rows: unknown[];
      expectedFirstMessageId?: string;
      ruledOutIds: string[];
      checkedAt?: string;
    }[] = [
      { rows: [], expectedFirstMessageId: sf(1), ruledOutIds: [sf(2)] },
      {
        rows: [
          {
            id: 'row-deleted',
            deletedAt: new Date(),
            discordMessageId: [sf(1)],
            messageMetadata: { proxyRepostDeferral: baseDeferral },
          },
        ],
        expectedFirstMessageId: sf(1),
        ruledOutIds: [sf(2)],
      },
      {
        rows: [
          {
            id: 'row-moved',
            deletedAt: null,
            discordMessageId: [sf(99), sf(1)],
            messageMetadata: { proxyRepostDeferral: baseDeferral },
          },
        ],
        expectedFirstMessageId: sf(1),
        ruledOutIds: [sf(2)],
      },
      {
        rows: [
          {
            id: 'row-cleared',
            deletedAt: null,
            discordMessageId: [sf(1)],
            messageMetadata: {},
          },
        ],
        expectedFirstMessageId: sf(1),
        ruledOutIds: [sf(2)],
      },
      {
        rows: [
          {
            id: 'row-no-overlap',
            deletedAt: null,
            discordMessageId: [sf(1)],
            messageMetadata: { proxyRepostDeferral: baseDeferral },
          },
        ],
        expectedFirstMessageId: sf(1),
        ruledOutIds: [sf(999)],
      },
      {
        rows: [
          {
            id: 'row-same-checked-at',
            deletedAt: null,
            discordMessageId: [sf(1)],
            messageMetadata: { proxyRepostDeferral: baseDeferral },
          },
        ],
        expectedFirstMessageId: sf(1),
        ruledOutIds: [sf(999)],
        checkedAt: '2026-06-01T11:00:00.000Z',
      },
    ];

    for (const c of cases) {
      const { prisma, tx } = makePrisma();
      tx.conversationHistory.findMany.mockResolvedValueOnce(c.rows);
      await updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
        rowId: 'row-x',
        ruledOutIds: c.ruledOutIds,
        checkedAt: c.checkedAt,
        expectedFirstMessageId: c.expectedFirstMessageId,
      });
    }

    expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
  });

  it('throws when mergeMessageMetadata returns failed during sweep update', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'row-fail',
        deletedAt: null,
        discordMessageId: [sf(1)],
        messageMetadata: {
          proxyRepostDeferral: {
            deferredAt: '2026-06-01T10:00:00.000Z',
            deferredMessageId: sf(1),
            candidateCopyIds: [sf(2)],
            copyMayFollow: false,
          },
        },
      },
    ]);
    mockMergeMessageMetadata.mockResolvedValueOnce('failed');

    await expect(
      updateDeferredAfterSweep(prisma as unknown as PrismaClient, {
        rowId: 'row-fail',
        ruledOutIds: [sf(2)],
        expectedFirstMessageId: sf(1),
      })
    ).rejects.toThrow(/Failed to update proxyRepostDeferral/);
  });
});

describe('filterLockedDeferredRows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps live rows carrying proxyRepostDeferral with matching or unspecified first id, updating discordMessageId, and skips missing/deleted/cleared/moved rows', async () => {
    const { tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValue([
      {
        id: 'keep-match',
        deletedAt: null,
        discordMessageId: [sf(1), sf(10)],
        messageMetadata: { proxyRepostDeferral: { deferredAt: '2026-06-01T10:00:00.000Z' } },
      },
      {
        id: 'keep-undefined-expected',
        deletedAt: null,
        discordMessageId: [sf(2)],
        messageMetadata: { proxyRepostDeferral: 'corrupt' },
      },
      {
        id: 'skip-deleted',
        deletedAt: new Date(),
        discordMessageId: [sf(3)],
        messageMetadata: { proxyRepostDeferral: {} },
      },
      {
        id: 'skip-cleared',
        deletedAt: null,
        discordMessageId: [sf(4)],
        messageMetadata: {},
      },
      {
        id: 'skip-moved',
        deletedAt: null,
        discordMessageId: [sf(99), sf(5)],
        messageMetadata: { proxyRepostDeferral: {} },
      },
    ]);

    const rows = [
      { id: 'keep-match', discordMessageId: [sf(1)], extra: 'a' },
      { id: 'keep-undefined-expected', discordMessageId: ['old'], extra: 'b' },
      { id: 'skip-missing', discordMessageId: [sf(6)], extra: 'c' },
      { id: 'skip-deleted', discordMessageId: [sf(3)], extra: 'd' },
      { id: 'skip-cleared', discordMessageId: [sf(4)], extra: 'e' },
      { id: 'skip-moved', discordMessageId: [sf(5)], extra: 'f' },
    ];
    const expected = new Map<string, string | undefined>([
      ['keep-match', sf(1)],
      ['keep-undefined-expected', undefined],
      ['skip-missing', sf(6)],
      ['skip-deleted', sf(3)],
      ['skip-cleared', sf(4)],
      ['skip-moved', sf(5)],
    ]);

    const result = await filterLockedDeferredRows(
      tx as unknown as Parameters<typeof filterLockedDeferredRows>[0],
      rows,
      expected
    );

    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: {
        id: {
          in: [
            'keep-match',
            'keep-undefined-expected',
            'skip-missing',
            'skip-deleted',
            'skip-cleared',
            'skip-moved',
          ],
        },
      },
      select: {
        id: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 6,
    });
    expect(result).toEqual([
      { id: 'keep-match', discordMessageId: [sf(1), sf(10)], extra: 'a' },
      { id: 'keep-undefined-expected', discordMessageId: [sf(2)], extra: 'b' },
    ]);
  });
});
