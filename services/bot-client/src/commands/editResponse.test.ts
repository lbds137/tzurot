import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ChannelType, DiscordAPIError, MessageFlags, RESTJSONErrorCodes } from 'discord.js';
import { EDIT_RESPONSE_MAX_CONTENT_LENGTH } from '@tzurot/common-types/constants/discord';
import { API_ERROR_SUBCODE } from '@tzurot/common-types/constants/error';
import { buildFooterLines } from '@tzurot/common-types/constants/footerLines';
import { EditResponseCustomIds } from '../utils/customIds.js';
import editResponse from './editResponse.js';

const lockStore = new Map<string, string>();

const mocks = vi.hoisted(() => ({
  getEditableMessage: vi.fn(),
  checkEditAssistantMessage: vi.fn(),
  editAssistantMessage: vi.fn(),
  getWebhook: vi.fn(),
  storeWebhookMessage: vi.fn(),
  getTTSAudio: vi.fn(),
  requestTtsRegeneration: vi.fn(),
  redisGet: vi.fn(),
  redisSet: vi.fn(),
  redisDel: vi.fn(),
}));

vi.mock('../utils/gatewayClients.js', () => ({
  clientsFor: () => ({
    userClient: {
      getEditableMessage: mocks.getEditableMessage,
      checkEditAssistantMessage: mocks.checkEditAssistantMessage,
      editAssistantMessage: mocks.editAssistantMessage,
    },
  }),
}));
vi.mock('../services/serviceRegistry.js', () => ({
  getWebhookManager: () => ({ getWebhook: mocks.getWebhook }),
}));
vi.mock('../redis.js', () => ({
  redis: {
    get: mocks.redisGet,
    set: mocks.redisSet,
    del: mocks.redisDel,
  },
  redisService: { storeWebhookMessage: mocks.storeWebhookMessage, getTTSAudio: mocks.getTTSAudio },
}));

vi.mock('../utils/gatewayServiceCalls.js', async importOriginal => ({
  // Only the long-poll regen call is faked; the rest of the module stays real.
  ...(await importOriginal<typeof import('../utils/gatewayServiceCalls.js')>()),
  requestTtsRegeneration: mocks.requestTtsRegeneration,
}));

vi.mock('../startup.js', () => ({
  getValidatedServiceSecret: () => 'test-service-secret',
}));

const MODEL_LINE = `-# ${buildFooterLines({ modelUsed: 'x/y' })[0]}`;
/** A legacy standalone incognito line, as older replies carry it. */
const INCOGNITO_LINE = '-# 👻 Incognito Mode • Memories not being saved';

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

interface FakeChunk {
  id: string;
  webhookId: string | null;
  content: string;
  author: { id: string; username: string; displayAvatarURL: () => string };
  edit: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
}

function chunk(id: string, content: string, webhookId: string | null = 'wh-1'): FakeChunk {
  return {
    id,
    webhookId,
    content,
    author: { id: 'author', username: 'Lilith', displayAvatarURL: () => 'https://cdn/a.png' },
    edit: vi.fn(),
    delete: vi.fn(),
  };
}

function resetRedisLocks(): void {
  lockStore.clear();
  mocks.redisGet.mockImplementation(async (key: string) => lockStore.get(key) ?? null);
  mocks.redisSet.mockImplementation(
    async (key: string, value: string, _px?: string, _ttl?: number, nx?: string) => {
      if (nx === 'NX' && lockStore.has(key)) {
        return null;
      }
      lockStore.set(key, value);
      return 'OK';
    }
  );
  mocks.redisDel.mockImplementation(async (key: string) => (lockStore.delete(key) ? 1 : 0));
}

