/**
 * Unit tests for `stripAuthorQuotesInTx` and `cutAuthorQuotesAfterCommit`:
 * empty short-circuits, lock-before-read-before-strip ordering, forwarded-only
 * handling, and non-fatal post-commit memory cutting + digest invalidation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { type Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  cutAuthorQuotesAfterCommit,
  stripAuthorQuotesInTx,
  type StrippedAuthorQuotes,
} from './clearAuthorQuotes.js';
import { type ConversationSyncEditHooks } from './memoryEditPropagation.js';

const {
  mockFindRowsWithAuthorMetadata,
  mockLockHistoryRows,
  mockLoadQuotingRowsByAuthor,
  mockRemoveStoredQuotesByAuthor,
  mockClearForwardedOriginByAuthor,
  mockCutQuotesFromMemories,
  mockClearDigestsUsingRows,
  mockLoggerError,
} = vi.hoisted(() => ({
  mockFindRowsWithAuthorMetadata: vi.fn(),
  mockLockHistoryRows: vi.fn(),
  mockLoadQuotingRowsByAuthor: vi.fn(),
  mockRemoveStoredQuotesByAuthor: vi.fn(),
  mockClearForwardedOriginByAuthor: vi.fn(),
  mockCutQuotesFromMemories: vi.fn(),
  mockClearDigestsUsingRows: vi.fn(),
  mockLoggerError: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mockLoggerError }),
  };
});

vi.mock('./messageMetadataMerge.js', () => ({
  findRowsWithAuthorMetadata: mockFindRowsWithAuthorMetadata,
  removeStoredQuotesByAuthor: mockRemoveStoredQuotesByAuthor,
  clearForwardedOriginByAuthor: mockClearForwardedOriginByAuthor,
}));

vi.mock('./lockHistoryRows.js', () => ({
  lockHistoryRows: mockLockHistoryRows,
}));

vi.mock('./quotingRows.js', () => ({
  loadQuotingRowsByAuthor: mockLoadQuotingRowsByAuthor,
}));

vi.mock('./cutQuotedTextFromMemories.js', () => ({
  cutQuotesFromMemories: mockCutQuotesFromMemories,
}));

vi.mock('./digestPending.js', () => ({
  clearDigestsUsingRows: mockClearDigestsUsingRows,
}));

const AUTHOR_ID = '900000000000000071';
const ROW_1 = 'a3f1c2d4-0000-4000-8000-000000000001';
const ROW_2 = 'a3f1c2d4-0000-4000-8000-000000000002';
const PERS_1 = 'b3f1c2d4-0000-4000-8000-000000000001';
const PERS_2 = 'b3f1c2d4-0000-4000-8000-000000000002';

describe('stripAuthorQuotesInTx', () => {
  const tx = {} as Prisma.TransactionClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFindRowsWithAuthorMetadata.mockResolvedValue({ quotingIds: [], forwardedIds: [] });
    mockLockHistoryRows.mockResolvedValue(undefined);
    mockLoadQuotingRowsByAuthor.mockResolvedValue([]);
    mockRemoveStoredQuotesByAuthor.mockResolvedValue(0);
    mockClearForwardedOriginByAuthor.mockResolvedValue(0);
  });

  it('short-circuits with zeroed result and no queries when authorDiscordId is empty', async () => {
    const result = await stripAuthorQuotesInTx(tx, '');

    expect(result).toEqual({
      quotesRemoved: 0,
      forwardedOriginsCleared: 0,
      quotingRows: [],
      affectedDigestRows: [],
    });
    expect(mockFindRowsWithAuthorMetadata).not.toHaveBeenCalled();
    expect(mockLockHistoryRows).not.toHaveBeenCalled();
  });

  it('short-circuits without locking or updating when no rows quote or forward the author', async () => {
    const result = await stripAuthorQuotesInTx(tx, AUTHOR_ID);

    expect(result).toEqual({
      quotesRemoved: 0,
      forwardedOriginsCleared: 0,
      quotingRows: [],
      affectedDigestRows: [],
    });
    expect(mockFindRowsWithAuthorMetadata).toHaveBeenCalledWith(tx, AUTHOR_ID);
    expect(mockLockHistoryRows).not.toHaveBeenCalled();
    expect(mockLoadQuotingRowsByAuthor).not.toHaveBeenCalled();
    expect(mockRemoveStoredQuotesByAuthor).not.toHaveBeenCalled();
    expect(mockClearForwardedOriginByAuthor).not.toHaveBeenCalled();
  });

  it('locks deduplicated union of rows, loads snapshots before stripping quotes, and clears forwarded origins', async () => {
    mockFindRowsWithAuthorMetadata.mockResolvedValue({
      quotingIds: [ROW_1],
      forwardedIds: [ROW_1, ROW_2],
    });
    const loadedRows = [
      {
        id: ROW_1,
        channelId: 'ch-1',
        personalityId: PERS_1,
        personaId: 'persona-1',
        discordMessageIds: ['d-q1'],
        quotedReferences: [{ discordMessageId: 'd-a1', storedTexts: ['alice said hi'] }],
      },
    ];
    mockLoadQuotingRowsByAuthor.mockResolvedValue(loadedRows);
    mockRemoveStoredQuotesByAuthor.mockResolvedValue(1);
    mockClearForwardedOriginByAuthor.mockResolvedValue(2);

    const result = await stripAuthorQuotesInTx(tx, AUTHOR_ID);

    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, [ROW_1, ROW_2]);
    expect(mockLoadQuotingRowsByAuthor).toHaveBeenCalledWith(tx, [ROW_1], AUTHOR_ID);
    expect(mockRemoveStoredQuotesByAuthor).toHaveBeenCalledWith(tx, [ROW_1], AUTHOR_ID);
    expect(mockClearForwardedOriginByAuthor).toHaveBeenCalledWith(tx, [ROW_1, ROW_2], AUTHOR_ID);

    // Lock must run before read, and read must run before strip.
    expect(mockLockHistoryRows.mock.invocationCallOrder[0]).toBeLessThan(
      mockLoadQuotingRowsByAuthor.mock.invocationCallOrder[0]
    );
    expect(mockLoadQuotingRowsByAuthor.mock.invocationCallOrder[0]).toBeLessThan(
      mockRemoveStoredQuotesByAuthor.mock.invocationCallOrder[0]
    );

    expect(result).toEqual({
      quotesRemoved: 1,
      forwardedOriginsCleared: 2,
      quotingRows: loadedRows,
      affectedDigestRows: [{ id: ROW_1, personalityId: PERS_1 }],
    });
  });

  it('handles forwarded-only rows without loading or stripping quotes', async () => {
    mockFindRowsWithAuthorMetadata.mockResolvedValue({
      quotingIds: [],
      forwardedIds: [ROW_2],
    });
    mockClearForwardedOriginByAuthor.mockResolvedValue(1);

    const result = await stripAuthorQuotesInTx(tx, AUTHOR_ID);

    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, [ROW_2]);
    expect(mockLoadQuotingRowsByAuthor).not.toHaveBeenCalled();
    expect(mockRemoveStoredQuotesByAuthor).not.toHaveBeenCalled();
    expect(mockClearForwardedOriginByAuthor).toHaveBeenCalledWith(tx, [ROW_2], AUTHOR_ID);
    expect(result).toEqual({
      quotesRemoved: 0,
      forwardedOriginsCleared: 1,
      quotingRows: [],
      affectedDigestRows: [],
    });
  });

  it('handles quoting-only rows without clearing forwarded origins', async () => {
    mockFindRowsWithAuthorMetadata.mockResolvedValue({
      quotingIds: [ROW_1],
      forwardedIds: [],
    });
    const loadedRows = [
      {
        id: ROW_1,
        channelId: 'ch-1',
        personalityId: PERS_1,
        personaId: 'persona-1',
        discordMessageIds: ['d-q1'],
        quotedReferences: [{ discordMessageId: 'd-a1', storedTexts: ['alice said hi'] }],
      },
    ];
    mockLoadQuotingRowsByAuthor.mockResolvedValue(loadedRows);
    mockRemoveStoredQuotesByAuthor.mockResolvedValue(1);

    const result = await stripAuthorQuotesInTx(tx, AUTHOR_ID);

    expect(mockLockHistoryRows).toHaveBeenCalledWith(tx, [ROW_1]);
    expect(mockLoadQuotingRowsByAuthor).toHaveBeenCalledWith(tx, [ROW_1], AUTHOR_ID);
    expect(mockRemoveStoredQuotesByAuthor).toHaveBeenCalledWith(tx, [ROW_1], AUTHOR_ID);
    expect(mockClearForwardedOriginByAuthor).not.toHaveBeenCalled();
    expect(result).toEqual({
      quotesRemoved: 1,
      forwardedOriginsCleared: 0,
      quotingRows: loadedRows,
      affectedDigestRows: [{ id: ROW_1, personalityId: PERS_1 }],
    });
  });

  it('propagates pre-commit database errors so the enclosing transaction rolls back', async () => {
    mockFindRowsWithAuthorMetadata.mockResolvedValue({
      quotingIds: [ROW_1],
      forwardedIds: [],
    });
    mockRemoveStoredQuotesByAuthor.mockRejectedValue(new Error('lock timeout'));

    await expect(stripAuthorQuotesInTx(tx, AUTHOR_ID)).rejects.toThrow('lock timeout');
  });
});

describe('cutAuthorQuotesAfterCommit', () => {
  const prisma = {} as PrismaClient;
  const hooks: ConversationSyncEditHooks = {
    writeMemoryContent: vi.fn().mockResolvedValue(true),
    enqueueFactExtraction: vi.fn().mockResolvedValue(undefined),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockCutQuotesFromMemories.mockResolvedValue({
      memoriesCut: 1,
      pendingsCut: 1,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
    mockClearDigestsUsingRows.mockResolvedValue(undefined);
  });

  it('cuts memories with hooks and clears digests grouped by personalityId', async () => {
    const ROW_3 = 'a3f1c2d4-0000-4000-8000-000000000003';
    const stripped: StrippedAuthorQuotes = {
      quotesRemoved: 2,
      forwardedOriginsCleared: 0,
      quotingRows: [
        {
          channelId: 'ch-1',
          personalityId: PERS_1,
          personaId: 'persona-1',
          discordMessageIds: ['d-q1'],
          quotedReferences: [{ discordMessageId: 'd-a1', storedTexts: ['alice quote'] }],
        },
      ],
      affectedDigestRows: [
        { id: ROW_1, personalityId: PERS_1 },
        { id: ROW_1, personalityId: PERS_1 },
        { id: ROW_3, personalityId: PERS_1 },
        { id: ROW_2, personalityId: PERS_2 },
      ],
    };

    const result = await cutAuthorQuotesAfterCommit(prisma, stripped, hooks);

    expect(mockCutQuotesFromMemories).toHaveBeenCalledWith(
      prisma,
      { quotingRows: stripped.quotingRows, deletedQuotes: [] },
      hooks
    );
    expect(mockClearDigestsUsingRows).toHaveBeenCalledWith(prisma, {
      personalityId: PERS_1,
      rowIds: [ROW_1, ROW_3],
    });
    expect(mockClearDigestsUsingRows).toHaveBeenCalledWith(prisma, {
      personalityId: PERS_2,
      rowIds: [ROW_2],
    });
    expect(result).toEqual({
      memoriesCut: 1,
      pendingsCut: 1,
      lockedSkipped: 0,
      chunkedSkipped: 0,
    });
  });

  it('skips memory cutting and digest clearing when quotingRows and affectedDigestRows are empty even with hooks', async () => {
    const stripped: StrippedAuthorQuotes = {
      quotesRemoved: 0,
      forwardedOriginsCleared: 0,
      quotingRows: [],
      affectedDigestRows: [],
    };

    const result = await cutAuthorQuotesAfterCommit(prisma, stripped, hooks);

    expect(result).toBeNull();
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockClearDigestsUsingRows).not.toHaveBeenCalled();
  });

  it('skips memory cutting when hooks are omitted or quotingRows is empty, while still clearing digests', async () => {
    const stripped: StrippedAuthorQuotes = {
      quotesRemoved: 1,
      forwardedOriginsCleared: 0,
      quotingRows: [
        {
          channelId: 'ch-1',
          personalityId: PERS_1,
          personaId: 'persona-1',
          discordMessageIds: ['d-q1'],
          quotedReferences: [],
        },
      ],
      affectedDigestRows: [{ id: ROW_1, personalityId: PERS_1 }],
    };

    const result = await cutAuthorQuotesAfterCommit(prisma, stripped);

    expect(result).toBeNull();
    expect(mockCutQuotesFromMemories).not.toHaveBeenCalled();
    expect(mockClearDigestsUsingRows).toHaveBeenCalledWith(prisma, {
      personalityId: PERS_1,
      rowIds: [ROW_1],
    });
  });

  it('swallows errors from cutQuotesFromMemories and clearDigestsUsingRows without throwing', async () => {
    mockCutQuotesFromMemories.mockRejectedValue(new Error('hooks exploded'));
    mockClearDigestsUsingRows.mockRejectedValueOnce(new Error('digest failed'));
    const stripped: StrippedAuthorQuotes = {
      quotesRemoved: 2,
      forwardedOriginsCleared: 0,
      quotingRows: [
        {
          channelId: 'ch-1',
          personalityId: PERS_1,
          personaId: 'persona-1',
          discordMessageIds: ['d-q1'],
          quotedReferences: [{ discordMessageId: 'd-a1', storedTexts: ['alice quote'] }],
        },
      ],
      affectedDigestRows: [
        { id: ROW_1, personalityId: PERS_1 },
        { id: ROW_2, personalityId: PERS_2 },
      ],
    };

    const result = await cutAuthorQuotesAfterCommit(prisma, stripped, hooks);

    expect(result).toBeNull();
    // Both digest groups were attempted despite the earlier rejections.
    expect(mockClearDigestsUsingRows).toHaveBeenCalledTimes(2);
    expect(mockClearDigestsUsingRows).toHaveBeenCalledWith(prisma, {
      personalityId: PERS_2,
      rowIds: [ROW_2],
    });
    expect(mockLoggerError).toHaveBeenCalledTimes(2);
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.anything(),
      'Failed to cut departing author quotes from memories (non-fatal)'
    );
    expect(mockLoggerError).toHaveBeenCalledWith(
      expect.anything(),
      'Failed to clear digests after author quote strip (non-fatal)'
    );
  });
});
