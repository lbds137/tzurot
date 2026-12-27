/**
 * Unit tests for `settleDeferredUserRows`: lookup-budget capping, head-row
 * pruning progress vs un-wedging at 24h, locked-recheck map forwarding, 429
 * cooldown vs budget distinction, corrupt-metadata fallback, moved-after-deferral
 * vs moved-before-deferral clearing, sibling already-moved accounting, candidate
 * judging, original-id judging, batching, and error resilience.
 *
 * Full real-chain PGLite scenarios live in `deferredReposts.component.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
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
  mockUpdateDeferredAfterSweep,
  mockLoggerInfo,
  mockLoggerWarn,
  mockLoggerError,
} = vi.hoisted(() => ({
  mockFindDeferredRepostRows: vi.fn(),
  mockClearProxyRepostDeferrals: vi.fn(),
  mockForgetDeletedMessages: vi.fn(),
  mockMoveRowsToCopy: vi.fn(),
  mockUpdateDeferredAfterSweep: vi.fn(),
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
    updateDeferredAfterSweep: mockUpdateDeferredAfterSweep,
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
  createdAt = new Date(BASE),
  channelId = CHANNEL
): DeferredRepostRow {
  return {
    id,
    channelId,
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
    mockUpdateDeferredAfterSweep.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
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
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it('defaults now to Date.now() when omitted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const orig = sf(100);
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-default-now', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled });

    expect(result.forgotten).toBe(1);
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
  });

  it('stops without forgetting 24h+ rows behind row 0 when the per-sweep lookup budget is exhausted', async () => {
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
      makeRow('row-3', [sf(700), row3Orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: row3Orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(lookup).toHaveBeenCalledTimes(PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS);
    expect(result).toEqual({
      scanned: 3,
      kept: 0,
      forgotten: 1,
      stillDeferred: 2,
      cleared: 0,
    });
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(mockUpdateDeferredAfterSweep).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(prisma, ['row-1'], [], undefined, {
      expectedDeferralFirstId: new Map([['row-1', row1Orig]]),
    });
  });

  it('prunes ruled-out candidates and stamps checkedAt before returning BUDGET_EXHAUSTED when the oldest row has more candidates than the sweep budget', async () => {
    const oldDeferredAt = new Date(
      NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS - 1_000
    ).toISOString();
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS + 3 }, (_, i) =>
      sf(1000 + i * 100)
    );
    const orig = sf(0);
    const trailingOrig = sf(50);

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-big', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: candidates,
        copyMayFollow: false,
      }),
      makeRow('row-trailing-moved', [sf(60), trailingOrig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: trailingOrig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 0,
      stillDeferred: 2,
      cleared: 0,
    });
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-big',
      ruledOutIds: candidates.slice(0, PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS),
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('handles BUDGET_EXHAUSTED during original lookup on head row (forgets at 24h with 0 pruned, prunes and stops when >=1 pruned)', async () => {
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS }, (_, i) =>
      sf(1000 + i * 100)
    );
    const orig = sf(0);

    lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });
    mockFindDeferredRepostRows.mockResolvedValueOnce([
      makeRow('row-orig-budget-stuck', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: candidates,
        copyMayFollow: true,
      }),
    ]);

    const stuckResult = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });
    expect(stuckResult).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });

    vi.clearAllMocks();
    mockForgetDeletedMessages.mockImplementation((_p, ids: string[]) =>
      Promise.resolve(ids.length)
    );
    mockUpdateDeferredAfterSweep.mockResolvedValue(undefined);
    lookup.mockImplementation(async id =>
      id === candidates[0] ? { kind: 'not-found' } : { kind: 'unavailable', rateLimited: false }
    );
    mockFindDeferredRepostRows.mockResolvedValueOnce([
      makeRow('row-orig-budget-pruned', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: candidates,
        copyMayFollow: true,
      }),
    ]);

    const prunedResult = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });
    expect(prunedResult).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-orig-budget-pruned',
      ruledOutIds: [candidates[0]],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
  });

  it('skips original lookup when a candidate matches, runs original lookup when copyMayFollow is true, and forgets immediately with 0 lookups when copyMayFollow is false and candidateCopyIds is empty', async () => {
    const recent = new Date(NOW - 60_000).toISOString();
    const orig1 = sf(100);
    const copy1 = sf(150);
    const orig2 = sf(200);
    const ruledOut2 = sf(220);
    const copy2 = sf(250);
    const orig3 = sf(300);

    lookup.mockImplementation(async (id: string): Promise<ProxyMessageLookupResult> => {
      if (id === copy1) {
        return { kind: 'found', copyId: copy1, originalId: orig1 };
      }
      if (id === orig2) {
        return { kind: 'found', copyId: copy2, originalId: orig2 };
      }
      return { kind: 'not-found' };
    });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-cand-matched', [orig1], {
        deferredAt: recent,
        deferredMessageId: orig1,
        candidateCopyIds: [copy1],
        copyMayFollow: true,
      }),
      makeRow('row-may-follow-fallback', [orig2], {
        deferredAt: recent,
        deferredMessageId: orig2,
        candidateCopyIds: [ruledOut2],
        copyMayFollow: true,
      }),
      makeRow('row-closed-empty-cands', [orig3], {
        deferredAt: recent,
        deferredMessageId: orig3,
        candidateCopyIds: [],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 3,
      kept: 2,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(mockMoveRowsToCopy).toHaveBeenCalledWith(prisma, {
      channelId: CHANNEL,
      originalId: orig1,
      copyId: copy1,
    });
    expect(lookup).not.toHaveBeenCalledWith(orig1);
    expect(lookup).toHaveBeenCalledWith(orig2);
    expect(lookup).not.toHaveBeenCalledWith(orig3);
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-closed-empty-cands'],
      [],
      undefined,
      { expectedDeferralFirstId: new Map([['row-closed-empty-cands', orig3]]) }
    );
  });

  it('forgets a <24h row with copyMayFollow=false and empty candidateCopyIds immediately with 0 lookups', async () => {
    const recent = new Date(NOW - 60_000).toISOString();
    const orig = sf(100);
    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-empty-closed', [orig], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-empty-closed'],
      [],
      undefined,
      { expectedDeferralFirstId: new Map([['row-empty-closed', orig]]) }
    );
  });

  it('forgets the oldest 24h+ row when budget is exhausted with zero pruning progress so it cannot wedge the queue', async () => {
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS + 2 }, (_, i) =>
      sf(1000 + i * 100)
    );
    const orig = sf(0);
    const secondOrig = sf(500);
    lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-stuck-head', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: candidates,
        copyMayFollow: false,
      }),
      makeRow('row-behind', [secondOrig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: secondOrig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 1,
      stillDeferred: 1,
      cleared: 0,
    });
    expect(mockUpdateDeferredAfterSweep).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-stuck-head'],
      [],
      undefined,
      { expectedDeferralFirstId: new Map([['row-stuck-head', orig]]) }
    );
  });

  it('does not forget the oldest <24h row when budget is exhausted with zero pruning progress, and stamps checkedAt', async () => {
    const recentDeferredAt = new Date(
      NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS + 1
    ).toISOString();
    const candidates = Array.from({ length: PROXY_REPOST.DEFERRED_SWEEP_MAX_LOOKUPS + 2 }, (_, i) =>
      sf(1000 + i * 100)
    );
    const orig = sf(0);
    lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: false });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-young-head', [orig], {
        deferredAt: recentDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: candidates,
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
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-young-head',
      ruledOutIds: [],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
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
      undefined,
      {
        expectedDeferralFirstId: new Map([
          ['row-1', orig1],
          ['row-2', orig2],
        ]),
      }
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
      makeRow('row-rescued', [copy1, orig1], {
        deferredAt: recent,
        deferredMessageId: orig1,
        candidateCopyIds: [copy1],
        copyMayFollow: false,
      }),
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
      undefined,
      { expectedDeferralFirstId: new Map([['row-already-moved-then-deleted', copy2]]) }
    );
  });

  it('skips a sibling row in the same channel once an earlier row moves the message (zero extra lookup or moveRowsToCopy) while still judging a different channel', async () => {
    const orig = sf(100);
    const copy = sf(200);
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const otherChannel = '900000000000000099';
    lookup.mockResolvedValue({ kind: 'found', copyId: copy, originalId: orig });
    mockMoveRowsToCopy.mockResolvedValueOnce(2).mockResolvedValueOnce(1);

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-char-1', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: [copy],
        copyMayFollow: false,
      }),
      makeRow('row-char-2', [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow(
        'row-other-channel',
        [orig],
        {
          deferredAt: oldDeferredAt,
          deferredMessageId: orig,
          candidateCopyIds: [copy],
          copyMayFollow: false,
        },
        new Date(BASE),
        otherChannel
      ),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 3,
      kept: 2,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 1,
    });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(mockMoveRowsToCopy).toHaveBeenCalledTimes(2);
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('counts a row as cleared without calling clearProxyRepostDeferrals when moveRowsToCopy returns 0, and skips its same-channel sibling', async () => {
    const orig = sf(100);
    const copy = sf(200);
    const recent = new Date(NOW - 60_000).toISOString();
    lookup.mockResolvedValue({ kind: 'found', copyId: copy, originalId: orig });
    mockMoveRowsToCopy.mockResolvedValueOnce(0);

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-already-moved-1', [orig], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [copy],
        copyMayFollow: false,
      }),
      makeRow('row-already-moved-2', [orig], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 0,
      stillDeferred: 0,
      cleared: 2,
    });
    expect(mockMoveRowsToCopy).toHaveBeenCalledTimes(1);
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('judges a corrupt deferral on an already-moved [copy, orig] row normally and forgets past 24h instead of falsely clearing', async () => {
    const orig = sf(100);
    const copy = sf(200);
    const oldCreatedAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS);
    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-corrupt-moved', [copy, orig], { deferredAt: 'not-a-date' }, oldCreatedAt),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(lookup).toHaveBeenCalledWith(copy);
    expect(mockClearProxyRepostDeferrals).not.toHaveBeenCalled();
    expect(result).toEqual({
      scanned: 1,
      kept: 0,
      forgotten: 1,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-corrupt-moved'],
      [],
      undefined,
      { expectedDeferralFirstId: new Map([['row-corrupt-moved', copy]]) }
    );
  });

  it('falls back to row.discordMessageId[0] as expectedFirstMessageId when deferredMessageId is absent on sweep updates', async () => {
    const orig = sf(100);
    const ruledOutCopy = sf(200);
    const recent = new Date(NOW - 60_000).toISOString();
    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-no-deferred-id', [orig], {
        deferredAt: recent,
        candidateCopyIds: [ruledOutCopy],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result.stillDeferred).toBe(1);
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-no-deferred-id',
      ruledOutIds: [ruledOutCopy],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
  });

  it('picks the newest valid Discord id (skipping invalid ids) and stays undecided when no valid id exists', async () => {
    const older = sf(100);
    const newer = sf(300);
    const copy = sf(400);
    const recent = new Date(NOW - 60_000).toISOString();
    lookup.mockImplementation(async id =>
      id === newer ? { kind: 'found', copyId: copy, originalId: newer } : { kind: 'not-found' }
    );

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-mixed-ids', ['bad', older, newer, ''], {
        deferredAt: recent,
        deferredMessageId: 'bad',
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-no-valid-ids', ['bad', ''], {
        deferredAt: recent,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(newer);
    expect(settled.get(copy)).toEqual({ originalId: newer });
    expect(mockMoveRowsToCopy).toHaveBeenCalledWith(prisma, {
      channelId: CHANNEL,
      originalId: newer,
      copyId: copy,
    });
    expect(result).toEqual({
      scanned: 2,
      kept: 1,
      forgotten: 0,
      stillDeferred: 1,
      cleared: 0,
    });
    // row-no-valid-ids made 0 lookups -> must not stamp lastCheckedAt.
    expect(mockUpdateDeferredAfterSweep).not.toHaveBeenCalled();
  });

  it('rules out candidates settled for another original, candidates already on the row, and keeps non-exact matches undecided', async () => {
    const orig = sf(100);
    const otherOrig = sf(50);
    const otherCopy = sf(200);
    const alreadyOnRowCopy = sf(300);
    const nonExactCandidate = sf(400);
    const mismatchCopy = sf(500);
    const recent = new Date(NOW - 60_000).toISOString();

    lookup.mockImplementation(async (id: string): Promise<ProxyMessageLookupResult> => {
      if (id === otherCopy) {
        return { kind: 'found', copyId: otherCopy, originalId: otherOrig };
      }
      if (id === alreadyOnRowCopy) {
        return { kind: 'found', copyId: alreadyOnRowCopy, originalId: orig };
      }
      if (id === nonExactCandidate) {
        return { kind: 'found', copyId: mismatchCopy, originalId: orig };
      }
      return { kind: 'not-found' };
    });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-candidates', [orig, alreadyOnRowCopy], {
        deferredAt: recent,
        deferredMessageId: orig,
        candidateCopyIds: [otherCopy, alreadyOnRowCopy, nonExactCandidate],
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
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-candidates',
      ruledOutIds: [otherCopy, alreadyOnRowCopy],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
    expect(mockMoveRowsToCopy).not.toHaveBeenCalled();
  });

  it('treats invalid, self-referencing, already-present, or foreign original-id answers as undecided', async () => {
    const orig1 = sf(100);
    const orig2 = sf(200);
    const orig3 = sf(300);
    const orig4 = sf(400);
    const existingCopy = sf(350);
    const recent = new Date(NOW - 60_000).toISOString();

    lookup.mockImplementation(async (id: string): Promise<ProxyMessageLookupResult> => {
      if (id === orig1) {
        return { kind: 'found', copyId: 'not-a-snowflake', originalId: orig1 };
      }
      if (id === orig2) {
        return { kind: 'found', copyId: orig2, originalId: orig2 };
      }
      if (id === orig3) {
        return { kind: 'found', copyId: existingCopy, originalId: orig3 };
      }
      if (id === orig4) {
        return { kind: 'found', copyId: sf(900), originalId: sf(800) };
      }
      return { kind: 'not-found' };
    });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('r1', [orig1], {
        deferredAt: recent,
        deferredMessageId: orig1,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('r2', [orig2], {
        deferredAt: recent,
        deferredMessageId: orig2,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('r3', [orig3, existingCopy], {
        deferredAt: recent,
        deferredMessageId: orig3,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('r4', [orig4], {
        deferredAt: recent,
        deferredMessageId: orig4,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 4,
      kept: 0,
      forgotten: 0,
      stillDeferred: 4,
      cleared: 0,
    });
    expect(mockMoveRowsToCopy).not.toHaveBeenCalled();
    expect(settled.get('not-a-snowflake')).toBeNull();
    expect(settled.get(orig2)).toBeNull();
    expect(settled.get(existingCopy)).toBeNull();
    expect(settled.get(sf(900))).toBeNull();
  });

  it('respects the exact DEFERRED_SETTLE_AFTER_MS age boundary and forgets immediately when !undecided && !copyMayFollow', async () => {
    const origBefore = sf(100);
    const origAt = sf(200);
    const origRuledOut = sf(300);
    const ruledOutCopy = sf(350);

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-just-under-24h', [origBefore], {
        deferredAt: new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS + 1).toISOString(),
        deferredMessageId: origBefore,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-at-24h', [origAt], {
        deferredAt: new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString(),
        deferredMessageId: origAt,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-ruled-out-young', [origRuledOut], {
        deferredAt: new Date(NOW - 60_000).toISOString(),
        deferredMessageId: origRuledOut,
        candidateCopyIds: [ruledOutCopy],
        copyMayFollow: false,
      }),
    ]);

    const result = await settleDeferredUserRows({ prisma, lookup, settled, now: NOW });

    expect(result).toEqual({
      scanned: 3,
      kept: 0,
      forgotten: 2,
      stillDeferred: 1,
      cleared: 0,
    });
    // row-ruled-out-young had candidateCopyIds and copyMayFollow: false -> must NOT call judgeByOriginal on origRuledOut!
    expect(lookup).not.toHaveBeenCalledWith(origRuledOut);
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      prisma,
      ['row-at-24h', 'row-ruled-out-young'],
      [],
      undefined,
      {
        expectedDeferralFirstId: new Map([
          ['row-at-24h', origAt],
          ['row-ruled-out-young', origRuledOut],
        ]),
      }
    );
  });

  it('prunes ruled-out candidates and stamps checkedAt on a still-deferred row, logging warn without failing if update throws', async () => {
    const orig = sf(0);
    const ruledOutCopy = sf(1_000);
    const undecidedCopy = sf(2_000);
    const recent = new Date(NOW - 5 * 60_000).toISOString();
    const pruneErr = new Error('prune lock timeout');
    mockUpdateDeferredAfterSweep.mockRejectedValueOnce(pruneErr);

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
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-1',
      ruledOutIds: [ruledOutCopy],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig,
    });
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      { err: pruneErr, messageId: 'row-1' },
      'Failed to update deferred proxy-repost metadata'
    );
  });

  it('stamps checkedAt only on rows that made lookups and skips update on rows skipped by 429 cooldown', async () => {
    const orig1 = sf(100);
    const orig2 = sf(200);
    const recent = new Date(NOW - 60_000).toISOString();
    const rateLimit: RateLimitState = { until: 0 };
    lookup.mockResolvedValue({ kind: 'unavailable', rateLimited: true });

    mockFindDeferredRepostRows.mockResolvedValue([
      makeRow('row-checked', [orig1], {
        deferredAt: recent,
        deferredMessageId: orig1,
        candidateCopyIds: [],
        copyMayFollow: true,
      }),
      makeRow('row-cooldown-skipped', [orig2], {
        deferredAt: recent,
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

    expect(result).toEqual({
      scanned: 2,
      kept: 0,
      forgotten: 0,
      stillDeferred: 2,
      cleared: 0,
    });
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledTimes(1);
    expect(mockUpdateDeferredAfterSweep).toHaveBeenCalledWith(prisma, {
      rowId: 'row-checked',
      ruledOutIds: [],
      checkedAt: new Date(NOW).toISOString(),
      expectedFirstMessageId: orig1,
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

  it('batches goneIds by SYNC_LIMITS.MAX_MESSAGE_BATCH and forwards editHooks + expectedDeferralFirstId', async () => {
    const total = SYNC_LIMITS.MAX_MESSAGE_BATCH + 1;
    const oldDeferredAt = new Date(NOW - PROXY_REPOST.DEFERRED_SETTLE_AFTER_MS).toISOString();
    const rateLimit: RateLimitState = { until: NOW + 60_000 };
    const editHooks = {
      writeMemoryContent: vi.fn().mockResolvedValue(true),
      enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
    };
    const rows = Array.from({ length: total }, (_, i) => {
      const orig = sf(i + 1);
      return makeRow(`row-${i}`, [orig], {
        deferredAt: oldDeferredAt,
        deferredMessageId: orig,
        candidateCopyIds: [],
        copyMayFollow: true,
      });
    });
    mockFindDeferredRepostRows.mockResolvedValue(rows);

    const result = await settleDeferredUserRows({
      prisma,
      lookup,
      settled,
      rateLimit,
      editHooks,
      now: NOW,
    });

    expect(result).toEqual({
      scanned: total,
      kept: 0,
      forgotten: total,
      stillDeferred: 0,
      cleared: 0,
    });
    expect(mockForgetDeletedMessages).toHaveBeenCalledTimes(2);
    expect(mockForgetDeletedMessages.mock.calls[0][1]).toHaveLength(SYNC_LIMITS.MAX_MESSAGE_BATCH);
    expect(mockForgetDeletedMessages.mock.calls[0][3]).toBe(editHooks);
    expect(mockForgetDeletedMessages.mock.calls[1][1]).toEqual([`row-${total - 1}`]);
    expect(mockForgetDeletedMessages.mock.calls[1][3]).toBe(editHooks);
    const passedOptions = mockForgetDeletedMessages.mock.calls[0][4] as {
      expectedDeferralFirstId: Map<string, string | undefined>;
    };
    expect(passedOptions.expectedDeferralFirstId.size).toBe(total);
    expect(passedOptions.expectedDeferralFirstId.get('row-0')).toBe(sf(1));
  });
});
