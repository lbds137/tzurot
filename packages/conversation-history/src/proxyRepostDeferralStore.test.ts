/**
 * Unit tests for `proxyRepostDeferralStore`: merging, recording, and pruning
 * `message_metadata.proxyRepostDeferral`.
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
  mergeProxyRepostDeferral,
  parseProxyRepostDeferral,
  pruneDeferredCandidates,
  recordProxyRepostDeferrals,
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

describe('parseProxyRepostDeferral', () => {
  it('returns null for absent, non-object, or invalid metadata', () => {
    expect(parseProxyRepostDeferral(null)).toBeNull();
    expect(parseProxyRepostDeferral(undefined)).toBeNull();
    expect(parseProxyRepostDeferral([])).toBeNull();
    expect(parseProxyRepostDeferral({})).toBeNull();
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
  it('preserves earliest deferredAt and existing deferredMessageId', () => {
    const existing: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [sf(2)],
      copyMayFollow: true,
    };
    const incoming: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T11:00:00.000Z',
      deferredMessageId: sf(99),
      candidateCopyIds: [sf(2), sf(3)],
      copyMayFollow: false,
    };

    expect(mergeProxyRepostDeferral(existing, incoming)).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [sf(2), sf(3)],
      copyMayFollow: false,
    });
  });

  it('keeps copyMayFollow false once established even if a later pass says true', () => {
    const existing: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T10:00:00.000Z',
      candidateCopyIds: [],
      copyMayFollow: false,
    };
    const incoming: ProxyRepostDeferral = {
      deferredAt: '2026-06-01T11:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [],
      copyMayFollow: true,
    };

    expect(mergeProxyRepostDeferral(existing, incoming)).toEqual({
      deferredAt: '2026-06-01T10:00:00.000Z',
      deferredMessageId: sf(1),
      candidateCopyIds: [],
      copyMayFollow: false,
    });
  });

  it('deduplicates and caps candidateCopyIds at DEFERRED_MAX_CANDIDATES', () => {
    const existingIds = Array.from({ length: 40 }, (_, i) => sf(i + 1));
    const incomingIds = Array.from({ length: 30 }, (_, i) => sf(i + 30));

    const merged = mergeProxyRepostDeferral(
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

    expect(merged.candidateCopyIds).toHaveLength(PROXY_REPOST.DEFERRED_MAX_CANDIDATES);
    expect(new Set(merged.candidateCopyIds).size).toBe(PROXY_REPOST.DEFERRED_MAX_CANDIDATES);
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

  it('locks sorted unique ids, skips deleted/moved/unchanged rows, and merges changed ones', async () => {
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
        discordMessageId: [sf(99), sf(3)], // concurrently moved since judgment
        messageMetadata: null,
      },
      {
        id: 'row-d',
        deletedAt: null,
        discordMessageId: [sf(10)],
        messageMetadata: { proxyRepostDeferral: existingUnchanged },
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

describe('pruneDeferredCandidates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockMergeMessageMetadata.mockResolvedValue('updated');
  });

  it('prunes ruled-out candidates while preserving newer candidates and deferral metadata', async () => {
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
            candidateCopyIds: [sf(2), sf(3), sf(4)],
            copyMayFollow: false,
          },
        },
      },
    ]);

    await pruneDeferredCandidates(prisma as unknown as PrismaClient, {
      rowId: 'row-a',
      ruledOutIds: [sf(2)],
      expectedFirstMessageId: sf(1),
    });

    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, ['row-a']);
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      tx,
      'row-a',
      {
        proxyRepostDeferral: {
          deferredAt: '2026-06-01T10:00:00.000Z',
          deferredMessageId: sf(1),
          candidateCopyIds: [sf(3), sf(4)],
          copyMayFollow: false,
        },
      },
      { operation: 'proxy-repost-deferral-prune' }
    );
  });

  it('skips pruning when the row was concurrently moved or deferral was cleared', async () => {
    const { prisma, tx } = makePrisma();
    tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-moved',
        deletedAt: null,
        discordMessageId: [sf(99), sf(1)],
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

    await pruneDeferredCandidates(prisma as unknown as PrismaClient, {
      rowId: 'row-moved',
      ruledOutIds: [sf(2)],
      expectedFirstMessageId: sf(1),
    });

    expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
  });
});
