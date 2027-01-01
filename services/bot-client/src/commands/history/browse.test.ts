/**
 * Tests for the history browse handler.
 *
 * Covers:
 * - handleBrowse: fetches the first page, saves the session, builds embed + components
 * - handleHistoryBrowsePagination: reads the session, fetches the page, updates the message
 * - handleHistoryBrowseSelect: loads the detail card for the picked row (session-scoped)
 * - handleHistoryBrowseBack: refetches the current page from the session
 * - isHistoryBrowsePagination / isHistoryBrowseSelect / isHistoryBrowseBack: custom ID guards
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageFlags } from 'discord.js';
import { makeOk, makeErr, asUserClient } from '../../test/gatewayClientStubs.js';
import { EMBED_CAPS } from '../../utils/embedLimits.js';

const {
  clientsForMock,
  mockSaveHistoryBrowseSession,
  mockFindHistoryBrowseSessionByMessage,
  mockUpdateHistoryBrowseSessionPage,
} = vi.hoisted(() => ({
  clientsForMock: vi.fn(),
  mockSaveHistoryBrowseSession: vi.fn(),
  mockFindHistoryBrowseSessionByMessage: vi.fn(),
  mockUpdateHistoryBrowseSessionPage: vi.fn(),
}));

vi.mock('@tzurot/common-types/generated/commandOptions', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/generated/commandOptions')
  >('@tzurot/common-types/generated/commandOptions');
  return {
    ...actual,
    historyBrowseOptions: (interaction: { options?: { getString: (name: string) => string } }) => ({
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
    // Real Discord form with the requested style, so assertions can pin the
    // literal `<t:<unix>:f>` markup the rows and the detail card must render.
    formatDiscordTimestamp: (d: string | Date, style: string) =>
      `<t:${Math.floor(new Date(d).getTime() / 1000)}:${style}>`,
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  };
});

vi.mock('../../utils/gatewayClients.js', () => ({
  clientsFor: clientsForMock,
}));

// Mock the session-manager-backed functions
vi.mock('./browseSession.js', () => ({
  HISTORY_BROWSE_ENTITY_TYPE: 'history-browse',
  saveHistoryBrowseSession: (...args: unknown[]) => mockSaveHistoryBrowseSession(...args),
  findHistoryBrowseSessionByMessage: (...args: unknown[]) =>
    mockFindHistoryBrowseSessionByMessage(...args),
  updateHistoryBrowseSessionPage: (...args: unknown[]) =>
    mockUpdateHistoryBrowseSessionPage(...args),
}));

import {
  handleBrowse,
  handleHistoryBrowsePagination,
  handleHistoryBrowseSelect,
  handleHistoryBrowseBack,
  isHistoryBrowsePagination,
  isHistoryBrowseSelect,
  isHistoryBrowseBack,
  historyBrowseHelpers,
  HISTORY_BROWSE_SELECT_ID,
  HISTORY_BROWSE_BACK_ID,
  HISTORY_ROWS_PER_PAGE,
} from './browse.js';
import type { DeferredCommandContext } from '../../utils/commandContext/types.js';
import type { ButtonInteraction, StringSelectMenuInteraction } from 'discord.js';

// Test fixtures
const TEST_USER_ID = 'user-123';
const TEST_MESSAGE_ID = 'msg-456';
const TEST_CHANNEL_ID = 'ch-789';
const TEST_SLUG = 'lilith';
const TEST_PERSONALITY_NAME = 'Nova';

const sampleUserRow = {
  id: 'row-user-1',
  role: 'user' as const,
  content: 'Hello character',
  createdAt: '2026-01-15T10:00:00.000Z',
  speakerName: 'Lila',
  incognito: false,
};

const sampleAssistantRow = {
  id: 'row-assistant-1',
  role: 'assistant' as const,
  content: 'Hello human',
  createdAt: '2026-01-15T10:01:00.000Z',
  speakerName: 'Lilith',
  incognito: false,
};

const sampleResponse = {
  messages: [sampleUserRow, sampleAssistantRow],
  total: 2,
  limit: 10,
  offset: 0,
  hasMore: false,
  personalitySlug: TEST_SLUG,
  personalityName: TEST_PERSONALITY_NAME,
  channelId: TEST_CHANNEL_ID,
  personaId: 'persona-1',
  contextEpoch: null,
};

interface HistoryClientStub {
  listHistory: ReturnType<typeof vi.fn>;
  getHistoryRow: ReturnType<typeof vi.fn>;
}

function createStub(): HistoryClientStub {
  return { listHistory: vi.fn(), getHistoryRow: vi.fn() };
}

let stub: HistoryClientStub;

interface MockDeferredContext {
  interaction: {
    user: { id: string; username: string };
    options: { getString: ReturnType<typeof vi.fn> };
  };
  user: { id: string; username: string };
  channelId: string;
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
  deferUpdate: ReturnType<typeof vi.fn>;
  editReply: ReturnType<typeof vi.fn>;
  followUp: ReturnType<typeof vi.fn>;
}

function createDeferredContext(): MockDeferredContext {
  return {
    interaction: {
      user: { id: TEST_USER_ID, username: 'testuser' },
      options: {
        getString: vi.fn((name: string) => (name === 'character' ? TEST_SLUG : null)),
      },
    },
    user: { id: TEST_USER_ID, username: 'testuser' },
    channelId: TEST_CHANNEL_ID,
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

function createSelectInteraction(values: string[]): MockSelectInteraction {
  return {
    customId: HISTORY_BROWSE_SELECT_ID,
    values,
    message: { id: TEST_MESSAGE_ID },
    user: { id: TEST_USER_ID },
    deferUpdate: vi.fn().mockResolvedValue(undefined),
    editReply: vi.fn().mockResolvedValue({ id: TEST_MESSAGE_ID }),
    followUp: vi.fn().mockResolvedValue(undefined),
  };
}

describe('handleBrowse', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    stub.listHistory.mockResolvedValue(makeOk(sampleResponse));
  });

  it('fetches the first page and saves a browse session', async () => {
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(stub.listHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        personalitySlug: TEST_SLUG,
        channelId: TEST_CHANNEL_ID,
        limit: '10',
        offset: '0',
      })
    );
    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
    );

    // Shared list builder: §2.1 title, attributed to the character; prose
    // rows stay unbolded (nameMarkup) with speaker + date on the metadata
    // line, and the footer names both parties.
    const embedData = (
      vi.mocked(context.editReply).mock.calls[0][0] as {
        embeds: { data: { title: string; description: string; footer?: { text: string } } }[];
      }
    ).embeds[0].data;
    expect(embedData.title).toBe(`📜 History with ${TEST_PERSONALITY_NAME}`);
    expect(embedData.description).toContain('**1.** ');
    expect(embedData.description).toContain('└ ');
    expect(embedData.footer?.text).toContain(`between you and ${TEST_PERSONALITY_NAME}`);

    expect(mockSaveHistoryBrowseSession).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: TEST_USER_ID,
        messageId: TEST_MESSAGE_ID,
        channelId: TEST_CHANNEL_ID,
        data: expect.objectContaining({
          kind: 'browse',
          personalitySlug: TEST_SLUG,
          personalityName: TEST_PERSONALITY_NAME,
          channelId: TEST_CHANNEL_ID,
          currentPage: 0,
        }),
      })
    );
  });

  it('marks an incognito row with a word on the metadata line and in the select description', async () => {
    stub.listHistory.mockResolvedValue(
      makeOk({
        ...sampleResponse,
        messages: [{ ...sampleUserRow, incognito: true }],
      })
    );
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    const payload = vi.mocked(context.editReply).mock.calls[0][0] as {
      embeds: { data: { description: string } }[];
      components: { toJSON(): { components: Record<string, unknown>[] } }[];
    };
    // Word mark, never a colour-only signal.
    expect(payload.embeds[0].data.description).toContain('Incognito');
    const selectOption = payload.components[0].toJSON().components[0] as {
      options?: { description?: string }[];
    };
    expect(selectOption.options?.[0]?.description).toContain('· incognito');
  });

  it('renders row timestamps as date AND time', async () => {
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    const embedData = (
      vi.mocked(context.editReply).mock.calls[0][0] as {
        embeds: { data: { description: string } }[];
      }
    ).embeds[0].data;
    // Dynamic timestamp markup: full date + short time ('f' style), pinned to
    // the row's literal unix seconds.
    expect(embedData.description).toContain('<t:1768471200:f>');
  });

  it('renders the select menu and pagination rows (no sort toggle)', async () => {
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    const payload = vi.mocked(context.editReply).mock.calls[0][0] as {
      components: { toJSON(): { components: Record<string, unknown>[] } }[];
    };
    const rows = payload.components.map(row => row.toJSON().components);
    expect(rows).toHaveLength(2);
    expect((rows[0][0] as { custom_id?: string }).custom_id).toBe(HISTORY_BROWSE_SELECT_ID);
    const paginationLabels = rows[1].map(b => (b as { label?: string }).label);
    expect(paginationLabels).not.toContain(expect.stringContaining('Sort'));
    expect(paginationLabels).toContain('Previous');
    expect(paginationLabels).toContain('Next');
  });

  it('renders no components on an empty channel (empty-state embed only)', async () => {
    stub.listHistory.mockResolvedValue(
      makeOk({ ...sampleResponse, messages: [], total: 0, hasMore: false })
    );
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    const payload = vi.mocked(context.editReply).mock.calls[0][0] as {
      components: unknown[];
      embeds: { data: { description: string } }[];
    };
    expect(payload.components).toHaveLength(0);
    expect(payload.embeds[0].data.description).toContain('No history with this character');
  });

  it('shows the transient error when the API call fails', async () => {
    stub.listHistory.mockResolvedValue(makeErr(500, 'Server error'));
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("Couldn't load the history") })
    );
    expect(mockSaveHistoryBrowseSession).not.toHaveBeenCalled();
  });

  it('handles unexpected errors gracefully', async () => {
    stub.listHistory.mockRejectedValue(new Error('network'));
    const context = createDeferredContext();

    await handleBrowse(context as unknown as DeferredCommandContext);

    expect(context.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.any(String) })
    );
  });
});

describe('handleHistoryBrowsePagination', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
  });

  it('fetches the new page and updates the message when the session exists', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue({
      data: {
        kind: 'browse',
        personalitySlug: TEST_SLUG,
        personalityName: TEST_PERSONALITY_NAME,
        channelId: TEST_CHANNEL_ID,
        currentPage: 0,
      },
    });
    stub.listHistory.mockResolvedValue(
      makeOk({
        ...sampleResponse,
        messages: [sampleAssistantRow],
        total: 25,
        offset: 10,
        hasMore: true,
      })
    );

    const customId = historyBrowseHelpers.build(1, 'all', 'date', null);
    const interaction = createButtonInteraction(customId);

    await handleHistoryBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(stub.listHistory).toHaveBeenCalledWith(
      expect.objectContaining({
        personalitySlug: TEST_SLUG,
        channelId: TEST_CHANNEL_ID,
        offset: String(HISTORY_ROWS_PER_PAGE),
      })
    );
    expect(interaction.editReply).toHaveBeenCalled();
    // The shared page render carries BOTH component rows: the row select and
    // the pagination buttons (no sort toggle on this surface).
    const payload = vi.mocked(interaction.editReply).mock.calls[0][0] as {
      components: { toJSON(): { components: Record<string, unknown>[] } }[];
    };
    const rows = payload.components.map(row => row.toJSON().components);
    expect((rows[0][0] as { custom_id?: string }).custom_id).toBe(HISTORY_BROWSE_SELECT_ID);
    const paginationLabels = rows[1].map(b => (b as { label?: string }).label);
    expect(paginationLabels).toContain('Previous');
    expect(paginationLabels).toContain('Next');
    expect(mockUpdateHistoryBrowseSessionPage).toHaveBeenCalledWith(
      expect.objectContaining({ newPage: 1, messageId: TEST_MESSAGE_ID })
    );
  });

  it('follows up with the shared page-load failure when the fetch fails', async () => {
    // Null fetch → the shared helper's generic fallback (classifyGatewayFailure
    // with null): "Failed to load the page", ephemeral, and the current view
    // stays untouched.
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue({
      data: {
        kind: 'browse',
        personalitySlug: TEST_SLUG,
        personalityName: TEST_PERSONALITY_NAME,
        channelId: TEST_CHANNEL_ID,
        currentPage: 0,
      },
    });
    stub.listHistory.mockResolvedValue(makeErr(500, 'Server error'));
    const interaction = createButtonInteraction(historyBrowseHelpers.build(1, 'all', 'date', null));

    await handleHistoryBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Failed to load the page'),
        flags: MessageFlags.Ephemeral,
      })
    );
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(mockUpdateHistoryBrowseSessionPage).not.toHaveBeenCalled();
  });

  it('acks first and shows the expired message via followUp when the session is missing', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue(null);
    const interaction = createButtonInteraction(historyBrowseHelpers.build(2, 'all', 'date', null));

    await handleHistoryBrowsePagination(interaction as unknown as ButtonInteraction);

    // Acknowledgment must happen BEFORE the session lookup so we stay inside
    // Discord's 3-second interaction window regardless of Redis latency.
    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('expired') })
    );
    expect(stub.listHistory).not.toHaveBeenCalled();
  });

  it('ignores interactions with non-browse custom IDs', async () => {
    const interaction = createButtonInteraction('other::foo');

    await handleHistoryBrowsePagination(interaction as unknown as ButtonInteraction);

    expect(mockFindHistoryBrowseSessionByMessage).not.toHaveBeenCalled();
    expect(stub.listHistory).not.toHaveBeenCalled();
  });
});

describe('handleHistoryBrowseSelect', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue({
      data: {
        kind: 'browse',
        personalitySlug: TEST_SLUG,
        personalityName: TEST_PERSONALITY_NAME,
        channelId: TEST_CHANNEL_ID,
        currentPage: 0,
      },
    });
    stub.getHistoryRow.mockResolvedValue(makeOk(sampleAssistantRow));
  });

  it('loads the detail card for the picked row using the session context', async () => {
    const interaction = createSelectInteraction(['row-assistant-1']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    expect(stub.getHistoryRow).toHaveBeenCalledWith('row-assistant-1', {
      personalitySlug: TEST_SLUG,
      channelId: TEST_CHANNEL_ID,
    });
    const payload = vi.mocked(interaction.editReply).mock.calls[0][0] as {
      embeds: { data: { title: string; fields: { name: string; value: string }[] } }[];
      components: { toJSON(): { components: Record<string, unknown>[] } }[];
    };
    expect(payload.embeds[0].data.title).toBe(`📜 History Message — ${TEST_PERSONALITY_NAME}`);
    const fields = Object.fromEntries(payload.embeds[0].data.fields.map(f => [f.name, f.value]));
    // Speaker attribution: the assistant row's speaker is the CHARACTER,
    // even though the row's stored persona is the invoker's.
    expect(fields.Speaker).toBe('Lilith');
    expect(fields.Role).toBe('AI');
    // Ordinary turn: no Mode field (absent, not blank — and never a
    // colour-only signal).
    expect(fields.Mode).toBeUndefined();
    // Detail carries only a Back button — no action buttons on this surface.
    const buttons = payload.components[0].toJSON().components;
    expect(buttons).toHaveLength(1);
    expect((buttons[0] as { custom_id?: string }).custom_id).toBe(HISTORY_BROWSE_BACK_ID);
  });

  it('marks an incognito row with a Mode word and renders Sent as a dynamic timestamp', async () => {
    stub.getHistoryRow.mockResolvedValue(makeOk({ ...sampleAssistantRow, incognito: true }));
    const interaction = createSelectInteraction(['row-assistant-1']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    const payload = vi.mocked(interaction.editReply).mock.calls[0][0] as {
      embeds: { data: { fields: { name: string; value: string }[] } }[];
    };
    const fields = Object.fromEntries(payload.embeds[0].data.fields.map(f => [f.name, f.value]));
    expect(fields.Mode).toBe('Incognito');
    expect(fields.Sent).toBe('<t:1768471260:f>');
  });

  it('discloses a cut long ASSISTANT reply with the notice, said once (no footer suffix)', async () => {
    // Longer than the embed description budget — a long character reply is
    // the COMMON case for a cut (full content lives in the one history row),
    // and the card must say so once: the notice in the description. The
    // footer stays the message id — no `· truncated` suffix.
    const longContent = 'x'.repeat(EMBED_CAPS.description + 100);
    stub.getHistoryRow.mockResolvedValue(makeOk({ ...sampleAssistantRow, content: longContent }));
    const interaction = createSelectInteraction(['row-assistant-1']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    const payload = vi.mocked(interaction.editReply).mock.calls[0][0] as {
      embeds: { data: { description: string; footer?: { text: string } } }[];
    };
    expect(payload.embeds[0].data.description).toContain(
      '(Cut here: the full message is too long for this card.)'
    );
    expect(payload.embeds[0].data.footer?.text).toContain('Message ID:');
    expect(payload.embeds[0].data.footer?.text).not.toContain('· truncated');
  });

  it('shows the expired message when the session is missing', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue(null);
    const interaction = createSelectInteraction(['row-assistant-1']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    expect(stub.getHistoryRow).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('expired') })
    );
  });

  it('shows the not-found shape when the row lookup 404s', async () => {
    stub.getHistoryRow.mockResolvedValue(makeErr(404, 'not found'));
    const interaction = createSelectInteraction(['row-gone']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    expect(interaction.editReply).not.toHaveBeenCalled();
    const call = interaction.followUp.mock.calls[0][0] as { content: string };
    expect(call.content).toContain('not found');
  });

  it('shows the TRANSIENT shape (not not-found) when the row lookup fails with a server error', async () => {
    // The row was on the user's screen seconds ago — a 500 must read as
    // "try again", never as "not found".
    stub.getHistoryRow.mockResolvedValue(makeErr(500, 'Server error'));
    const interaction = createSelectInteraction(['row-1']);

    await handleHistoryBrowseSelect(interaction as unknown as StringSelectMenuInteraction);

    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledTimes(1);
    const call = interaction.followUp.mock.calls[0][0] as { content: string };
    expect(call.content).toContain("Couldn't load that message right now.");
    expect(call.content).not.toContain('not found');
  });
});

describe('handleHistoryBrowseBack', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    stub = createStub();
    clientsForMock.mockReturnValue({ userClient: asUserClient(stub) });
    stub.listHistory.mockResolvedValue(makeOk({ ...sampleResponse, offset: 10, hasMore: true }));
  });

  it('refetches the CURRENT page and rebuilds the list view', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue({
      data: {
        kind: 'browse',
        personalitySlug: TEST_SLUG,
        personalityName: TEST_PERSONALITY_NAME,
        channelId: TEST_CHANNEL_ID,
        currentPage: 1,
      },
    });
    const interaction = createButtonInteraction(HISTORY_BROWSE_BACK_ID);

    await handleHistoryBrowseBack(interaction as unknown as ButtonInteraction);

    expect(interaction.deferUpdate).toHaveBeenCalled();
    expect(stub.listHistory).toHaveBeenCalledWith(
      expect.objectContaining({ offset: String(HISTORY_ROWS_PER_PAGE) })
    );
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: expect.any(Array), components: expect.any(Array) })
    );
    // Back is a plain refetch — the session page does not move.
    expect(mockUpdateHistoryBrowseSessionPage).not.toHaveBeenCalled();
  });

  it('shows the expired message when the session is missing', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue(null);
    const interaction = createButtonInteraction(HISTORY_BROWSE_BACK_ID);

    await handleHistoryBrowseBack(interaction as unknown as ButtonInteraction);

    expect(stub.listHistory).not.toHaveBeenCalled();
    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('expired') })
    );
  });

  it('follows up with the shared page-load failure when the refetch fails', async () => {
    mockFindHistoryBrowseSessionByMessage.mockResolvedValue({
      data: {
        kind: 'browse',
        personalitySlug: TEST_SLUG,
        personalityName: TEST_PERSONALITY_NAME,
        channelId: TEST_CHANNEL_ID,
        currentPage: 1,
      },
    });
    stub.listHistory.mockResolvedValue(makeErr(500, 'Server error'));
    const interaction = createButtonInteraction(HISTORY_BROWSE_BACK_ID);

    await handleHistoryBrowseBack(interaction as unknown as ButtonInteraction);

    expect(interaction.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Failed to load the page'),
        flags: MessageFlags.Ephemeral,
      })
    );
    expect(interaction.editReply).not.toHaveBeenCalled();
    // Back is a plain refetch — the session page does not move, on failure
    // or otherwise.
    expect(mockUpdateHistoryBrowseSessionPage).not.toHaveBeenCalled();
  });
});

describe('custom ID guards', () => {
  it('isHistoryBrowsePagination recognizes browse pagination buttons', () => {
    expect(isHistoryBrowsePagination(historyBrowseHelpers.build(0, 'all', 'date', null))).toBe(
      true
    );
  });

  it('isHistoryBrowsePagination deliberately does NOT match the select customId', () => {
    expect(isHistoryBrowsePagination(HISTORY_BROWSE_SELECT_ID)).toBe(false);
  });

  it('isHistoryBrowseSelect matches only the select customId', () => {
    expect(isHistoryBrowseSelect(HISTORY_BROWSE_SELECT_ID)).toBe(true);
    expect(isHistoryBrowseSelect(historyBrowseHelpers.build(0, 'all', 'date', null))).toBe(false);
    expect(isHistoryBrowseSelect('memory-detail::select')).toBe(false);
  });

  it('isHistoryBrowseBack matches only the back customId', () => {
    expect(isHistoryBrowseBack(HISTORY_BROWSE_BACK_ID)).toBe(true);
    expect(isHistoryBrowseBack('memory-detail::back')).toBe(false);
    expect(isHistoryBrowseBack('history::destructive::confirm_button::history-purge::ch-1')).toBe(
      false
    );
  });
});
