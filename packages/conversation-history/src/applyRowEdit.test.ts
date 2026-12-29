import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageRole } from '@tzurot/common-types/constants/message';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { SyncDbMessage } from './syncGroupObserved.js';

const { mockLogger, mockPropagate } = vi.hoisted(() => ({
  mockLogger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  mockPropagate: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('./memoryEditPropagation.js', () => ({
  propagateUserEditToMemories: mockPropagate,
}));

import { applyObservedEditToRow } from './applyRowEdit.js';

const CHANNEL_ID = '123456789012345678';
const PERSONALITY_ID = '11111111-1111-4000-8000-000000000001';
const PERSONA_ID = '11111111-1111-4000-8000-000000000002';
const NOW = new Date('2026-06-01T00:00:00.000Z');
const ORIGINAL_ID = '100000000000000000';
const COPY_ID = '200000000000000000';

function makeRow(overrides: Partial<SyncDbMessage> = {}): SyncDbMessage {
  return {
    id: 'row-1',
    role: MessageRole.User,
    personaId: PERSONA_ID,
    content: 'original text',
    discordMessageId: [ORIGINAL_ID],
    deletedAt: null,
    createdAt: NOW,
    ...overrides,
  };
}

describe('applyObservedEditToRow', () => {
  const prisma = {} as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPropagate.mockResolvedValue(undefined);
  });

  it('skips moved PluralKit user rows', async () => {
    const updateMessageContent = vi.fn().mockResolvedValue(true);

    const outcome = await applyObservedEditToRow(
      { prisma, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow({ discordMessageId: [COPY_ID, ORIGINAL_ID] }),
        chunks: [
          { id: COPY_ID, content: 'new text', createdAt: NOW },
          { id: ORIGINAL_ID, content: 'new text', createdAt: NOW },
        ],
      }
    );

    expect(outcome).toEqual({ updated: false, reworded: false });
    expect(updateMessageContent).not.toHaveBeenCalled();
    expect(mockPropagate).not.toHaveBeenCalled();
  });

  it('skips partial multi-chunk edits and unchanged content', async () => {
    const updateMessageContent = vi.fn().mockResolvedValue(true);

    const partial = await applyObservedEditToRow(
      { prisma, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow({ discordMessageId: [ORIGINAL_ID, COPY_ID] }),
        chunks: [{ id: ORIGINAL_ID, content: 'edited part 1', createdAt: NOW }],
      }
    );
    expect(partial).toEqual({ updated: false, reworded: false });

    const unchanged = await applyObservedEditToRow(
      { prisma, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow(),
        chunks: [{ id: ORIGINAL_ID, content: 'original text', createdAt: NOW }],
      }
    );
    expect(unchanged).toEqual({ updated: false, reworded: false });
    expect(updateMessageContent).not.toHaveBeenCalled();
  });

  it('updates row and returns reworded:false without propagating on whitespace-only edits', async () => {
    const updateMessageContent = vi.fn().mockResolvedValue(true);
    const editHooks = { writeMemoryContent: vi.fn() };

    const outcome = await applyObservedEditToRow(
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow({ content: 'hello world' }),
        chunks: [{ id: ORIGINAL_ID, content: 'hello\nworld', createdAt: NOW }],
      }
    );

    expect(outcome).toEqual({ updated: true, reworded: false });
    expect(updateMessageContent).toHaveBeenCalledWith('row-1', 'hello\nworld');
    expect(mockPropagate).not.toHaveBeenCalled();
  });

  it('updates row and propagates non-whitespace user edits when editHooks are provided', async () => {
    const updateMessageContent = vi.fn().mockResolvedValue(true);
    const editHooks = { writeMemoryContent: vi.fn() };
    const dbMsg = makeRow();

    const outcome = await applyObservedEditToRow(
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg,
        chunks: [{ id: ORIGINAL_ID, content: 'new wording', createdAt: NOW }],
      }
    );

    expect(outcome).toEqual({ updated: true, reworded: true });
    expect(updateMessageContent).toHaveBeenCalledWith('row-1', 'new wording');
    expect(mockPropagate).toHaveBeenCalledWith(
      prisma,
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        personaId: PERSONA_ID,
        discordMessageIds: [ORIGINAL_ID],
        previousUserContent: 'original text',
        newUserContent: 'new wording',
      },
      editHooks
    );
  });

  it('returns false when updateMessageContent fails and logs non-fatal propagation errors', async () => {
    const failedUpdate = await applyObservedEditToRow(
      { prisma, updateMessageContent: vi.fn().mockResolvedValue(false) },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow(),
        chunks: [{ id: ORIGINAL_ID, content: 'new wording', createdAt: NOW }],
      }
    );
    expect(failedUpdate).toEqual({ updated: false, reworded: false });

    mockPropagate.mockRejectedValueOnce(new Error('memory write failed'));
    const editHooks = { writeMemoryContent: vi.fn() };
    const propagatedFail = await applyObservedEditToRow(
      { prisma, editHooks, updateMessageContent: vi.fn().mockResolvedValue(true) },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow(),
        chunks: [{ id: ORIGINAL_ID, content: 'new wording', createdAt: NOW }],
      }
    );
    expect(propagatedFail).toEqual({ updated: true, reworded: true });
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: 'row-1',
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
      }),
      'Failed to propagate user edit to memories'
    );
  });

  it('does not propagate memory edits for assistant rows', async () => {
    const updateMessageContent = vi.fn().mockResolvedValue(true);
    const editHooks = { writeMemoryContent: vi.fn() };

    const outcome = await applyObservedEditToRow(
      { prisma, editHooks, updateMessageContent },
      {
        channelId: CHANNEL_ID,
        personalityId: PERSONALITY_ID,
        dbMsg: makeRow({ role: MessageRole.Assistant }),
        chunks: [{ id: ORIGINAL_ID, content: 'new reply', createdAt: NOW }],
      }
    );

    expect(outcome).toEqual({ updated: true, reworded: true });
    expect(mockPropagate).not.toHaveBeenCalled();
  });
});
