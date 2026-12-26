/**
 * Unit tests for `settleDeferredUserRows`: lookup-budget capping, 429 cooldown
 * vs budget distinction, corrupt-metadata fallback, moved-after-deferral vs
 * moved-before-deferral clearing, candidate pruning, and error resilience.
 *
 * Full real-chain PGLite scenarios live in `deferredReposts.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PROXY_REPOST } from '@tzurot/common-types/constants/timing';
import {
  type ProxyMessageLookup,
  type ProxyMessageLookupResult,
} from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';
import { type DeferredRepostRow } from './messageMetadataMerge.js';
import { type RateLimitState, type SettledCopy } from './proxyReposts.js';

const {
  mockFindDeferredRepostRows,
  mockClearProxyRepostDeferrals,
  mockForgetDeletedMessages,
  mockMoveRowsToCopy,
  mockPruneDeferredCandidates,
  mockLoggerInfo,
  mockLoggerWarn,
  mockLoggerError,
} = vi.hoisted(() => ({
  mockFindDeferredRepostRows: vi.fn(),
  mockClearProxyRepostDeferrals: vi.fn(),
  mockForgetDeletedMessages: vi.fn(),
  mockMoveRowsToCopy: vi.fn(),
  mockPruneDeferredCandidates: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
}));

vi.mock('./messageMetadataMerge.js', () => ({
  findDeferredRepostRows: mockFindDeferredRepostRows,
  clearProxyRepostDeferrals: mockClearProxyRepostDeferrals,
}));

vi.mock('./forgetDeletedMessages.js', () => ({
  forgetDeletedMessages: mockForgetDeletedMessages,
}));

vi.mock('./proxyReposts.js', () => ({
  moveRowsToCopy: mockMoveRowsToCopy,
}));

vi.mock('./proxyRepostDeferralStore.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./proxyRepostDeferralStore.js')>();
  return {
    ...actual,
    pruneDeferredCandidates: mockPruneDeferredCandidates,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    }),
  };
});

import { settleDeferredUserRows } from './deferredReposts.js';

const NOW = Date.parse('2026-06-02T12:00:00.000Z');
const BASE = NOW - 2 * 60 * 60 * 1000;
const sf = (offsetMs: number) => String(msToSnowflake(BASE + offsetMs));
const CHANNEL = '900000000000000001';

function makeRow(
  id: string,
  discordMessageId: string[],
  deferral: unknown,
  createdAt = new Date(BASE)
): DeferredRepostRow {
  return {
    id,
    channelId: CHANNEL,
    discordMessageId,
    messageMetadata: deferral === undefined ? {} : { proxyRepostDeferral: deferral },
    createdAt,
  };
}

describe('settleDeferredUserRows (unit)', () => {
  let prisma: PrismaClient;
  let lookup: ReturnType<typeof vi.fn<ProxyMessageLookup>>;
  let settled: TTLCache<SettledCopy>;

  beforeEach(() => {
    vi.clearAllMocks();
    prisma = {} as unknown as PrismaClient;
    lookup = vi.fn<ProxyMessageLookup>().mockResolvedValue({ kind: 'not-found' });
    settled = new TTLCache<SettledCopy>({
      ttl: PROXY_REPOST.SETTLED_TTL_MS,
      maxSize: PROXY_REPOST.SETTLED_MAX_ENTRIES,
    });
    mockFindDeferredRepostRows.mockResolvedValue([]);
    mockClearProxyRepostDeferrals.mockResolvedValue(0);
    mockForgetDeletedMessages.mockImplementation((_p, ids: string[]) =>
      Promise.resolve(ids.length)
    );
    mockMoveRowsToCopy.mockResolvedValue(1);
    mockPruneDeferredCandidates.mockResolvedValue(undefined);
  });

  it('returns zero counts immediately when no deferred rows exist', async () => {
    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 0,
      kept: 0,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(mockFindDeferredRepostRows).toHaveBeenCalledWith(
      prisma,
      PROXY_REPOST.DEFERRED_SWEEP_BATCH_SIZE
    );
    expect(lookup).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('stops without forgetting 24h+ rows when the per-sweep lookup budget is exhausted', async () => {
    const oldDeferredAt = new Date(
      NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS - 1_000
    ).toISOString();
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS }, (_, i) =>
      sf(1000 + i * 100)
    );
    const row1Orig = sf(0);
    const row2Orig = sf(500);
    const row3Orig = sf(600);

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-1', [row1Orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: row1Orig,
        candidateCopyIds: candidates,
        copyMayFollow: false,
      }),
      makeRow('row-2', [row2Orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: row2Orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-3', [row3Orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: row3Orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    // Row 1 used all 10 lookups and had all candidates ruled out -> forgotten.
    // Row 2 hit the lookup cap -> stops without forgetting Row 2 or Row 3.
    expect(lookup).toHaveBeenCalledTimes(PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS);
    expect(result).toEqual({
      scanned: 3,
      kept: 0,
      forgotten: 1,
      stillDeferred: 2,
      cleared: 0,
    });
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(prisma, ['row-1'], [], undefined);
  });

  it('forgets a >=24h row even when PluralKit is rate-limited (rate limit is not local budget)', async () => {
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const orig1 = sf(100);
    const orig2 = sf(200);
    const rateLimit: RateLimitState = { until: 0 };
    lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: true });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-1', [orig1], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig1,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-2', [orig2], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig2,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({
      prisma,
      lookup,
      settled,
      rateLimit,
      now: NOW,
    });

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(rateLimit.until).toBe(NOW + PROXY_REPOST.RATE_LIMIT_COOLDOWN_MS);
    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 2,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-1', 'row-2'],
      [],
      undefined
    );
  });

  it('clears rows moved after deferral, but does not clear rows already moved before deferral', async () => {
    const orig1 = sf(100);
    const copy1 = sf(200);
    const orig2 = sf(300);
    const copy2 = sf(400);
    const recent = new Date(NOW - 60_000).toISOString();
    const old = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();

    mockFindDeferredRepostRows.mockResolvedValue([
      // Moved AFTER deferral: deferredMessageId was orig1, now first id is copy1.
      makeRow('row-rescued', [copy1, orig1], {
        deferredAt: recent,
        deferredMessageId: orig1,
        candidateCopyIds: [copy1],
        copyMayFollow: false,
      }),
      // Already moved BEFORE deferral: deferredMessageId is copy2, still copy2.
      makeRow('row-already-moved-then-deleted', [copy2, orig2], {
        deferredAt: old,
        deferredMessageId: copy2,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 1,
    });
    expect(mockClearProxyRepostDeferrals).toHaveBeenCalledWith(prisma, ['row-rescued']);
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-already-moved-then-deleted'],
      [],
      undefined
    );
  });

  it('falls back to row.createdAt when stored proxyRepostDeferral is corrupt', async () => {
    const orig = sf(100);
    const oldCreatedAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS - 5_000);
    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-corrupt', [orig], { deferredAt: 'not-a-date' }, oldCreatedAt),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(lookup).toHaveBeenCalledWith(orig);
    expect(result).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
  });

  it('prunes ruled-out candidates on a still-deferred row while preserving undecided ones', async () => {
    const orig = sf(0);
    const ruledOutCopy = sf(1_000);
    const undecidedCopy = sf(2_000);
    const recent = new Date(NOW - 5 * 60_000).toISOString();

    lookup.mockImplementation(async (id: string): Promise<ProxyMessageLookupResult> => {
      if (id === ruledOutCopy) {
        return { kind: 'not-found' };
      }
      return { kind: 'unavailable', rateLimited: false };
    });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-1', [orig], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [ruledOutCopy, undecidedCopy],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    expect(mockPruneDeferredCandidates).toHaveBeenCalledWith(prisma, {
      rowId: 'row-1',
      ruledOutIds: [ruledOutCopy],
      expectedFirstMessageId: orig,
    });
  });

  it('keeps row stillDeferred and logs error when moveRowsToCopy throws', async () => {
    const orig = sf(0);
    const copy = sf(1_000);
    const recent = new Date(NOW - 5 * 60_000).toISOString();
    lookup.mockResolvedValue({ kind: 'found', copyId: copy, originalId: orig });
    mockMoveRowsToCopy.mockRejectedValueOnce(new Error('lock timeout'));

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-1', [orig], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [copy],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: CHANNEL, messageId: 'row-1' }),
      'Failed to move deferred reposted message'
    );
  });

  it('forwards editHooks to forgetDeletedMessages', async () => {
    const orig = sf(0);
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const editHooks = {
      writeMemoryContent: vi.fn().mockResolvedValue(true),
      enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
    };

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-1', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    await settleDeferredUserRows({ prisma, lookup, settled, editHooks, now: NOW });

    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(prisma, ['row-1'], [], editHooks);
  });
});
