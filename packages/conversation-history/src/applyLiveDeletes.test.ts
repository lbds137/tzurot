/**
 * Unit tests for `applyLiveDeletes` (T3, T4 partial/promotion/batching, T5, T6,
 * T8, T8b, idempotency, and error propagation).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { TTLCache } from '@tzurot/common-types/utils/TTLCache';

const {
  mockClearUnstoredQuotes,
  mockForgetDeletedMessages,
  mockLockHistoryRows,
  mockMergeMessageMetadata,
  mockJudgeMissingUserRows,
  mockLoggerDebug,
  mockLoggerInfo,
  mockLoggerWarn,
  mockLoggerError,
} = vi.hoisted(() => ({
  mockClearUnstoredQuotes: vi.fn(),
  mockForgetDeletedMessages: vi.fn(),
  mockLockHistoryRows: vi.fn(),
  mockMergeMessageMetadata: vi.fn(),
  mockJudgeMissingUserRows: vi.fn(),
  mockLoggerDebug: vi.fn(),
  mockLoggerInfo: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockLoggerError: vi.fn(),
}));

vi.mock('./clearUnstoredQuotes.js', () => ({
  clearUnstoredQuotes: mockClearUnstoredQuotes,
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
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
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
    mockClearUnstoredQuotes.mockResolvedValue(0);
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
    expect(mocks.prisma.conversationHistory.findMany).toHaveBeenCalledWith({
      where: {
        channelId: CHANNEL_ID,
        deletedAt: null,
        discordMessageId: { hasSome: [sharedId, unknownId] },
      },
      select: {
        id: true,
        role: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
    });
    expect(mockLoggerWarn).not.toHaveBeenCalled();
    expect(mocks.prisma.$transaction).not.toHaveBeenCalled();
    expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
      deps.prisma,
      ['row-char-a', 'row-char-b'],
      [],
      undefined
    );
  });

  it('warns when the lookup hits MAX_DISCORD_ID_LOOKUP and stays silent below the cap', async () => {
    const atCapRows = Array.from({ length: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP }, (_, i) => ({
      id: `cap-row-${i}`,
      role: MessageRole.Assistant,
      discordMessageId: [sf(10)],
      messageMetadata: null,
    }));
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce(atCapRows);

    await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [sf(10)] });

    expect(mockLoggerWarn).toHaveBeenCalledTimes(1);
    expect(mockLoggerWarn).toHaveBeenCalledWith(
      {
        channelId: CHANNEL_ID,
        requestedCount: 1,
        cap: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
      },
      'Live delete lookup hit row cap; remaining rows deferred to sync'
    );

    mockLoggerWarn.mockClear();
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce(atCapRows.slice(0, -1));

    await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [sf(10)] });

    expect(mockLoggerWarn).not.toHaveBeenCalled();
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
    expect(mockLockHistoryRows).not.toHaveBeenCalled();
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

  it('sorts locked partial candidate ids and passes exact query shape and transaction options', async () => {
    const id1 = sf(1);
    const id2 = sf(2);
    const id3 = sf(3);
    mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-b',
        role: MessageRole.Assistant,
        discordMessageId: [id1, id2],
        messageMetadata: null,
      },
      {
        id: 'row-a',
        role: MessageRole.Assistant,
        discordMessageId: [id1, id3],
        messageMetadata: null,
      },
    ]);
    mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        id: 'row-a',
        role: MessageRole.Assistant,
        deletedAt: null,
        discordMessageId: [id1, id3],
        messageMetadata: null,
      },
      {
        id: 'row-b',
        role: MessageRole.Assistant,
        deletedAt: null,
        discordMessageId: [id1, id2],
        messageMetadata: null,
      },
    ]);

    const result = await applyLiveDeletes(deps, {
      channelId: CHANNEL_ID,
      deletedMessageIds: [id1],
    });

    expect(mocks.prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      mainPoolTransactionOptions()
    );
    expect(mockLockHistoryRows).toHaveBeenCalledWith(mocks.tx, ['row-a', 'row-b']);
    expect(mocks.tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-a', 'row-b'] } },
      select: {
        id: true,
        role: true,
        deletedAt: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 2,
    });
    expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
    expect(result).toEqual({
      forgotten: 0,
      needsEvidence: [],
      deferred: [id1],
      unmatched: [],
    });
  });

  describe('locked partial-row re-read and classifyRow edge cases', () => {
    it('skips a row soft-deleted concurrently under lock without merging, promoting, or deferring', async () => {
      const id1 = sf(1);
      const id2 = sf(2);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-deleted',
          role: MessageRole.Assistant,
          discordMessageId: [id1, id2],
          messageMetadata: null,
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-deleted',
          role: MessageRole.Assistant,
          deletedAt: new Date(BASE_MS),
          discordMessageId: [id1, id2],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
      expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
    });

    it('defers only the requested original id when a row concurrently moved to a PluralKit copy under lock', async () => {
      const origId = sf(10);
      const copyId = sf(11);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-raced-move',
          role: MessageRole.User,
          discordMessageId: [origId, copyId],
          messageMetadata: null,
        },
      ]);
      // Under lock, PluralKit moved the row so copyId is first and origId is last.
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-raced-move',
          role: MessageRole.User,
          deletedAt: null,
          discordMessageId: [copyId, origId],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [origId],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [origId],
        unmatched: [],
      });
      expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
      expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
    });

    it('leaves deferred empty when a concurrent delete promotes the only partial row', async () => {
      const id1 = sf(1);
      const id2 = sf(2);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-promoted-only',
          role: MessageRole.Assistant,
          discordMessageId: [id1, id2],
          messageMetadata: null,
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-promoted-only',
          role: MessageRole.Assistant,
          deletedAt: null,
          discordMessageId: [id1, id2],
          messageMetadata: { deletedMessageIds: [id2] },
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockMergeMessageMetadata).not.toHaveBeenCalled();
      expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
        deps.prisma,
        ['row-promoted-only'],
        [],
        undefined
      );
    });
  });

  describe('neededIdsForRow and readRecordedDeletedIds', () => {
    it('filters empty strings out of discordMessageId so a single real id forgets the row', async () => {
      const id1 = sf(5);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-empty-slot',
          role: MessageRole.Assistant,
          discordMessageId: ['', id1],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
        deps.prisma,
        ['row-empty-slot'],
        [],
        undefined
      );
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['primitive string', 'invalid'],
      ['plain array', []],
      [
        'array carrying deletedMessageIds property',
        Object.assign([], { deletedMessageIds: [sf(2)] }),
      ],
      ['non-array deletedMessageIds', { deletedMessageIds: 'not-array' }],
    ])('safely ignores malformed messageMetadata (%s)', async (_label, messageMetadata) => {
      const id1 = sf(1);
      const id2 = sf(2);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-bad-meta',
          role: MessageRole.Assistant,
          discordMessageId: [id1, id2],
          messageMetadata,
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-bad-meta',
          role: MessageRole.Assistant,
          deletedAt: null,
          discordMessageId: [id1, id2],
          messageMetadata,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [id1],
        unmatched: [],
      });
      expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
      expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
        mocks.tx,
        'row-bad-meta',
        { deletedMessageIds: [id1] },
        { operation: 'live-delete-partial-chunk' }
      );
    });

    it('ignores non-string, invalid-snowflake, and stale surplus chunk ids in deletedMessageIds', async () => {
      const id1 = sf(1);
      const id2 = sf(2);
      const staleSurplusId = sf(99);
      const messyMetadata = { deletedMessageIds: [123, 'bad-id', staleSurplusId] };

      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-surplus',
          role: MessageRole.Assistant,
          discordMessageId: [id1, id2],
          messageMetadata: messyMetadata,
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-surplus',
          role: MessageRole.Assistant,
          deletedAt: null,
          discordMessageId: [id1, id2],
          messageMetadata: messyMetadata,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [id1],
        unmatched: [],
      });
      expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
      expect(mockMergeMessageMetadata).toHaveBeenCalledWith(
        mocks.tx,
        'row-surplus',
        { deletedMessageIds: [id1] },
        { operation: 'live-delete-partial-chunk' }
      );

      // Even when a row's own discordMessageId contains a non-snowflake entry,
      // readRecordedDeletedIds rejects it via isValidDiscordId so the row stays partial.
      mockMergeMessageMetadata.mockClear();
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-invalid-needed',
          role: MessageRole.Assistant,
          discordMessageId: ['bad-id', id1],
          messageMetadata: { deletedMessageIds: ['bad-id'] },
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-invalid-needed',
          role: MessageRole.Assistant,
          deletedAt: null,
          discordMessageId: ['bad-id', id1],
          messageMetadata: { deletedMessageIds: ['bad-id'] },
        },
      ]);

      const invalidNeededResult = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(invalidNeededResult).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [id1],
        unmatched: [],
      });
      expect(mockForgetDeletedMessages).not.toHaveBeenCalled();
    });
  });

  describe('newestValidId, findOldestPageId, and handleReadyUserRows boundaries', () => {
    it.each([
      ['ascending [older, newer]', [sf(10), sf(20)]],
      ['peak in middle [older, newer, mid]', [sf(10), sf(20), sf(15)]],
      ['descending with trailing invalid [newer, older, bad]', [sf(20), sf(10), 'not-a-snowflake']],
    ])(
      'selects the true newest valid snowflake regardless of order (%s)',
      async (_label, rowIds) => {
        const newer = sf(20);
        const afterNewer = sf(30);

        // When observedBefore === newer, the row's newest id is at the exclusive
        // upper bound and must be deferred (even though older < observedBefore).
        mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
          {
            id: 'row-multi',
            role: MessageRole.User,
            discordMessageId: rowIds,
            messageMetadata: null,
          },
        ]);
        const deferredRes = await applyLiveDeletes(deps, {
          channelId: CHANNEL_ID,
          deletedMessageIds: rowIds,
          evidence: { observedBefore: newer, complete: true, messages: [] },
        });
        expect(deferredRes).toEqual({
          forgotten: 0,
          needsEvidence: [],
          deferred: rowIds,
          unmatched: [],
        });
        expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();

        // When observedBefore > newer, the row is eligible and judged.
        mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
          {
            id: 'row-multi',
            role: MessageRole.User,
            discordMessageId: rowIds,
            messageMetadata: null,
          },
        ]);
        mockJudgeMissingUserRows.mockResolvedValueOnce({
          kept: [],
          deferred: [],
          gone: ['row-multi'],
        });
        const judgedRes = await applyLiveDeletes(deps, {
          channelId: CHANNEL_ID,
          deletedMessageIds: rowIds,
          evidence: { observedBefore: afterNewer, complete: true, messages: [] },
        });
        expect(judgedRes).toEqual({
          forgotten: 1,
          needsEvidence: [],
          deferred: [],
          unmatched: [],
        });
        expect(mockJudgeMissingUserRows).toHaveBeenCalledTimes(1);
        mockJudgeMissingUserRows.mockClear();
      }
    );

    it('defers a user row whose discordMessageId entries are all invalid snowflakes', async () => {
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-invalid-user',
          role: MessageRole.User,
          discordMessageId: ['not-a-snowflake'],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: ['not-a-snowflake'],
        evidence: { observedBefore: sf(30), complete: true, messages: [] },
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: ['not-a-snowflake'],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    });

    it.each([
      ['[newer, older]', [sf(25), sf(15)]],
      ['[older, newer]', [sf(15), sf(25)]],
    ])(
      'computes oldestPageId accurately regardless of evidence message order (%s)',
      async (_label, pageIds) => {
        const targetId = sf(20);
        mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
          {
            id: 'row-in-page',
            role: MessageRole.User,
            discordMessageId: [targetId],
            messageMetadata: null,
          },
        ]);
        mockJudgeMissingUserRows.mockResolvedValueOnce({
          kept: [],
          deferred: [],
          gone: ['row-in-page'],
        });

        const result = await applyLiveDeletes(deps, {
          channelId: CHANNEL_ID,
          deletedMessageIds: [targetId],
          evidence: {
            observedBefore: sf(40),
            complete: false,
            messages: pageIds.map(discordMessageId => ({ discordMessageId })),
          },
        });

        expect(result).toEqual({
          forgotten: 1,
          needsEvidence: [],
          deferred: [],
          unmatched: [],
        });
        expect(mockJudgeMissingUserRows).toHaveBeenCalledTimes(1);
        mockJudgeMissingUserRows.mockClear();
      }
    );

    it('defers a multi-chunk user row when even one chunk is still present on the evidence page', async () => {
      const u1 = sf(10);
      const u2 = sf(11);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-two-chunk-user',
          role: MessageRole.User,
          discordMessageId: [u1, u2],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [u1, u2],
        evidence: {
          observedBefore: sf(30),
          complete: true,
          messages: [{ discordMessageId: u1 }],
        },
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [u1, u2],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    });

    it('defers at the exact observedBefore boundary (newest === observedBefore)', async () => {
      const idAtBound = sf(20);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-at-bound',
          role: MessageRole.User,
          discordMessageId: [idAtBound],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [idAtBound],
        evidence: { observedBefore: idAtBound, complete: true, messages: [] },
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [idAtBound],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    });

    it('judges an incomplete-page row at the exact oldestPageId boundary (newest === oldestPageId)', async () => {
      // Zero-padded 19-digit string shares the exact BigInt value as the 18-digit
      // row id without matching pageIdSet's string check, isolating newest < oldestPageId.
      const rowId = '100000000000000000';
      const sameValuePageId = '0100000000000000000';
      const observedBefore = '200000000000000000';
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-at-oldest',
          role: MessageRole.User,
          discordMessageId: [rowId],
          messageMetadata: null,
        },
      ]);
      mockJudgeMissingUserRows.mockResolvedValueOnce({
        kept: [],
        deferred: [],
        gone: ['row-at-oldest'],
      });

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [rowId],
        evidence: {
          observedBefore,
          complete: false,
          messages: [{ discordMessageId: sameValuePageId }],
        },
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).toHaveBeenCalledTimes(1);
    });

    it('forwards exact judgeMissingUserRows params, omitting foreignWebhook when absent, and ignores unknown verdict ids', async () => {
      const userId = sf(10);
      const webhookMsgId = sf(12);
      const plainMsgId = sf(13);
      const observedBefore = sf(30);
      const editHooks = {
        writeMemoryContent: vi.fn().mockResolvedValue(true),
        enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
      };
      const rateLimit = { until: BASE_MS + 30_000 };
      const depsWithHooks: ApplyLiveDeletesDeps = { ...deps, rateLimit, editHooks };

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
        deferred: ['unrecognized-row-id'],
        gone: ['row-user'],
      });

      const result = await applyLiveDeletes(depsWithHooks, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [userId],
        evidence: {
          observedBefore,
          complete: true,
          messages: [
            {
              discordMessageId: webhookMsgId,
              foreignWebhook: { applicationId: PLURALKIT_APP_ID },
            },
            { discordMessageId: plainMsgId },
          ],
        },
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).toHaveBeenCalledTimes(1);
      const judgeArg = mockJudgeMissingUserRows.mock.calls[0]?.[0] as {
        prisma: unknown;
        lookup: unknown;
        settled: unknown;
        rateLimit: unknown;
        channelId: string;
        rows: unknown;
        observedMessages: Record<string, unknown>[];
        upperBound: bigint;
        now: number;
      };
      expect(judgeArg.prisma).toBe(depsWithHooks.prisma);
      expect(judgeArg.lookup).toBe(depsWithHooks.lookup);
      expect(judgeArg.settled).toBe(depsWithHooks.settled);
      expect(judgeArg.rateLimit).toBe(rateLimit);
      expect(judgeArg.channelId).toBe(CHANNEL_ID);
      expect(judgeArg.rows).toEqual([{ id: 'row-user', discordMessageId: [userId] }]);
      expect(judgeArg.observedMessages).toStrictEqual([
        { id: webhookMsgId, foreignWebhook: { applicationId: PLURALKIT_APP_ID } },
        { id: plainMsgId },
      ]);
      expect('foreignWebhook' in judgeArg.observedMessages[1]).toBe(false);
      expect(judgeArg.upperBound).toBe(BigInt(observedBefore) - 1n);
      expect(typeof judgeArg.now).toBe('number');
      expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
        depsWithHooks.prisma,
        ['row-user'],
        [],
        editHooks
      );
    });

    it('never invokes judgeMissingUserRows for assistant-only deletes even when evidence is supplied', async () => {
      const assistantId = sf(10);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-assistant',
          role: MessageRole.Assistant,
          discordMessageId: [assistantId],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [assistantId],
        evidence: { observedBefore: sf(30), complete: true, messages: [] },
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(mockJudgeMissingUserRows).not.toHaveBeenCalled();
    });
  });

  describe('findUnmatchedIds and logger.info summary guard', () => {
    it('does not leak an unrequested sibling chunk id into unmatched or deferred', async () => {
      const id1 = sf(1);
      const id2 = sf(2);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-two-chunks',
          role: MessageRole.Assistant,
          discordMessageId: [id1, id2],
          messageMetadata: null,
        },
      ]);
      mocks.tx.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-two-chunks',
          role: MessageRole.Assistant,
          deletedAt: null,
          discordMessageId: [id1, id2],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [id1],
      });

      expect(result).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [id1],
        unmatched: [],
      });
    });

    it('omits the summary info log when only unmatched ids exist, and emits it for each individual positive bucket', async () => {
      // 1. Only unmatched -> no logger.info
      const unknownId = sf(1);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([]);
      const unmatchedRes = await applyLiveDeletes(deps, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [unknownId],
      });
      expect(unmatchedRes).toEqual({
        forgotten: 0,
        needsEvidence: [],
        deferred: [],
        unmatched: [unknownId],
      });
      expect(mockLoggerInfo).not.toHaveBeenCalled();

      // 2. forgotten > 0 alone -> logger.info called
      const assistantId = sf(2);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-a',
          role: MessageRole.Assistant,
          discordMessageId: [assistantId],
          messageMetadata: null,
        },
      ]);
      await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [assistantId] });
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);

      // 3. needsEvidence.length > 0 alone -> logger.info called
      mockLoggerInfo.mockClear();
      const userId = sf(3);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-u',
          role: MessageRole.User,
          discordMessageId: [userId],
          messageMetadata: null,
        },
      ]);
      await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [userId] });
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);

      // 4. deferred.length > 0 alone -> logger.info called
      mockLoggerInfo.mockClear();
      const origId = sf(10);
      const copyId = sf(11);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-moved',
          role: MessageRole.User,
          discordMessageId: [copyId, origId],
          messageMetadata: null,
        },
      ]);
      await applyLiveDeletes(deps, { channelId: CHANNEL_ID, deletedMessageIds: [origId] });
      expect(mockLoggerInfo).toHaveBeenCalledTimes(1);
    });
  });

  describe('clearUnstoredQuotes handoff', () => {
    it('passes exactly the unmatched ids and editHooks after forgetting matched rows', async () => {
      const matchedId = sf(10);
      const unmatched1 = sf(11);
      const unmatched2 = sf(12);
      const editHooks = {
        writeMemoryContent: vi.fn().mockResolvedValue(true),
        enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
      };
      const depsWithHooks: ApplyLiveDeletesDeps = { ...deps, editHooks };
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-matched',
          role: MessageRole.Assistant,
          discordMessageId: [matchedId],
          messageMetadata: null,
        },
      ]);

      const result = await applyLiveDeletes(depsWithHooks, {
        channelId: CHANNEL_ID,
        deletedMessageIds: [matchedId, unmatched1, unmatched2],
      });

      expect(result).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [unmatched1, unmatched2],
      });
      expect(mockClearUnstoredQuotes).toHaveBeenCalledTimes(1);
      expect(mockClearUnstoredQuotes).toHaveBeenCalledWith(
        depsWithHooks.prisma,
        [unmatched1, unmatched2],
        editHooks
      );
      expect(mockForgetDeletedMessages.mock.invocationCallOrder[0]).toBeLessThan(
        mockClearUnstoredQuotes.mock.invocationCallOrder[0]
      );
    });

    it('propagates errors from clearUnstoredQuotes after matched rows are forgotten', async () => {
      const matchedId = sf(10);
      const unmatchedId = sf(11);
      mocks.prisma.conversationHistory.findMany.mockResolvedValueOnce([
        {
          id: 'row-matched',
          role: MessageRole.Assistant,
          discordMessageId: [matchedId],
          messageMetadata: null,
        },
      ]);
      mockClearUnstoredQuotes.mockRejectedValueOnce(new Error('quote clear failed'));

      await expect(
        applyLiveDeletes(deps, {
          channelId: CHANNEL_ID,
          deletedMessageIds: [matchedId, unmatchedId],
        })
      ).rejects.toThrow('quote clear failed');
      expect(mockForgetDeletedMessages).toHaveBeenCalledWith(
        deps.prisma,
        ['row-matched'],
        [],
        undefined
      );
    });
  });
});
