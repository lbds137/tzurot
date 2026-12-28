/**
 * Unit tests for `loadQuotingRows` and `clearUnstoredQuotes`: empty short-circuits,
 * oldest-snowflake start time with lead budget, hookless stripping, strict
 * find -> lock -> read -> strip -> memory-cut ordering, summary log counts, and
 * transaction error propagation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { msToSnowflake } from '@tzurot/common-types/utils/snowflakeTime';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';

const {
  mockFindRowsQuoting,
  mockRemoveStoredQuotes,
  mockLockHistoryRows,
  mockCutQuotesFromMemories,
  mockLoggerInfo,
} = vi.hoisted(() => ({
  mockFindRowsQuoting: vi.fn(),
  mockRemoveStoredQuotes: vi.fn(),
  mockLockHistoryRows: vi.fn(),
  mockCutQuotesFromMemories: vi.fn(),
  mockLoggerInfo: vi.fn(),
}));

vi.mock('./messageMetadataMerge.js', () => ({
  findRowsQuoting: mockFindRowsQuoting,
  removeStoredQuotes: mockRemoveStoredQuotes,
}));

vi.mock('./lockHistoryRows.js', () => ({
  lockHistoryRows: mockLockHistoryRows,
}));

vi.mock('./cutQuotedTextFromMemories.js', () => ({
  cutQuotesFromMemories: mockCutQuotesFromMemories,
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: mockLoggerInfo,
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { clearUnstoredQuotes, loadQuotingRows } from './clearUnstoredQuotes.js';

const BASE_MS = Date.parse('2026-06-01T12:00:00.000Z');
const sf = (offsetSec: number): string => String(msToSnowflake(BASE_MS + offsetSec * 1000));

function makePrismaMock() {
  const tx = {
    conversationHistory: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (client: typeof tx) => Promise<unknown>) => cb(tx)),
  };
  return {
    prisma,
    tx,
    client: prisma as unknown as PrismaClient,
    txClient: tx as unknown as Prisma.TransactionClient,
  };
}

describe('loadQuotingRows', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty array with no query when rowIds is empty', async () => {
    const { tx, txClient } = makePrismaMock();

    const result = await loadQuotingRows(txClient, [], new Set([sf(10)]));

    expect(result).toEqual([]);
    expect(tx.conversationHistory.findMany).not.toHaveBeenCalled();
  });

  it('queries quoting rows and extracts only references matching deletedIds', async () => {
    const deletedId = sf(10);
    const survivingId = sf(11);
    const { tx, txClient } = makePrismaMock();
    tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageId: ['d-q1'],
        messageMetadata: {
          referencedMessages: [
            { discordMessageId: survivingId, content: 'keep me' },
            { discordMessageId: deletedId, content: 'deleted text' },
          ],
        },
      },
    ]);

    const result = await loadQuotingRows(txClient, ['q1'], new Set([deletedId]));

    expect(tx.conversationHistory.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['q1'] } },
      select: {
        channelId: true,
        personalityId: true,
        personaId: true,
        discordMessageId: true,
        messageMetadata: true,
      },
      take: 1,
    });
    expect(result).toEqual([
      {
        channelId: 'ch-2',
        personalityId: 'pers-2',
        personaId: 'persona-2',
        discordMessageIds: ['d-q1'],
        quotedReferences: [{ discordMessageId: deletedId, storedTexts: ['deleted text'] }],
      },
    ]);
  });
});

describe('clearUnstoredQuotes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindRowsQuoting.mockResolvedValue([]);
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockRemoveStoredQuotes.mockResolvedValue(0);
    mockCutQuotesFromMemories.mockResolvedValue({
      memoriesCut: 0,
      pendingsCut: 0,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
  });

  it('returns 0 and opens no transaction when discordIds is empty', async () => {
    const { prisma, client } = makePrismaMock();

    const result = await clearUnstoredQuotes(client, []);

    expect(result).toBe(0);
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(mockFindRowsQuoting).not.toHaveBeenCalled();
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it('stops after findRowsQuoting when there are no hits: no lock, read, update, or memory cut', async () => {
    const { prisma, tx, client } = makePrismaMock();
    const hooks: ConversationSyncEditHooks = { writeMemoryContent: vi.fn() };
    mockFindRowsQuoting.mockResolvedValueOnce([]);

    const result = await clearUnstoredQuotes(client, [sf(10)], hooks);

    expect(result).toBe(0);
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      mainPoolTransactionOptions()
    );
    expect(mockFindRowsQuoting).toHaveBeenCalledTimes(1);
    expect(mockLockHistoryRows).not.toHaveBeenCalled();
    expect(tx.conversationHistory.findMany).not.toHaveBeenCalled();
    expect(mockRemoveStoredQuotes).not.toHaveBeenCalled();
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it('derives the search start time from the oldest of several ids given out of order minus the lead budget', async () => {
    const { tx, client } = makePrismaMock();
    const newest = sf(120);
    const oldest = sf(10);
    const middle = sf(60);

    await clearUnstoredQuotes(client, [newest, oldest, middle]);

    expect(mockFindRowsQuoting).toHaveBeenCalledWith(
      tx,
      [newest, oldest, middle],
      new Date(BASE_MS + 10_000 - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS)
    );
  });

  it('strips stored quotes without reading quoting rows or memories when hooks are omitted', async () => {
    const { tx, client } = makePrismaMock();
    const id = sf(20);
    mockFindRowsQuoting.mockResolvedValueOnce(['q1']);
    mockRemoveStoredQuotes.mockResolvedValueOnce(1);

    const result = await clearUnstoredQuotes(client, [id]);

    expect(result).toBe(1);
    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, ['q1']);
    expect(tx.conversationHistory.findMany).not.toHaveBeenCalled();
    expect(mockRemoveStoredQuotes).toHaveBeenCalledWith(tx, ['q1'], [id]);
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      { requestedCount: 1, quotesRemoved: 1 },
      'Cleared stored quotes of unstored deleted messages'
    );
  });

  it('runs find, lock, read, strip in order inside the transaction, then cuts memories with empty deletedQuotes and logs counts', async () => {
    const { tx, client } = makePrismaMock();
    const deletedId = sf(25);
    const hooks: ConversationSyncEditHooks = {
      writeMemoryContent: vi.fn().mockResolvedValue(true),
      enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
    };
    mockFindRowsQuoting.mockResolvedValueOnce(['q1']);
    tx.conversationHistory.findMany.mockResolvedValueOnce([
      {
        channelId: 'ch-other',
        personalityId: 'pers-other',
        personaId: 'persona-1',
        discordMessageId: ['d-q1'],
        messageMetadata: {
          referencedMessages: [{ discordMessageId: deletedId, content: 'unstored secret' }],
        },
      },
    ]);
    mockRemoveStoredQuotes.mockResolvedValueOnce(1);
    mockCutQuotesFromMemories.mockResolvedValueOnce({
      memoriesCut: 2,
      pendingsCut: 1,
      lockedSkipped: 1,
      chunkedSkipped: 0,
    });

    const result = await clearUnstoredQuotes(client, [deletedId], hooks);

    expect(result).toBe(1);
    const order = [
      mockFindRowsQuoting.mock.invocationCallOrder[0],
      mockLockHistoryRows.mock.invocationCallOrder[0],
      tx.conversationHistory.findMany.mock.invocationCallOrder[0],
      mockRemoveStoredQuotes.mock.invocationCallOrder[0],
      mockCutQuotesFromMemories.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(mockCutQuotesFromMemories).toHaveBeenCalledWith(
      client,
      {
        quotingRows: [
          {
            channelId: 'ch-other',
            personalityId: 'pers-other',
            personaId: 'persona-1',
            discordMessageIds: ['d-q1'],
            quotedReferences: [{ discordMessageId: deletedId, storedTexts: ['unstored secret'] }],
          },
        ],
        deletedQuotes: [],
      },
      hooks
    );
    expect(mockLoggerInfo).toHaveBeenCalledWith(
      {
        requestedCount: 1,
        quotesRemoved: 1,
        quoteMemoriesCut: 2,
        quotePendingsCut: 1,
        quoteLockedSkipped: 1,
        quoteChunkedSkipped: 0,
      },
      'Cleared stored quotes of unstored deleted messages'
    );
  });

  it('omits the info log when removeStoredQuotes changes zero rows', async () => {
    const { client } = makePrismaMock();
    mockFindRowsQuoting.mockResolvedValueOnce(['q1']);
    mockRemoveStoredQuotes.mockResolvedValueOnce(0);

    const result = await clearUnstoredQuotes(client, [sf(30)]);

    expect(result).toBe(0);
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });

  it('propagates errors thrown inside the transaction and skips memory cutting', async () => {
    const { client } = makePrismaMock();
    const hooks: ConversationSyncEditHooks = { writeMemoryContent: vi.fn() };
    mockFindRowsQuoting.mockResolvedValueOnce(['q1']);
    mockRemoveStoredQuotes.mockRejectedValueOnce(new Error('db write failed'));

    await expect(clearUnstoredQuotes(client, [sf(10)], hooks)).rejects.toThrow('db write failed');
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockLoggerInfo).not.toHaveBeenCalled();
  });
});
