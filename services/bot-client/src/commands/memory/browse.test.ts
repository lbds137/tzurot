/**
 * Tests for memory browse handler.
 *
 * Covers:
 * - handleBrowse: fetches first page, saves session, builds embed + components
 * - handleBrowsePagination: reads session, fetches page, updates message
 * - handleBrowseSelect: delegates to detail view with list context
 * - refreshBrowseList: handles empty-page-after-delete edge case
 * - handleBrowseDetailAction: delegates to detail router with refresh callback
 * - isMemoryBrowsePagination: custom ID guard
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';

const {
  clientsForMock,
  mockResolveOptionalPersonality,
  mockHandleMemorySelect,
  mockHandleMemoryDetailAction,
  mockSaveMemoryListSession,
  mockFindMemoryListSessionByMessage,
  mockUpdateMemoryListSessionPage,
} = vi.hoisted(() => ({
  clientsForMock: vi.fn(),
  mockResolveOptionalPersonality: vi.fn(),
  mockHandleMemorySelect: vi.fn(),
  mockHandleMemoryDetailAction: vi.fn(),
  mockSaveMemoryListSession: vi.fn(),
  mockFindMemoryListSessionByMessage: vi.fn(),
  mockUpdateMemoryListSessionPage: vi.fn(),
}));

vi.mock('@tzurot/common-types/generated/commandOptions', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/generated/commandOptions')
  >('@tzurot/common-types/generated/commandOptions');
  return {
    ...actual,
    memoryBrowseOptions: (interaction: { options?: { getString: (name: string) => string } }) => ({
      character: () => interaction.options?.getString('character') ?? null,
    }),
  };
});

vi.mock('@tzurot/common-types/utils/dateFormatting', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/dateFormatting')>(
    '@tzurot/common-types/utils/dateFormatting'
  );
  return {
    ...actual,
    formatDateShort: (d: string | Date) => String(d),
  };
});

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

vi.mock('./resolveHelpers.js', () => ({
  resolveOptionalPersonality: (...args: unknown[]) => mockResolveOptionalPersonality(...args),
}));

vi.mock('./detail.js', () => ({
  // buildMemoryActionId is a pure string-builder used by browse.ts to
  // construct the select menu's customId. The factory accepts any
  // pre-built customId string, so we return a deterministic stub.
  buildMemoryActionId: (action: string, id?: string) =>
    id !== undefined ? `memory-detail::${action}::${id}` : `memory-detail::${action}`,
  handleMemorySelect: (...args: unknown[]) => mockHandleMemorySelect(...args),
}));

vi.mock('./detailActionRouter.js', () => ({
  handleMemoryDetailAction: (...args: unknown[]) => mockHandleMemoryDetailAction(...args),
}));

// Mock the session-manager-backed functions but keep the real
// fetchPageWithEmptyFallback helper — it's pure and we want the refresh
// tests to exercise the actual empty-page stepback logic, not a stub.
vi.mock('./browseSession.js', async () => {
  const actual = await vi.importActual<typeof import('./browseSession.js')>('./browseSession.js');
  return {
    ...actual,
    saveMemoryListSession: (...args: unknown[]) => mockSaveMemoryListSession(...args),
    findMemoryListSessionByMessage: (...args: unknown[]) =>
      mockFindMemoryListSessionByMessage(...args),
    updateMemoryListSessionPage: (...args: unknown[]) => mockUpdateMemoryListSessionPage(...args),
    MEMORY_BROWSE_ENTITY_TYPE: 'memory-browse',
  };
});

import {
  handleBrowse,
  handleBrowsePagination,
  handleBrowseSelect,
  handleBrowseDetailAction,
  refreshBrowseList,
  isMemoryBrowsePagination,
  browseHelpers,
} from './browse.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import { MessageFlags, type ButtonInteraction, type StringSelectMenuInteraction } from 'discord.js';
import { classifyGatewayFailure } from '../../ux/catalog/classify.js';
import { renderSpec } from '../../ux/render/render.js';

// Test fixtures
const TEST_USER_ID = 'user-123';
const TEST_MESSAGE_ID = 'msg-456';
const TEST_CHANNEL_ID = 'ch-789';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000001';

const sampleMemory = {
  id: 'mem-1',
  content: 'Test memory content',
  personalityId: TEST_PERSONALITY_ID,
  personalityName: 'Test Personality',
  isLocked: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const sampleResponse = {
  memories: [sampleMemory],
  total: 1,
  limit: 10,
  offset: 0,
  hasMore: false,
};

interface MemoryClientStub {
  list: ReturnType<typeof vi.fn>;
}

function createStub(): MemoryClientStub {
  return { list: vi.fn() };
}

let stub: MemoryClientStub;

interface MockDeferredContext {
  interaction: {
    user: { id: string; username: string };
    options: { getString: ReturnType<typeof vi.fn> };
  };
  user: { id: string; username: string };
  editReply: ReturnType<typeof vi.fn>;
}

interface MockButtonInteraction {
  customId: string;
  message: { id: string };
  user: { id: string; username: string };
  deferUpdate: ReturnType<typeof vi.fn>;
  editReply: ReturnType<typeof vi.fn>;
  followUp: ReturnType<typeof vi.fn>;
  reply: ReturnType<typeof vi.fn>;
  replied: boolean;
  deferred: boolean;
}

interface MockSelectInteraction {
  customId: string;
  values: string[];
  message: { id: string };
  user: { id: string };
}

function createDeferredContext(): MockDeferredContext {
  return {
    interaction: {
      user: { id: TEST_USER_ID, username: 'testuser' },
      options: {
        getString: vi.fn((name: string) => (name === 'character' ? null : null)),
      },
    },
    user: { id: TEST_USER_ID, username: 'testuser' },
    editReply: vi.fn().mockResolvedValue({ id: TEST_MESSAGE_ID, channelId: TEST_CHANNEL_ID }),
  };
}

function createButtonInteraction(customId: string): MockButtonInteraction {
  return {
    customId,
    message: { id: TEST_MESSAGE_ID },
    user: { id: TEST_USER_ID, username: 'testuser' },
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue({ id: TEST_MESSAGE_ID }),
    followUp: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    replied: false,
    deferred: false,
  };
}

function createSelectInteraction(customId: string): MockSelectInteraction {
  return {
    customId,
    values: ['mem-1'],
    message: { id: TEST_MESSAGE_ID },
    user: { id: TEST_USER_ID },
  };
}

describe('handleBrowse', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    mockResolveOptionalPersonality.mockResolvedValue(TEST_PERSONALITY_ID);
    stub.list.mockResolvedValue(makeOk(sampleResponse));
  });

  it('fetches memories and saves a browse session', async () => {
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(stub.list).toHaveBeenCalledWith(
      expect.objectContaining({
        limit: '10',
        offset: '0',
        sort: 'createdAt',
        order: 'desc',
        personalityId: TEST_PERSONALITY_ID,
      })
    );
    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
    );

    // Shared list builder: §2.1 title; prose rows stay unbolded (nameMarkup)
    // with character + date on the metadata line.
    const embedData = (
      vi.mocked(context.editReply).mock.calls[0][0] as {
        embeds: { data: { title: string; description: string } }[];
      }
    ).embeds[0].data;
    expect(embedData.title).toBe('🧠 Memories');
    expect(embedData.description).toContain('**1.** ');
    expect(embedData.description).toContain('└ ');

    expect(mockSaveMemoryListSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: TEST_USER_ID,
        messageId: TEST_MESSAGE_ID,
        data: expect.objectContaining({
          kind: 'browse',
          personalityId: TEST_PERSONALITY_ID,
          currentPage: 0,
        }),
      })
    );
  });

  it('renders the Select several toggle between the select and pagination rows', async () => {
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    const payload = vi.mocked(context.editReply).mock.calls[0][0] as {
      components: { toJSON(): { components: Record<string, unknown>[] } }[];
    };
    const rows = payload.components.map(row => row.toJSON().components);
    expect(rows).toHaveLength(3);
    expect((rows[0][0] as { custom_id?: string }).custom_id).toBe('memory-detail::select');
    expect(rows[1]).toHaveLength(1);
    expect(rows[1][0]).toMatchObject({
      custom_id: 'memory-detail::batch-select',
      label: 'Select several',
    });
    // The pagination row stays last — batch mode swaps it for a Cancel row.
    expect(rows[2].length).toBeGreaterThan(0);
  });

  it('aborts early when personality resolution returns null (helper handles the error reply)', async () => {
    // resolveOptionalPersonality is contracted to reply with the error itself
    // when it returns null, so handleBrowse just returns without calling editReply
    mockResolveOptionalPersonality.mockResolvedValue(null);
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(stub.list).not.toHaveBeenCalled();
    expect(mockSaveMemoryListSession).not.toHaveBeenCalled();
    // handleBrowse should NOT double-reply — the helper already did
    expect(context.editReply).not.toHaveBeenCalled();
  });

  it('shows error when API call fails', async () => {
    stub.list.mockResolvedValue(makeErr(500, 'Server error'));
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Couldn't load your memories") })
    );
    expect(mockSaveMemoryListSession).not.toHaveBeenCalled();
  });

  it('handles unexpected errors gracefully', async () => {
    stub.list.mockRejectedValue(new Error('network'));
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Failed to load the memories') })
    );
  });
});

describe('handleBrowsePagination', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  it('fetches new page and updates message when session exists', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    // Need a large enough total for page 1 to be valid (itemsPerPage=10)
    stub.list.mockResolvedValue(
      makeOk({ memories: [sampleMemory], total: 25, limit: 10, offset: 10, hasMore: true })
    );

    const customId = browseHelpers.build(1, 'all', 'date', null);
    const interaction = createButtonInteraction(customId);

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(stub.list).toHaveBeenCalledWith(expect.objectContaining({ offset: '10' }));
    expect(interaction.editReply).toHaveBeenCalled();
    expect(mockUpdateMemoryListSessionPage).toHaveBeenCalledWith(
      expect.objectContaining({ newPage: 1, kind: 'browse' })
    );
  });

  it('defers immediately and shows expired message via followUp when session is missing', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue(null);
    const interaction = createButtonInteraction(browseHelpers.build(2, 'all', 'date', null));

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    // Acknowledgment must happen BEFORE session lookup so we stay inside
    // Discord's 3-second interaction window regardless of Redis latency.
    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('expired') })
    );
    expect(stub.list).not.toHaveBeenCalled();
  });

  it('ignores interactions with non-browse custom IDs', async () => {
    const interaction = createButtonInteraction('other::foo');

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(mockFindMemoryListSessionByMessage).not.toHaveBeenCalled();
    expect(stub.list).not.toHaveBeenCalled();
  });

  it('does not update session when session kind is search', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'search', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    const interaction = createButtonInteraction(browseHelpers.build(1, 'all', 'date', null));

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('expired') })
    );
  });

  it('forwards HTTP gateway failure detail via followUpBrowsePageFailure when list returns !ok', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    const failure = makeErr(500, 'Gateway database unavailable');
    stub.list.mockResolvedValue(failure);

    const interaction = createButtonInteraction(browseHelpers.build(1, 'all', 'date', null));

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.editReply).not.toHaveBeenCalled();
    const expectedContent = renderSpec(
      classifyGatewayFailure(failure, 'memories', { operation: 'read' })
    );
    expect(expectedContent).toContain('Gateway database unavailable');
    expect(interaction.followUp).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
      content: expectedContent,
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: TEST_USER_ID,
        status: 500,
        error: 'Gateway database unavailable',
        page: 1,
      }),
      'Failed to fetch memories for pagination'
    );
  });

  it('handles thrown plain Error without rethrowing and surfaces memories resource noun', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    const error = new Error('Network error');
    stub.list.mockRejectedValue(error);

    const interaction = createButtonInteraction(browseHelpers.build(1, 'all', 'date', null));

    await expect(
      handleBrowsePagination(interaction as unknown as ButtonInteraction)
    ).resolves.not.toThrow();

    expect(interaction.editReply).not.toHaveBeenCalled();
    const expectedContent = renderSpec(
      classifyGatewayFailure(error, 'memories', { operation: 'read' })
    );
    expect(expectedContent).toContain('Failed to load the memories.');
    expect(interaction.followUp).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
      content: expectedContent,
    });
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: error, userId: TEST_USER_ID, page: 1 }),
      'Failed to load memory browse page'
    );
  });

  it('surfaces gateway-wrapped error message on thrown pagination error', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    stub.list.mockRejectedValue(new Error('Failed to fetch: 503 - Backend overloaded'));

    const interaction = createButtonInteraction(browseHelpers.build(1, 'all', 'date', null));

    await handleBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith({
      flags: MessageFlags.Ephemeral,
      content: expect.stringContaining('Backend overloaded'),
    });
  });

  it('stays non-throwing when followUp rejects on a pagination failure', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 0 },
    });
    stub.list.mockResolvedValue(makeErr(500, 'Gateway database unavailable'));

    const interaction = createButtonInteraction(browseHelpers.build(1, 'all', 'date', null));
    interaction.followUp.mockRejectedValue(new Error('Unknown interaction'));

    await expect(
      handleBrowsePagination(interaction as unknown as ButtonInteraction)
    ).resolves.not.toThrow();
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).not.toHaveBeenCalled();
  });
});

describe('handleBrowseSelect', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('forwards to handleMemorySelect without any session lookup', async () => {
    // Post-migration, handleBrowseSelect is a thin pass-through. No session
    // lookup happens — back navigation from the detail view reads the session
    // via messageId inside refreshBrowseList. Thinning this wrapper removed
    // a dead Redis call that previously ran before deferUpdate (violating
    // the 3-second rule added in 04-discord.md).
    const interaction = createSelectInteraction('memory-detail::select');

    await handleBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    expect(mockFindMemoryListSessionByMessage).not.toHaveBeenCalled();
    expect(mockHandleMemorySelect).toHaveBeenCalledWith(interaction);
    // handleMemorySelect is called with exactly one argument now — no context.
    expect(mockHandleMemorySelect).toHaveBeenCalledTimes(1);
    const [, ...extras] = mockHandleMemorySelect.mock.calls[0] as [unknown, ...unknown[]];
    expect(extras).toEqual([]);
  });
});

describe('refreshBrowseList', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  it('re-fetches and updates message on refresh', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 1 },
    });
    stub.list.mockResolvedValue(makeOk(sampleResponse));

    const interaction = createButtonInteraction('memory-detail::back');

    await refreshBrowseList(interaction as unknown as ButtonInteraction);

    expect(stub.list).toHaveBeenCalledWith(expect.objectContaining({ offset: '10' }));
    expect(interaction.editReply).toHaveBeenCalled();
  });

  it('steps back one page when current page is empty after delete', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'browse', personalityId: TEST_PERSONALITY_ID, currentPage: 2 },
    });
    stub.list
      .mockResolvedValueOnce(
        makeOk({ memories: [], total: 0, limit: 10, offset: 20, hasMore: false })
      )
      .mockResolvedValueOnce(makeOk(sampleResponse));

    const interaction = createButtonInteraction('memory-detail::back');

    await refreshBrowseList(interaction as unknown as ButtonInteraction);

    expect(stub.list).toHaveBeenCalledTimes(2);
    expect(mockUpdateMemoryListSessionPage).toHaveBeenCalledWith(
      expect.objectContaining({ newPage: 1 })
    );
  });

  it('no-ops when session is missing', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue(null);
    const interaction = createButtonInteraction('memory-detail::back');

    await refreshBrowseList(interaction as unknown as ButtonInteraction);

    expect(stub.list).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it('no-ops when session kind is search', async () => {
    mockFindMemoryListSessionByMessage.mockResolvedValue({
      data: { kind: 'search', currentPage: 0, searchQuery: 'x' },
    });
    const interaction = createButtonInteraction('memory-detail::back');

    await refreshBrowseList(interaction as unknown as ButtonInteraction);

    expect(stub.list).not.toHaveBeenCalled();
  });
});

describe('handleBrowseDetailAction', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('delegates to handleMemoryDetailAction with a refresh callback', async () => {
    mockHandleMemoryDetailAction.mockResolvedValue(true);
    const interaction = createButtonInteraction('memory-detail::lock::mem-1');

    const handled = await handleBrowseDetailAction(interaction as unknown as ButtonInteraction);

    expect(handled).toBe(true);
    expect(mockHandleMemoryDetailAction).toHaveBeenCalledWith(interaction, expect.any(Function));
  });

  it('returns false when detail router does not handle the action', async () => {
    mockHandleMemoryDetailAction.mockResolvedValue(false);
    const interaction = createButtonInteraction('unrelated::action');

    const handled = await handleBrowseDetailAction(interaction as unknown as ButtonInteraction);

    expect(handled).toBe(false);
  });
});

describe('isMemoryBrowsePagination', () => {
  it('recognizes browse pagination buttons', () => {
    expect(isMemoryBrowsePagination(browseHelpers.build(0, 'all', 'date', null))).toBe(true);
  });

  it('deliberately does NOT match browse select menus', () => {
    // Selects are routed via handleSelectMenu using browseHelpers.isBrowseSelect
    // directly. handleButton should never claim select customIds, so this
    // guard intentionally returns false for them — keeps the name honest.
    expect(isMemoryBrowsePagination(browseHelpers.buildSelect(0, 'all', 'date', null))).toBe(false);
  });

  it('rejects unrelated custom IDs', () => {
    expect(isMemoryBrowsePagination('memory-detail::edit::mem-1')).toBe(false);
    expect(isMemoryBrowsePagination('memory-search::browse::0::all::')).toBe(false);
  });
});