function modalInteraction(
  text: string,
  chunks: FakeChunk[],
  channelOverrides = {},
  rowId = 'row-1'
) {
  const channel = {
    type: ChannelType.GuildText,
    id: 'chan-1',
    isTextBased: () => true,
    isThread: () => false,
    isDMBased: () => false,
    send: vi.fn().mockResolvedValue({ id: 'dm-new' }),
    messages: {
      fetch: vi.fn(async (id: string) => {
        const found = chunks.find(c => c.id === id);
        if (found === undefined) {
          throw new Error('gone');
        }
        return found;
      }),
    },
    ...channelOverrides,
  };
  const interaction = {
    customId: EditResponseCustomIds.submit('chan-1', 'm1', rowId),
    user: { id: 'u1', username: 'lila', displayName: 'Lila', bot: false },
    deferred: false,
    replied: false,
    ephemeral: true,
    deferReply: vi.fn(async () => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(),
    followUp: vi.fn(),
    reply: vi.fn(),
    fields: { getTextInputValue: vi.fn().mockReturnValue(text) },
    client: {
      user: { id: 'bot-client-id' },
      channels: { fetch: vi.fn().mockResolvedValue(channel) },
    },
  };
  return { channel, interaction };
}

function webhookStub() {
  return {
    id: 'wh-1',
    editMessage: vi.fn(),
    send: vi.fn().mockResolvedValue({ id: 'new-1' }),
    deleteMessage: vi.fn(),
  };
}

function lastReply(interaction: { editReply: ReturnType<typeof vi.fn> }): string {
  return (interaction.editReply.mock.calls.at(-1)?.[0] as { content: string }).content;
}

const handleModal = editResponse.handleModal as NonNullable<typeof editResponse.handleModal>;

describe('Edit Response — definition', () => {
  it('is a modal-mode message context menu named Edit Response', () => {
    expect(editResponse.data.name).toBe('Edit Response');
    expect(editResponse.deferralMode).toBe('modal');
    expect(editResponse.modalPrefix).toBe('edit-response');
  });
});

describe('Edit Response — open', () => {
  function openInteraction(
    target: Record<string, unknown>,
    interactionOverrides: Record<string, unknown> = {}
  ) {
    return {
      targetMessage: { id: 'm1', webhookId: 'wh-1', author: { id: 'someone' }, ...target },
      client: { user: { id: 'bot-1' } },
      guildId: 'guild-1',
      channel: { id: 'chan-1', type: ChannelType.GuildText },
      channelId: 'chan-1',
      user: { id: 'u1' },
      deferred: false,
      replied: false,
      reply: vi.fn(),
      editReply: vi.fn(),
      followUp: vi.fn(),
      showModal: vi.fn(),
      ...interactionOverrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedisLocks();
  });

  it('replies ephemerally and skips the gateway for a non-character message', async () => {
    const interaction = openInteraction({ webhookId: null });

    await editResponse.execute(interaction as never);

    expect(mocks.getEditableMessage).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("isn't from a character"),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  it('shows an ephemeral error and no modal on a gateway 404', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: false,
      status: 404,
      error: 'nf',
      kind: 'http',
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("isn't one of your character replies"),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  describe('retention-age 404 handling', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-01T12:00:00.000Z'));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('tells the user a >30-day reply is too old to edit on a gateway 404', async () => {
      mocks.getEditableMessage.mockResolvedValue({
        ok: false,
        status: 404,
        error: 'nf',
        kind: 'http',
      });
      const interaction = openInteraction({
        createdTimestamp: Date.now() - 35 * 86_400_000,
      });

      await editResponse.execute(interaction as never);

      expect(interaction.showModal).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining('older than 30 days and can no longer be edited'),
          flags: MessageFlags.Ephemeral,
        })
      );
    });

    it('keeps the not-yours message on a gateway 404 for a <30-day reply', async () => {
      mocks.getEditableMessage.mockResolvedValue({
        ok: false,
        status: 404,
        error: 'nf',
        kind: 'http',
      });
      const interaction = openInteraction({
        createdTimestamp: Date.now() - 5 * 86_400_000,
      });

      await editResponse.execute(interaction as never);

      expect(interaction.showModal).not.toHaveBeenCalled();
      expect(interaction.reply).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining("isn't one of your character replies"),
          flags: MessageFlags.Ephemeral,
        })
      );
    });
  });

  it('rejects a foreign-bot webhook without calling the gateway', async () => {
    const interaction = openInteraction({
      webhookId: 'wh-1',
      applicationId: 'other-bot',
    });

    await editResponse.execute(interaction as never);

    expect(mocks.getEditableMessage).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("isn't from a character"),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  it('rejects a DM message authored by another user without calling the gateway', async () => {
    const interaction = openInteraction(
      { webhookId: null, author: { id: 'other-user' } },
      { guildId: null, channel: { id: 'dm-1', type: ChannelType.DM }, channelId: 'dm-1' }
    );

    await editResponse.execute(interaction as never);

    expect(mocks.getEditableMessage).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("isn't from a character"),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  it('proceeds to the gateway for a DM message authored by the bot', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-dm-1',
        content: 'stored dm reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    const interaction = openInteraction(
      { webhookId: null, author: { id: 'bot-1' } },
      { guildId: null, channel: { id: 'dm-1', type: ChannelType.DM }, channelId: 'dm-1' }
    );

    await editResponse.execute(interaction as never);

    expect(mocks.getEditableMessage).toHaveBeenCalledWith('m1');
    expect(interaction.showModal).toHaveBeenCalledTimes(1);
  });

  it('replies with the classified transient spec, not "not yours", on a non-404 lookup failure', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: false,
      status: 0,
      error: 'timed out',
      kind: 'timeout',
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    const { content } = interaction.reply.mock.calls[0][0] as { content: string };
    expect(content).toContain("Couldn't load the response right now. Please try again later.");
    expect(content).not.toContain("isn't one of your character replies");
  });

  it('does not report "not yours" for an HTTP 503 lookup failure', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: false,
      status: 503,
      error: 'upstream unavailable',
      kind: 'http',
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    const { content } = interaction.reply.mock.calls[0][0] as { content: string };
    expect(content).not.toContain("isn't one of your character replies");
  });

  it('refuses a response longer than the edit limit', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'a'.repeat(EDIT_RESPONSE_MAX_CONTENT_LENGTH + 1),
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('too long') })
    );
  });

  it('refuses to open the modal for a locked memory', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'blocked', reason: 'locked' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('memory is locked') })
    );
  });

  it('refuses to open the modal when the memory cannot be updated safely', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'blocked', reason: 'chunked' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining("can't be updated safely") })
    );
  });

  it('refuses to open the modal while a reroll holds the row lock', async () => {
    lockStore.set('reroll:lock:row-1', 'attempt-1');
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('being rerolled right now'),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  it('refuses to open the modal with the already-editing message when an edit holds the row lock', async () => {
    lockStore.set('reroll:lock:row-1', 'edit:attempt-1');
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('already being edited'),
        flags: MessageFlags.Ephemeral,
      })
    );
  });

  it('fails closed with the lock-unavailable message when Redis throws on modal open', async () => {
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: 'row-1',
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    mocks.redisGet.mockRejectedValueOnce(new Error('redis down'));
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    const { content } = interaction.reply.mock.calls[0][0] as { content: string };
    expect(content).toContain(
      "Couldn't check whether this reply is currently being updated. Please try again in a moment."
    );
    expect(content).not.toContain("Couldn't load the response");
  });

  it('replies with a classified failure and no modal when the lookup throws', async () => {
    mocks.getEditableMessage.mockRejectedValue(new Error('gateway down'));
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith(
      expect.objectContaining({ flags: MessageFlags.Ephemeral })
    );
  });

  it('shows the modal prefilled with the stored text and carries the row id', async () => {
    const uuid = 'a1b2c3d4-e5f6-4789-abcd-ef0123456789';
    mocks.getEditableMessage.mockResolvedValue({
      ok: true,
      data: {
        rowId: uuid,
        content: 'stored reply',
        discordMessageIds: ['m1'],
        personalityId: 'p1',
        memorySync: { kind: 'sync' },
      },
    });
    const interaction = openInteraction({});

    await editResponse.execute(interaction as never);

    expect(mocks.getEditableMessage).toHaveBeenCalledWith('m1');
    const modal = interaction.showModal.mock.calls[0][0].toJSON();
    expect(modal.custom_id.length).toBeLessThanOrEqual(100);
    expect(EditResponseCustomIds.parse(modal.custom_id)).toEqual({
      action: 'submit',
      channelId: 'chan-1',
      messageId: 'm1',
      rowId: uuid,
    });
    expect(modal.title).toBe('Edit Response');
    expect(modal.components[0].component).toMatchObject({
      value: 'stored reply',
      max_length: EDIT_RESPONSE_MAX_CONTENT_LENGTH,
      required: true,
    });
  });
});

