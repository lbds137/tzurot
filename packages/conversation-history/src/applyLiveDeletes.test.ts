/**
 * Unit tests for `applyLiveDeletes` (T3, T4 partial/promotion/batching, T5, T6,
 * T8, T8b, idempotency, and error propagation).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

const {
  mockForgetDeletedMessages,
  mockLockHistoryRows,
  mockMergeMessageMetadata,
  mockJudgeMissingUserRows,
} = vi.hoisted(() => ({
  mockForgetDeletedMessages: vi.fn(),
  mockLockHistoryRows: vi.fn(),
  mockMergeMessageMetadata: vi.fn(),
  mockJudgeMissingUserRows: vi.fn(),
}));

vi.mock('./forgetDeletedMessages.js', () => ({
  forgetDeletedMessages: mockForgetDeletedMessages,
}));

vi.mock('./lockHistoryRows.js', () => ({
  lockHistoryRows: mockLockHistoryRows,
}));

vi.mock('./messageMetadataMerge.js', () => ({
  mergeMessageMetadata: mockMergeMessageMetadata,
}));

vi.mock('./proxyReposts.js', () => ({
  judgeMissingUserRows: mockJudgeMissingUserRows,
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { applyLiveDeletes, type ApplyLiveDeletesDeps } from './applyLiveDeletes.js';
import type { SettledCopy } from './proxyReposts.js';

const CHANNEL_ID = '900000000000000001';
const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');
const sf = (offsetSec: number): string => String(msToSnowflake(BASE_MS + offsetSec * 1000));

function makePrismaMock() {
  const tx = {
    conversationHistory: {
      findMany: vi.fn(),
    },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  };
  const prisma = {
    conversationHistory: {
      findMany: vi.fn(),
    },
    $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
  };
  return { prisma, tx };
}

function makeDeps(prisma: ReturnType<typeof makePrismaMock>['prisma']): ApplyLiveDeletesDeps {
  const lookup: ProxyMessageLookup = vi.fn().mockResolvedValue({ kind: 'not-found' });
  const settled = new TTLCache<SettledCopy>({
    ttl: PROXY_REPOST.SETTLED_TTL_MS,
    maxSize: PROXY_REPOST.SETTLED_MAX_ENTRIES,
  });
  return {
    prisma: prisma as unknown as PrismaClient,
    lookup,
    settled,
  };
}

describe('applyLiveDeletes (unit)', () => {
  let mocks: ReturnType<typeof makePrismaMock>;
  let deps: ApplyLiveDeletesDeps;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks = makePrismaMock();
    deps = makeDeps(mocks.prisma);
    mockForgetDeletedMessages.mockImplementation((_p, ids: string[]) =>
      Promise.resolve(ids.length)
    );
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockMergeMessageMetadata.mockResolvedValue('updated');
    mockJudgeMissingUserRows.mockResolvedValue({ kept: [], deferred: [], gone: [] });
  });

  it('returns zero counts and empty arrays when deletedMessageIds is empty', async () => {
    const result = await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [] });
    expect(result).toEqual({ forgotten: 0, needsEvidence: [], deferred: [], unmatched: [] });
    expect(mocks.prisma.conversationHistory.findMany).not.toHaveBeenCalled();
  });

  it('T3: forgets assistant rows across multiple characters in the channel and reports unknown ids as unmatched', async () => {
    const sharedId = sf(10);
    const unknownId = sf(11);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-char-a',
        role: MessageRole.Assistant,
        discordMessageId: [sharedId],
        messageMetadata: null,
      },
      {
        id: 'row-char-b',
        role: MessageRole.Assistant,
        discordMessageId: [sharedId],
        messageMetadata: null,
      },
    ]);

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [sharedId, sharedId, unknownId],
    });

    expect(result).toEqual({
      forgotten: 2,
      needsEvidence: [],
      deferred: [],
      unmatched: [unknownId],
    });
    expect(mocks.prisma.conversationHistory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          channelId: CHANNEL_ID,
          deletedAt: null,
          discordMessageId: { hasSome: [sharedId, unknownId] },
        },
        take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
      })
    );
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      deps.prisma,
      ['row-char-a', 'row-char-b'],
      [],
      undefined
    );
  });

  it('T4: batches assistant rows in chunks of MAX_REPLY_FORGETS_PER_PASS (50)', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({
      id: `row-${i}`,
      role: MessageRole.Assistant,
      discordMessageId: [sf(i + 1)],
      messageMetadata: null,
    }));
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce(rows);

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: rows.map(r => r.discordMessageId[0]),
    });

    expect(result.forgotten).toBe(60);
    expect(mockForgetDeletedMessages).toHaveBeenCalledTimes(2);
    expect(mockForgetDeletedMessages.mock.calls[0]?.[1]).toHaveLength(
      SYNC_LIMITS.MAX_REPLY_FORGETS_PER_PASS
    );
    expect(mockForgetDeletedMessages.mock.calls[1]?.[1]).toHaveLength(10);
  });

  it('T4: locks and merges partial-chunk deletedMessageIds, and promotes a row when a concurrent delete finished the remaining chunk', async () => {
    const id1 = sf(1);
    const id2 = sf(2);
    const id3 = sf(3);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-partial',
        role: MessageRole.Assistant,
        discordMessageId: [id1, id2, id3],
        messageMetadata: null,
      },
      {
        id: 'row-promoted',
        role: MessageRole.Assistant,
        discordMessageId: [id2, id3],
        messageMetadata: null,
      },
    ]);
    // Inside the transaction, row-partial still only has id1, while row-promoted
    // gained id3 from a concurrent chunk delete before the lock was acquired.
    mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-partial',
        role: MessageRole.Assistant,
        deletedAt: null,
        discordMessageId: [id1, id2, id3],
        messageMetadata: null,
      },
      {
        id: 'row-promoted',
        role: MessageRole.Assistant,
        deletedAt: null,
        discordMessageId: [id2, id3],
        messageMetadata: { deletedMessageIds: [id3] },
      },
    ]);

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [id1, id2],
    });

    expect(mockLockHistoryRows).toHaveBeenCalledWith(mocks.tx, ['row-partial', 'row-promoted']);
    expect(mockMergeMessageMetadata).toHaveBeenCalledTimes(1);
    expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
      mocks.tx,
      'row-partial',
      { deletedMessageIds: [id1, id2] },
      { operation: 'live-delete-partial-chunk' }
    );
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      deps.prisma,
      ['row-promoted'],
      [],
      undefined
    );
    expect(result).toEqual({
      forgotten: 1,
      needsEvidence: [],
      deferred: [id1, id2],
      unmatched: [],
    });
  });

  it('T5: returns needsEvidence for a user row when no evidence is supplied', async () => {
    const userId = sf(20);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-user',
        role: MessageRole.User,
        discordMessageId: [userId],
        messageMetadata: null,
      },
    ]);

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [userId],
    });

    expect(result).toEqual({
      forgotten: 0,
      needsEvidence: [userId],
      deferred: [],
      unmatched: [],
    });
    expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('T5: judges a user row with valid evidence and forgets it when verdict is gone', async () => {
    const userId = sf(20);
    const observedBefore = String(
      msToSnowflake(BASE_MS + 20_000 + PROXY_REPOST.REPOST_WINDOW_MS + 1)
    );
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-user',
        role: MessageRole.User,
        discordMessageId: [userId],
        messageMetadata: null,
      },
    ]);
    mockJudgeMissingUserRows.mockResolvedValueOnce({
      kept: [],
      deferred: [],
      gone: ['row-user'],
    });

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [userId],
      evidence: {
        observedBefore,
        complete: true,
        messages: [],
      },
    });

    expect(result).toEqual({
      forgotten: 1,
      needsEvidence: [],
      deferred: [],
      unmatched: [],
    });
    expect(mockJudgeMissingUserRows).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: CHANNEL_ID,
        rows: [{ id: 'row-user', discordMessageId: [userId] }],
        observedMessages: [],
        upperBound: BigInt(observedBefore) - 1n,
      })
    );
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      deps.prisma,
      ['row-user'],
      [],
      undefined
    );
  });

  it('T6: defers a user row when evidence is incomplete and does not reach the id, is empty & incomplete, or still contains the id', async () => {
    const idTarget = sf(10);
    const idNewer = sf(15);
    const observedBefore = sf(30);

    // Case 1: complete: false and oldest message in page is newer than idTarget
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      { id: 'u1', role: MessageRole.User, discordMessageId: [idTarget], messageMetadata: null },
    ]);
    const res1 = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [idTarget],
      evidence: {
        observedBefore,
        complete: false,
        messages: [{ discordMessageId: idNewer }],
      },
    });
    expect(res1).toEqual({ forgotten: 0, needsEvidence: [], deferred: [idTarget], unmatched: [] });
    expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();

    // Case 2: complete: false and empty messages
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      { id: 'u1', role: MessageRole.User, discordMessageId: [idTarget], messageMetadata: null },
    ]);
    const res2 = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [idTarget],
      evidence: { observedBefore, complete: false, messages: [] },
    });
    expect(res2).toEqual({ forgotten: 0, needsEvidence: [], deferred: [idTarget], unmatched: [] });
    expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();

    // Case 3: page still contains the reported id
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      { id: 'u1', role: MessageRole.User, discordMessageId: [idTarget], messageMetadata: null },
    ]);
    const res3 = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [idTarget],
      evidence: {
        observedBefore,
        complete: true,
        messages: [{ discordMessageId: idTarget }],
      },
    });
    expect(res3).toEqual({ forgotten: 0, needsEvidence: [], deferred: [idTarget], unmatched: [] });
    expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
  });

  it('T8: records kept and deferred verdicts from judgeMissingUserRows as deferred', async () => {
    const idKept = sf(10);
    const idDeferred = sf(11);
    const copyId = sf(12);
    const observedBefore = sf(30);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      { id: 'u-kept', role: MessageRole.User, discordMessageId: [idKept], messageMetadata: null },
      {
        id: 'u-deferred',
        role: MessageRole.User,
        discordMessageId: [idDeferred],
        messageMetadata: null,
      },
    ]);
    mockJudgeMissingUserRows.mockResolvedValueOnce({
      kept: ['u-kept'],
      deferred: ['u-deferred'],
      gone: [],
    });

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [idKept, idDeferred],
      evidence: {
        observedBefore,
        complete: true,
        messages: [
          { discordMessageId: copyId, foreignWebhook: { applicationId: PLURALKIT_APP_ID } },
        ],
      },
    });

    expect(result).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [idKept, idDeferred],
      unmatched: [],
    });
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
  });

  it('T8b: ignores original id on a moved user row without recording metadata, and judges copy id normally', async () => {
    const originalId = sf(10);
    const copyId = sf(11);

    // Reporting ONLY originalId: deferred, nothing written to metadata, not needsEvidence
    const movedRow = {
      id: 'moved-row',
      role: MessageRole.User,
      deletedAt: null,
      discordMessageId: [copyId, originalId],
      messageMetadata: null,
    };
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([movedRow]);
    mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([movedRow]);
    const resOriginal = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [originalId],
    });
    expect(resOriginal).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [originalId],
      unmatched: [],
    });
    expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();

    // Reporting copyId without evidence: asks for evidence on copyId
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([movedRow]);
    mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([movedRow]);
    const resCopy = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [copyId],
    });
    expect(resCopy).toEqual({
      forgotten: 0,
      needsEvidence: [copyId],
      deferred: [],
      unmatched: [],
    });
  });

  it('propagates errors when mergeMessageMetadata returns failed or forgetDeletedMessages throws', async () => {
    const id1 = sf(1);
    const id2 = sf(2);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-partial',
        role: MessageRole.Assistant,
        discordMessageId: [id1, id2],
        messageMetadata: null,
      },
    ]);
    mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-partial',
        role: MessageRole.Assistant,
        deletedAt: null,
        discordMessageId: [id1, id2],
        messageMetadata: null,
      },
    ]);
    mockMergeMessageMetadata.mockResolvedValueOnce('failed');

    await expect(
      applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [id1] })
    ).rejects.toThrow(/Failed to merge deletedMessageIds/);

    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-ready',
        role: MessageRole.Assistant,
        discordMessageId: [id1],
        messageMetadata: null,
      },
    ]);
    mockForgetDeletedMessages.mockRejectedValueOnce(new Error('db write failed'));

    await expect(
      applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [id1] })
    ).rejects.toThrow('db write failed');
  });
});
