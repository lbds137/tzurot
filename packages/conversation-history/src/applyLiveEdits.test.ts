import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

const { mockLogger, mockApplyRowEdit, mockClearDigests } = vi.hoisted(() => ({
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockApplyRowEdit: vi.fn(),
  mockClearDigests: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('./applyRowEdit.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./applyRowEdit.js')>();
  return {
    applyObservedEditToRow: mockApplyRowEdit,
    warnIfDiscordIdLookupCapped: actual.warnIfDiscordIdLookupCapped,
  };
});

vi.mock('./digestPending.js', () => ({
  clearDigestsUsingRows: mockClearDigests,
}));

import { applyLiveEdits } from './applyLiveEdits.js';

const CHANNEL_ID = '123456789012345678';
const PERSONALITY_A = '11111111-1111-4000-8000-000000000001';
const PERSONALITY_B = '11111111-1111-4000-8000-000000000002';
const PERSONA_ID = '11111111-1111-4000-8000-000000000003';
const NOW = new Date('2026-06-01T00:00:00.000Z');
const MSG_1 = '100000000000000001';
const MSG_2 = '100000000000000002';

function makePrisma(rows: unknown[] = []) {
  const findMany = vi.fn().mockResolvedValue(rows);
  return {
    prisma: { conversationHistory: { findMany } } as unknown as PrismaClient,
    findMany,
  };
}

describe('applyLiveEdits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockApplyRowEdit.mockResolvedValue({ updated: true, reworded: true });
    mockClearDigests.mockResolvedValue(undefined);
  });

  it('returns zero without querying when edits is empty', async () => {
    const { prisma, findMany } = makePrisma();
    const result = await applyLiveEdits(
      { prisma, updateMessageContent: vi.fn() },
      { channelId: CHANNEL_ID, edits: [] }
    );

    expect(result).toEqual({ updated: 0, unmatched: [] });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('collapses duplicate ids last-write-wins, fans out across personalities, clears digests per personality, and returns unmatched ids', async () => {
    const rowA = {
      id: 'row-a',
      personalityId: PERSONALITY_A,
      role: MessageRole.User,
      personaId: PERSONA_ID,
      content: 'old text',
      discordMessageId: [MSG_1],
      deletedAt: null,
      createdAt: NOW,
    };
    const rowB = {
      id: 'row-b',
      personalityId: PERSONALITY_B,
      role: MessageRole.User,
      personaId: PERSONA_ID,
      content: 'old text',
      discordMessageId: [MSG_1],
      deletedAt: null,
      createdAt: NOW,
    };
    const { prisma, findMany } = makePrisma([rowA, rowB]);
    const editHooks = { writeMemoryContent: vi.fn() };
    const updateMessageContent = vi.fn().mockResolvedValue(true);

    const result = await applyLiveEdits(
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        edits: [
          { discordMessageId: MSG_1, content: 'first draft' },
          { discordMessageId: MSG_2, content: 'unmatched msg' },
          { discordMessageId: MSG_1, content: 'final draft' },
        ],
      }
    );

    expect(findMany).toHaveBeenCalledWith({
      where: {
        channelId: CHANNEL_ID,
        role: MessageRole.User,
        deletedAt: null,
        discordMessageId: { hasSome: [MSG_1, MSG_2] },
      },
      select: {
        id: true,
        personalityId: true,
        role: true,
        personaId: true,
        content: true,
        discordMessageId: true,
        deletedAt: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
    });
    expect(result).toEqual({ updated: 2, unmatched: [MSG_2] });
    expect(mockApplyRowEdit).toHaveBeenNthCalledWith(
      1,
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_A,
        dbMsg: rowA,
        chunks: [{ id: MSG_1, content: 'final draft', createdAt: NOW }],
      }
    );
    expect(mockApplyRowEdit).toHaveBeenNthCalledWith(
      2,
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_B,
        dbMsg: rowB,
        chunks: [{ id: MSG_1, content: 'final draft', createdAt: NOW }],
      }
    );
    expect(mockClearDigests).toHaveBeenCalledWith(prisma, {
      personalityId: PERSONALITY_A,
      rowIds: ['row-a'],
    });
    expect(mockClearDigests).toHaveBeenCalledWith(prisma, {
      personalityId: PERSONALITY_B,
      rowIds: ['row-b'],
    });
    expect(mockLogger.info).toHaveBeenCalledWith(
      {
        channelId: CHANNEL_ID,
        requestedCount: 2,
        updated: 2,
        unmatchedCount: 1,
      },
      'Applied live Discord edits'
    );
    expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain('final draft');
  });

  it('skips clearDigestsUsingRows when edits are not reworded (whitespace-only)', async () => {
    const row = {
      id: 'row-a',
      personalityId: PERSONALITY_A,
      role: MessageRole.User,
      personaId: PERSONA_ID,
      content: 'hello world',
      discordMessageId: [MSG_1],
      deletedAt: null,
      createdAt: NOW,
    };
    const { prisma } = makePrisma([row]);
    mockApplyRowEdit.mockResolvedValue({ updated: true, reworded: false });

    const result = await applyLiveEdits(
      { prisma, updateMessageContent: vi.fn() },
      { channelId: CHANNEL_ID, edits: [{ discordMessageId: MSG_1, content: 'hello\nworld' }] }
    );

    expect(result).toEqual({ updated: 1, unmatched: [] });
    expect(mockClearDigests).not.toHaveBeenCalled();
  });

  it('warns and omits unmatched when the lookup hits MAX_DISCORD_ID_LOOKUP', async () => {
    const rows = Array.from({ length: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP }, (_, i) => ({
      id: `row-${i}`,
      personalityId: PERSONALITY_A,
      role: MessageRole.User,
      personaId: PERSONA_ID,
      content: 'old',
      discordMessageId: [MSG_1],
      deletedAt: null,
      createdAt: NOW,
    }));
    const { prisma } = makePrisma(rows);
    mockApplyRowEdit.mockResolvedValue({ updated: false, reworded: false });

    const result = await applyLiveEdits(
      { prisma, updateMessageContent: vi.fn() },
      {
        channelId: CHANNEL_ID,
        edits: [
          { discordMessageId: MSG_1, content: 'new' },
          { discordMessageId: MSG_2, content: 'past cap' },
        ],
      }
    );

    expect(result.unmatched).toEqual([]);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      {
        channelId: CHANNEL_ID,
        requestedCount: 2,
        cap: SYNC_LIMITS.MAX_DISCORD_ID_LOOKUP,
      },
      'Live edit lookup hit row cap; remaining rows deferred to sync'
    );
  });

  it('propagates lookup errors so the gateway returns 500 for retry', async () => {
    const findMany = vi.fn().mockRejectedValue(new Error('connection reset'));
    const prisma = { conversationHistory: { findMany } } as unknown as PrismaClient;

    await expect(
      applyLiveEdits(
        { prisma, updateMessageContent: vi.fn() },
        { channelId: CHANNEL_ID, edits: [{ discordMessageId: MSG_1, content: 'new' }] }
      )
    ).rejects.toThrow('connection reset');
  });
});