describe('Edit Response — submit', () => {
  const okLookup = (
    ids: string[],
    memorySync: Record<string, string> = { kind: 'sync' },
    content = 'old',
    rowId = 'row-1'
  ) => ({
    ok: true,
    data: { rowId, content, discordMessageIds: ids, personalityId: 'p1', memorySync },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetRedisLocks();
    mocks.editAssistantMessage.mockResolvedValue({
      ok: true,
      data: { edited: true, memory: { kind: 'synced' } },
    });
  });

  it('defers first, then runs a failed pre-check with zero Discord mutations and no PATCH', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue({
      ok: false,
      status: 404,
      error: 'nf',
      kind: 'http',
    });
    const chunks = [chunk('m1', 'old')];
    const { interaction, channel } = modalInteraction('new', chunks);

    await handleModal(interaction as never);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(wh.send).not.toHaveBeenCalled();
    expect(wh.deleteMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("isn't one of your character replies");
  });

  it('rejects empty text without touching the gateway', async () => {
    const { interaction } = modalInteraction('   ', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain('cannot be empty');
  });

  it('strips a footer pasted into the modal before saving, leaving one footer on Discord', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction(`new text\n${MODEL_LINE}`, [
      chunk('m1', `old\n${MODEL_LINE}`),
    ]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new text',
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new text',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
    const rendered = wh.editMessage.mock.calls[0][1].content as string;
    expect(rendered).toBe(`new text\n${MODEL_LINE}`);
    expect(countOccurrences(rendered, MODEL_LINE)).toBe(1);
  });

  it('collapses a doubled live footer to one footer when the text changes', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const doubled = `old\n${MODEL_LINE}\n${INCOGNITO_LINE}\n${MODEL_LINE}\n${INCOGNITO_LINE}`;
    const { interaction } = modalInteraction('new text', [chunk('m1', doubled)]);

    await handleModal(interaction as never);

    const rendered = wh.editMessage.mock.calls[0][1].content as string;
    expect(rendered).toBe(`new text\n${MODEL_LINE}\n${INCOGNITO_LINE}`);
    expect(countOccurrences(rendered, MODEL_LINE)).toBe(1);
    expect(countOccurrences(rendered, INCOGNITO_LINE)).toBe(1);
  });

  it('replies with the empty validation and skips the gateway for a footer-only submission', async () => {
    const { interaction } = modalInteraction(`${MODEL_LINE}\n${INCOGNITO_LINE}`, [
      chunk('m1', 'old'),
    ]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain('cannot be empty');
  });

  it('does not mutate or PATCH when a live chunk belongs to another webhook', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old', 'other-webhook')]);

    await handleModal(interaction as never);

    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it('does not mutate or PATCH when a chunk can no longer be fetched', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1', 'm2']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it('short-circuits an unchanged submit with no Discord call and no PATCH', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction, channel } = modalInteraction('old', [chunk('m1', `old\n${MODEL_LINE}`)]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('No changes to save.');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(wh.send).not.toHaveBeenCalled();
    expect(wh.deleteMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('treats an identical resubmit of a footer-shaped stored reply as unchanged', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = 'Reply\n-# ⚠️ model text';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction, channel } = modalInteraction(stored, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('No changes to save.');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('treats an identical resubmit of a stored reply ending in a real footer as unchanged', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = `old\n${MODEL_LINE}`;
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction, channel } = modalInteraction(stored, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('No changes to save.');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('replies with the footer-repair hint on an untouched resubmit of a reply stored with a footer', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = `old\n${MODEL_LINE}`;
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction, channel } = modalInteraction(stored, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe(
      '❌ No changes to save. Your saved response ends in a copy of the footer; delete it and submit again to fix a doubled footer.'
    );
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('replies exactly No changes to save, with no hint, for a plain stored reply', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, 'stored text'));
    const { interaction } = modalInteraction('stored text', [chunk('m1', 'stored text')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe('❌ No changes to save.');
  });

  it('replies exactly No changes to save, with no hint, on untouched resubmit of a TTS-notice-only reply', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = '-# ⚠️ only';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(stored, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe('❌ No changes to save.');
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('repairs a stored reply that has a pasted footer when the user deletes the footer line', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = `old\n${MODEL_LINE}`;
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction('old', [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'old',
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'old',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('treats a submit whose only change is a pasted footer as unchanged', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, 'stored text'));
    const { interaction, channel } = modalInteraction(`stored text\n${MODEL_LINE}`, [
      chunk('m1', `stored text\n${MODEL_LINE}`),
    ]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('No changes to save.');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('saves a footer-shaped line the user typed when the stored reply ends in one', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = 'Reply\n-# ⚠️ model text';
    const submitted = 'Changed\n-# ⚠️ model text';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(submitted, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('saves a typed footer-shaped line added to a plain stored reply as typed', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const submitted = 'Reply\n-# ⚠️ new line';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, 'Reply'));
    const { interaction } = modalInteraction(submitted, [chunk('m1', 'Reply')]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('saves a reply made only of TTS-notice-shaped lines, not an empty reply', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = '-# ⚠️ only';
    const submitted = '-# ⚠️ changed';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(submitted, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: submitted,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('saves an edit of a stored reply ending in a model footer without doubling the footer', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = `old\n${MODEL_LINE}`;
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(`new\n${MODEL_LINE}`, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new',
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
    const rendered = wh.editMessage.mock.calls[0][1].content as string;
    expect(countOccurrences(rendered, MODEL_LINE)).toBe(1);
  });

  it('strips a pasted footer that follows a kept TTS-notice-shaped line, in one check', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = 'Reply\n-# ⚠️ model text';
    const submitted = `Changed\n-# ⚠️ model text\n${MODEL_LINE}`;
    const expected = 'Changed\n-# ⚠️ model text';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(submitted, [chunk('m1', stored)]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledTimes(1);
    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: expected,
      rowId: 'row-1',
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: expected,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('treats a whitespace-only difference as an edit (text is stored as typed)', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('old ', [chunk('m1', `old\n${MODEL_LINE}`)]);

    await handleModal(interaction as never);

    expect(wh.editMessage).toHaveBeenCalledTimes(1);
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'old ',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('edits each chunk in place, reattaches the footer and PATCHes the same ids', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new text', [chunk('m1', `old\n${MODEL_LINE}`)], {
      isThread: () => true,
      id: 'thread-9',
    });

    await handleModal(interaction as never);

    expect(wh.editMessage).toHaveBeenCalledWith('m1', {
      content: `new text\n${MODEL_LINE}`,
      threadId: 'thread-9',
      attachments: [],
      allowedMentions: { parse: [] },
    });
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new text',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
    expect(lastReply(interaction)).toBe('✅ Response edited.');
  });

  it('sends extra chunks, records them and appends their ids when the text grows', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const long = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}`;
    const { interaction } = modalInteraction(long, [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(wh.send).toHaveBeenCalledWith(
      expect.objectContaining({ username: 'Lilith', avatarURL: 'https://cdn/a.png' })
    );
    expect(mocks.storeWebhookMessage).toHaveBeenCalledWith('new-1', 'p1');
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: long,
      discordMessageIds: ['m1', 'new-1'],
      rowId: 'row-1',
    });
  });

  it('deletes surplus chunks and trims the ids when the text shrinks', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1', 'm2']));
    const { interaction } = modalInteraction('short', [
      chunk('m1', 'old one'),
      chunk('m2', 'old two'),
    ]);

    await handleModal(interaction as never);

    expect(wh.deleteMessage).toHaveBeenCalledWith('m2', undefined);
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'short',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('replies with the partial text and stores the surviving ids when a surplus delete fails', async () => {
    const wh = webhookStub();
    wh.deleteMessage.mockRejectedValueOnce(new Error('nope'));
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1', 'm2']));
    const { interaction } = modalInteraction('short', [
      chunk('m1', 'old one'),
      chunk('m2', 'old two'),
    ]);

    await handleModal(interaction as never);

    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'short',
      discordMessageIds: ['m1', 'm2'],
      rowId: 'row-1',
    });
    expect(lastReply(interaction)).toBe(
      "✅ Response edited, but part of it couldn't be updated on Discord."
    );
  });

  it('keeps the DM speaker prefix on chunk 0 and edits through the message', async () => {
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const dm = chunk('m1', '**Lilith:** old', null);
    const { interaction } = modalInteraction('new', [dm], {
      type: ChannelType.DM,
      isDMBased: () => true,
    });

    await handleModal(interaction as never);

    expect(dm.edit).toHaveBeenCalledWith({
      content: '**Lilith:** new',
      attachments: [],
      allowedMentions: { parse: [] },
    });
    expect(mocks.getWebhook).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'new',
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('refuses a non-webhook message in a guild channel without mutating or PATCHing', async () => {
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const other = chunk('m1', 'old', null);
    const { interaction } = modalInteraction('new', [other]);

    await handleModal(interaction as never);

    expect(other.edit).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it.each([
    [{ kind: 'blocked', reason: 'locked' }, 'memory is locked. Unlock it in /memory to edit.'],
    [{ kind: 'blocked', reason: 'chunked' }, "memory can't be updated safely"],
    [{ kind: 'blocked', reason: 'ambiguous' }, "memory can't be updated safely"],
    [{ kind: 'blocked', reason: 'off-template' }, "memory can't be updated safely"],
  ])(
    'refuses a blocked memory (%o) before any Discord fetch or mutation',
    async (memorySync, expected) => {
      const wh = webhookStub();
      mocks.getWebhook.mockResolvedValue(wh);
      mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], memorySync));
      const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

      await handleModal(interaction as never);

      expect(channel.messages.fetch).not.toHaveBeenCalled();
      expect(wh.editMessage).not.toHaveBeenCalled();
      expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
      expect(lastReply(interaction)).toContain(expected);
    }
  );

  it('refuses a reply the gateway says cannot be stored, naming the separator', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(
      okLookup(['m1'], { kind: 'blocked', reason: 'reply-off-template' })
    );
    const { interaction, channel } = modalInteraction('a\n{assistant}: b', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain('"{assistant}:"');
  });

  it('sends the submitted text to the edit-check call, not the plain lookup', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], { kind: 'none' }));
    const { interaction } = modalInteraction('a\n{assistant}: b', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).toHaveBeenCalledWith('m1', {
      content: 'a\n{assistant}: b',
      rowId: 'row-1',
    });
    expect(mocks.getEditableMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).toHaveBeenCalled();
  });

  it('passes the thread id when the reply lives in a thread', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')], {
      type: ChannelType.PublicThread,
      isThread: () => true,
      id: 'thread-7',
    });

    await handleModal(interaction as never);

    expect(wh.editMessage).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({ threadId: 'thread-7' })
    );
  });

  it('ignores a modal submit whose custom id is not a submit action', async () => {
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);
    interaction.customId = 'edit-response::bogus';

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain('Something went wrong editing the response.');
  });

  it('tells the user to reopen the editor for a legacy 2-segment submit custom id', async () => {
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);
    interaction.customId = 'edit-response::submit::chan-1::m1';

    await handleModal(interaction as never);

    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain(
      'This edit dialog is out of date. Open Edit Response again to edit the reply.'
    );
  });

  it('refuses without creating a webhook when the channel is not webhook-capable', async () => {
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')], {
      type: ChannelType.GuildVoice,
    });

    await handleModal(interaction as never);

    expect(mocks.getWebhook).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it('refuses a non-webhook message in a channel that cannot send', async () => {
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const other = chunk('m1', 'old', null);
    const { interaction } = modalInteraction('new', [other], { send: undefined });

    await handleModal(interaction as never);

    expect(other.edit).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it('refuses without mutating when the webhook cannot be resolved', async () => {
    mocks.getWebhook.mockRejectedValue(new Error('Missing Permissions'));
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it('replies with the classified failure when the submit handler throws', async () => {
    mocks.checkEditAssistantMessage.mockRejectedValue(new Error('boom'));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'failed' }, false],
    [{ kind: 'blocked', reason: 'locked' }, false],
    [{ kind: 'failed' }, true],
  ])('says the memory was not updated when the PATCH reports %o', async (memory, partial) => {
    const wh = webhookStub();
    if (partial) {
      wh.deleteMessage.mockRejectedValueOnce(new Error('nope'));
    }
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(partial ? ['m1', 'm2'] : ['m1']));
    mocks.editAssistantMessage.mockResolvedValue({ ok: true, data: { edited: true, memory } });
    const chunks = partial ? [chunk('m1', 'a'), chunk('m2', 'b')] : [chunk('m1', 'a')];
    const { interaction } = modalInteraction('short', chunks);

    await handleModal(interaction as never);

    const reply = lastReply(interaction);
    expect(reply).toContain("the character's memory couldn't be updated to match");
    expect(reply).not.toBe('✅ Response edited.');
    expect(reply.includes('part of it')).toBe(partial);
  });

  it('does not PATCH when Discord refuses the first edit as UnknownWebhook', async () => {
    const wh = webhookStub();
    wh.editMessage.mockRejectedValue(
      new DiscordAPIError(
        { code: RESTJSONErrorCodes.UnknownWebhook, message: 'x' },
        RESTJSONErrorCodes.UnknownWebhook,
        404,
        'PATCH',
        'url',
        {}
      )
    );
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lastReply(interaction)).toContain("can't edit this message anymore");
  });

  it.each([500, 404])(
    'reports a failed history update (status %i) after Discord was edited',
    async status => {
      const wh = webhookStub();
      mocks.getWebhook.mockResolvedValue(wh);
      mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
      mocks.editAssistantMessage.mockResolvedValue({
        ok: false,
        status,
        error: 'down',
        kind: 'http',
      });
      const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

      await handleModal(interaction as never);

      expect(wh.editMessage).toHaveBeenCalled();
      expect(lastReply(interaction)).toContain(
        "The message was edited on Discord, but the change couldn't be saved, so the character may not remember it."
      );
    }
  );

  // ---- TTS regeneration wiring (TASK-1585) --------------------------------

  function voiceChunk(
    id: string,
    content: string
  ): FakeChunk & { attachments: Map<string, unknown> } {
    return {
      ...chunk(id, content),
      attachments: new Map([['att-1', { id: 'att-1', name: 'bot-slug-x.mp3' }]]),
    };
  }

  function stubRegenCall(response: unknown): ReturnType<typeof vi.fn> {
    return mocks.requestTtsRegeneration.mockResolvedValue(response);
  }

  it('re-voices a reply that carried audio: calls the regen route after the success reply', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const regenMock = stubRegenCall({ status: 'skipped' });
    const { interaction } = modalInteraction('new', [voiceChunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe('✅ Response edited.');
    // Seam assertion: the call carries the acting user, the message id and the
    // reply's channel (the channel-scoped voice override keys on it) — no text.
    expect(regenMock).toHaveBeenCalledTimes(1);
    expect(regenMock).toHaveBeenCalledWith(
      interaction.user,
      { messageId: 'm1' },
      expect.any(String)
    );
    expect(wh.editMessage).toHaveBeenCalledWith('m1', expect.objectContaining({ attachments: [] }));
  });

  it('keys the regen call by the first stored chunk, not the right-clicked one a shrink deleted', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1', 'm2', 'm3']));
    const regenMock = stubRegenCall({ status: 'skipped' });
    const { interaction } = modalInteraction('short', [
      chunk('m1', 'old one'),
      chunk('m2', 'old two'),
      voiceChunk('m3', 'old three'),
    ]);
    interaction.customId = EditResponseCustomIds.submit('chan-1', 'm3', 'row-1');

    await handleModal(interaction as never);

    expect(wh.deleteMessage).toHaveBeenCalledWith('m3', undefined);
    expect(regenMock).toHaveBeenCalledWith(
      interaction.user,
      { messageId: 'm1' },
      expect.any(String)
    );
  });

  it('does not re-voice when the reply carried no audio attachment', async () => {
    const regenMock = stubRegenCall({ status: 'skipped' });
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe('✅ Response edited.');
    expect(regenMock).not.toHaveBeenCalled();
  });

  it('does not re-voice a partial edit even when the reply carried audio', async () => {
    const regenMock = stubRegenCall({ status: 'skipped' });
    const wh = webhookStub();
    wh.deleteMessage.mockRejectedValueOnce(new Error('nope'));
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1', 'm2']));
    const { interaction } = modalInteraction('short', [
      voiceChunk('m1', 'old one'),
      voiceChunk('m2', 'old two'),
    ]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toBe(
      "✅ Response edited, but part of it couldn't be updated on Discord."
    );
    expect(regenMock).not.toHaveBeenCalled();
  });

  it('demotes a regeneration failure to an ephemeral warning after the success reply', async () => {
    mocks.requestTtsRegeneration.mockRejectedValue(new Error('network down'));
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    const { interaction } = modalInteraction('new', [voiceChunk('m1', 'old')]);

    await handleModal(interaction as never);

    // The stub interaction never flips `replied` (Discord does on delivery),
    // so replySpec's ack matrix routes the regen warning through editReply; in
    // production it leaves as an ephemeral followUp. Fire-and-forget: the
    // warning lands on a later tick than the submit, so poll for it.
    await vi.waitFor(() => {
      expect(lastReply(interaction)).toContain("couldn't be regenerated");
    });
  });

  it('reattaches the regenerated audio to the last chunk', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    stubRegenCall({
      status: 'regenerated',
      key: 'tts-audio:job-1',
      contentType: 'audio/ogg',
      personalitySlug: 'lilith',
    });
    mocks.getTTSAudio.mockResolvedValue(Buffer.from('ogg-bytes'));
    const { interaction } = modalInteraction('new', [voiceChunk('m1', 'old')]);

    await handleModal(interaction as never);

    await vi.waitFor(() => {
      expect(wh.editMessage).toHaveBeenCalledWith(
        'm1',
        expect.objectContaining({
          files: [expect.objectContaining({ name: expect.stringMatching(/\.ogg$/) })],
          threadId: undefined,
        })
      );
    });
    expect(mocks.getTTSAudio).toHaveBeenCalledWith('tts-audio:job-1');
  });

  // ---- Edit-vs-Reroll seam coordination -----------------------------------

  it('refuses submit while a reroll holds the row lock, with zero gateway or Discord calls', async () => {
    lockStore.set('reroll:lock:row-1', 'reroll-attempt-1');
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('being rerolled right now');
    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    // Leaves the reroll's own lock untouched.
    expect(lockStore.get('reroll:lock:row-1')).toBe('reroll-attempt-1');
  });

  it('refuses submit with the already-editing message when another edit holds the row lock', async () => {
    lockStore.set('reroll:lock:row-1', 'edit:other-attempt');
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('already being edited');
    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lockStore.get('reroll:lock:row-1')).toBe('edit:other-attempt');
  });

  it('falls back to the generic busy message when the lock expires between SET NX and GET', async () => {
    mocks.redisSet.mockResolvedValueOnce(null);
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain(
      'This reply is currently being updated. Try again in a moment.'
    );
    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('fails closed with the lock-unavailable message when Redis throws on submit', async () => {
    mocks.redisSet.mockRejectedValueOnce(new Error('redis down'));
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain(
      "Couldn't check whether this reply is currently being updated. Please try again in a moment."
    );
    expect(mocks.checkEditAssistantMessage).not.toHaveBeenCalled();
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('does not acquire the row lock on a blank submission', async () => {
    const { interaction } = modalInteraction('   ', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.redisSet).not.toHaveBeenCalled();
  });

  it('refuses submit with the row-changed message when edit-check 409s ROW_CHANGED, and releases the lock', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue({
      ok: false,
      status: 409,
      code: API_ERROR_SUBCODE.ROW_CHANGED,
      error: 'conflict',
      kind: 'http',
    });
    const { interaction, channel } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('rerolled or changed while you were editing it');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
    expect(lockStore.has('reroll:lock:row-1')).toBe(false);
  });

  it('reports the row-changed save failure and skips TTS regen when PATCH 409s ROW_CHANGED', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    mocks.editAssistantMessage.mockResolvedValue({
      ok: false,
      status: 409,
      code: API_ERROR_SUBCODE.ROW_CHANGED,
      error: 'conflict',
      kind: 'http',
    });
    const regenMock = stubRegenCall({ status: 'skipped' });
    const { interaction } = modalInteraction('new', [voiceChunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain(
      "the reply had already changed, so your edit couldn't be saved"
    );
    expect(lastReply(interaction)).toContain('Open Edit Response again');
    expect(regenMock).not.toHaveBeenCalled();
    expect(lockStore.has('reroll:lock:row-1')).toBe(false);
  });

  it('acquires the row lock with a 60s TTL and releases it BEFORE firing TTS regeneration', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1']));
    let lockHeldDuringRegen: boolean | null = null;
    mocks.requestTtsRegeneration.mockImplementation(async () => {
      lockHeldDuringRegen = lockStore.has('reroll:lock:row-1');
      return { status: 'skipped' };
    });
    const { interaction } = modalInteraction('new', [voiceChunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(mocks.redisSet).toHaveBeenCalledWith(
      'reroll:lock:row-1',
      expect.stringMatching(/^edit:/),
      'PX',
      60_000,
      'NX'
    );
    expect(lockHeldDuringRegen).toBe(false);
    expect(lockStore.has('reroll:lock:row-1')).toBe(false);
  });

  it('releases the row lock when checkEditAssistantMessage throws', async () => {
    mocks.checkEditAssistantMessage.mockRejectedValue(new Error('boom'));
    const { interaction } = modalInteraction('new', [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lockStore.has('reroll:lock:row-1')).toBe(false);
  });

  // ---- Link bracketing on edit --------------------------------------------

  it('brackets a newly added link in both Discord and the saved text (same string)', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, 'old text'));
    const { interaction } = modalInteraction('Visit https://added.example now', [
      chunk('m1', `old text\n${MODEL_LINE}`),
    ]);

    await handleModal(interaction as never);

    const expected = 'Visit <https://added.example> now';
    expect(wh.editMessage).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({ content: `${expected}\n${MODEL_LINE}` })
    );
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: expected,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('keeps a link that was already bare in the stored text while bracketing new links', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = 'Already bare https://kept.example';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction } = modalInteraction(
      'Already bare https://kept.example and new https://added.example',
      [chunk('m1', stored)]
    );

    await handleModal(interaction as never);

    const expected = 'Already bare https://kept.example and new <https://added.example>';
    expect(wh.editMessage).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({ content: expected })
    );
    expect(mocks.editAssistantMessage).toHaveBeenCalledWith('m1', {
      content: expected,
      discordMessageIds: ['m1'],
      rowId: 'row-1',
    });
  });

  it('refuses an edit that exceeds the length cap once new links are bracketed, leaving Discord untouched', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const link = 'https://added.example';
    const submitted = `${'a'.repeat(EDIT_RESPONSE_MAX_CONTENT_LENGTH - link.length)}${link}`;
    expect(submitted.length).toBe(EDIT_RESPONSE_MAX_CONTENT_LENGTH);
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, 'old'));
    const { interaction, channel } = modalInteraction(submitted, [chunk('m1', 'old')]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain(
      'That text is too long once its links are wrapped in angle brackets. Shorten it a little and try again.'
    );
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });

  it('counts removing only the angle brackets from a stored link as no changes', async () => {
    const wh = webhookStub();
    mocks.getWebhook.mockResolvedValue(wh);
    const stored = 'See <https://stored.example> here';
    mocks.checkEditAssistantMessage.mockResolvedValue(okLookup(['m1'], undefined, stored));
    const { interaction, channel } = modalInteraction('See https://stored.example here', [
      chunk('m1', stored),
    ]);

    await handleModal(interaction as never);

    expect(lastReply(interaction)).toContain('No changes to save.');
    expect(channel.messages.fetch).not.toHaveBeenCalled();
    expect(wh.editMessage).not.toHaveBeenCalled();
    expect(mocks.editAssistantMessage).not.toHaveBeenCalled();
  });
});
