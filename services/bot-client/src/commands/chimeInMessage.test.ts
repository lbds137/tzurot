/**
 * Tests for the "Chime In" message context-menu command.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  ApplicationCommandType,
  ChannelType,
  type MessageContextMenuCommandInteraction,
} from 'discord.js';
import { CHARACTER_UNAVAILABLE_MESSAGE } from '../utils/messageCharacterLookup.js';
import { ANONYMOUS_FOOTER_TAG_CUTOFF_MS } from '../utils/sweptReplyIncognito.js';
import chimeInMessageCommand from './chimeInMessage.js';

const lookupMock = vi.hoisted(() => vi.fn());
vi.mock('../utils/gatewayServiceCalls.js', () => ({
  lookupPersonalityFromMessage: lookupMock,
}));

const loadPersonalityStrictMock = vi.hoisted(() => vi.fn());
vi.mock('../services/serviceRegistry.js', () => ({
  getPersonalityLoader: () => ({ loadPersonalityStrict: loadPersonalityStrictMock }),
}));

const runCharacterTurnMock = vi.hoisted(() => vi.fn());
vi.mock('../services/character/characterTurn.js', () => ({
  runCharacterTurn: runCharacterTurnMock,
}));

function makeInteraction(
  overrides: { targetId?: string; content?: string } = {}
): MessageContextMenuCommandInteraction {
  const targetId = overrides.targetId ?? '123456789012345678';
  const content = overrides.content ?? 'Character reply';
  return {
    targetId,
    targetMessage: { id: targetId, content },
    user: { id: 'user-1', displayName: 'Alice' },
    guild: { id: 'guild-1' },
    guildId: 'guild-1',
    member: { displayName: 'Alice' },
    channel: { id: 'chan-1' },
    channelId: 'chan-1',
    commandName: 'Chime In',
    editReply: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    deleteReply: vi.fn().mockResolvedValue(undefined),
  } as unknown as MessageContextMenuCommandInteraction;
}

beforeEach(() => {
  vi.clearAllMocks();
  runCharacterTurnMock.mockResolvedValue(undefined);
});

describe('Chime In context-menu command', () => {
  it('declares a MESSAGE-type context-menu command named "Chime In"', () => {
    const json = chimeInMessageCommand.data.toJSON();
    expect(json.name).toBe('Chime In');
    expect(json.type).toBe(ApplicationCommandType.Message);
  });

  it('incognito reply → incognito turn: carries incognito=true from history into runCharacterTurn', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: true,
    });
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(lookupMock).toHaveBeenCalledWith('123456789012345678', {
      includeIncognitoEvidence: true,
    });
    expect(runCharacterTurnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: 'chan-1',
        guildId: 'guild-1',
        isEphemeral: true,
      }),
      {
        characterArg: 'lila',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: true,
      }
    );
  });

  it('a private reply summons privately but gets no stranger notice (the notice is for a chosen as: stranger)', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: true,
    });
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(runCharacterTurnMock).toHaveBeenCalledTimes(1);
    const [, params] = runCharacterTurnMock.mock.calls[0] as [unknown, Record<string, unknown>];
    expect(params.incognitoOption).toBe(true);
    expect(params).not.toHaveProperty('strangerNotice');
  });

  it('non-incognito reply → non-incognito turn: carries incognito=false from history into runCharacterTurn', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: false,
    });
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
      characterArg: 'lila',
      message: null,
      filters: { excludePrivate: false, onlyMine: false },
      incognitoOption: false,
    });
  });

  it('falls back to the clicked message footer when row.incognito is null', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'assistant',
      incognito: null,
      triggerMemoryExists: true,
    });
    const interaction = makeInteraction({
      content: `Old incognito reply\n-# 👻 Incognito Mode • Memories not being saved`,
    });

    await chimeInMessageCommand.execute(interaction);

    expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
      characterArg: 'lila',
      message: null,
      filters: { excludePrivate: false, onlyMine: false },
      incognitoOption: true,
    });
  });

  it('renders an ephemeral error and does not call runCharacterTurn on a non-character message (lookup 404)', async () => {
    lookupMock.mockResolvedValue(null);
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining("That message isn't from a character"),
    });
    expect(runCharacterTurnMock).not.toHaveBeenCalled();
  });

  it('renders an ephemeral error and does not call runCharacterTurn on a user-role history row', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: 'lila',
      role: 'user',
      incognito: false,
    });
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining("That message isn't from a character"),
    });
    expect(runCharacterTurnMock).not.toHaveBeenCalled();
  });

  it('renders an ephemeral error and does not call runCharacterTurn when the lookup row has no slug', async () => {
    lookupMock.mockResolvedValue({
      personalityId: 'pers-1',
      personalityName: 'Lila',
      personalitySlug: undefined,
      role: 'assistant',
      incognito: false,
    });
    const interaction = makeInteraction();

    await chimeInMessageCommand.execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content: expect.stringContaining("That message isn't from a character"),
    });
    expect(runCharacterTurnMock).not.toHaveBeenCalled();
  });

  describe('swept (>30-day) character replies', () => {
    const POST_CUTOFF_MS = ANONYMOUS_FOOTER_TAG_CUTOFF_MS + 86_400_000;
    const MODEL_FOOTER =
      '-# [anthropic/claude-haiku-4.5](<https://openrouter.ai/anthropic/claude-haiku-4.5>)';

    function makeSweptGuildInteraction(content: string): MessageContextMenuCommandInteraction {
      const targetId = '123456789012345678';
      return {
        targetId,
        targetMessage: {
          id: targetId,
          content,
          createdTimestamp: POST_CUTOFF_MS,
          webhookId: 'wh-1',
          applicationId: 'bot-1',
          author: { id: 'wh-author', username: 'SampleChar · TestBot' },
        },
        user: { id: 'user-1', displayName: 'Alice' },
        client: { user: { id: 'bot-1', tag: 'TestBot' } },
        guild: { id: 'guild-1' },
        guildId: 'guild-1',
        member: { displayName: 'Alice' },
        channel: { id: 'chan-1', type: ChannelType.GuildText },
        channelId: 'chan-1',
        commandName: 'Chime In',
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
        deleteReply: vi.fn().mockResolvedValue(undefined),
      } as unknown as MessageContextMenuCommandInteraction;
    }

    it('resolves a swept guild reply with a normal footer and runs with incognitoOption=false', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-55',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const interaction = makeSweptGuildInteraction(`Old reply\n${MODEL_FOOTER}`);

      await chimeInMessageCommand.execute(interaction);

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-1');
      expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
        characterArg: 'sample-char',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: false,
      });
    });

    it('resolves a swept guild reply with a no-trace footer and runs with incognitoOption=true', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-55',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const interaction = makeSweptGuildInteraction(`Old private reply\n${MODEL_FOOTER} · 👻`);

      await chimeInMessageCommand.execute(interaction);

      expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
        characterArg: 'sample-char',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: true,
      });
    });

    it('resolves a swept guild reply with no footer and runs with incognitoOption=true', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-55',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const interaction = makeSweptGuildInteraction('Old footerless reply');

      await chimeInMessageCommand.execute(interaction);

      expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
        characterArg: 'sample-char',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: true,
      });
    });

    it('replies with CHARACTER_UNAVAILABLE_MESSAGE when the swept character cannot be loaded', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue(null);
      const interaction = makeSweptGuildInteraction(`Old reply\n${MODEL_FOOTER}`);

      await chimeInMessageCommand.execute(interaction);

      expect(interaction.editReply).toHaveBeenCalledWith({
        content: expect.stringContaining(CHARACTER_UNAVAILABLE_MESSAGE),
      });
      expect(runCharacterTurnMock).not.toHaveBeenCalled();
    });

    function makeSweptDmInteraction(content: string): MessageContextMenuCommandInteraction {
      const targetId = '123456789012345679';
      return {
        targetId,
        targetMessage: {
          id: targetId,
          content,
          createdTimestamp: POST_CUTOFF_MS,
          webhookId: null,
          applicationId: null,
          author: { id: 'bot-1', username: 'TestBot' },
        },
        user: { id: 'user-1', displayName: 'Tester' },
        client: { user: { id: 'bot-1', tag: 'TestBot' } },
        guild: null,
        guildId: null,
        member: null,
        channel: { id: 'dm-1', type: ChannelType.DM },
        channelId: 'dm-1',
        commandName: 'Chime In',
        editReply: vi.fn().mockResolvedValue(undefined),
        followUp: vi.fn().mockResolvedValue(undefined),
        deleteReply: vi.fn().mockResolvedValue(undefined),
      } as unknown as MessageContextMenuCommandInteraction;
    }

    it('resolves a swept DM reply with a normal footer and runs with incognitoOption=false', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-55',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const interaction = makeSweptDmInteraction(`**SampleChar:** Old DM reply\n${MODEL_FOOTER}`);

      await chimeInMessageCommand.execute(interaction);

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-1');
      expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
        characterArg: 'sample-char',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: false,
      });
    });

    it('resolves a swept DM reply with no footer and runs with incognitoOption=true', async () => {
      lookupMock.mockResolvedValue(null);
      loadPersonalityStrictMock.mockResolvedValue({
        id: 'pers-55',
        displayName: 'SampleChar',
        slug: 'sample-char',
      });
      const interaction = makeSweptDmInteraction('**SampleChar:** Old footerless DM reply');

      await chimeInMessageCommand.execute(interaction);

      expect(loadPersonalityStrictMock).toHaveBeenCalledWith('SampleChar', 'user-1');
      expect(runCharacterTurnMock).toHaveBeenCalledWith(expect.anything(), {
        characterArg: 'sample-char',
        message: null,
        filters: { excludePrivate: false, onlyMine: false },
        incognitoOption: true,
      });
    });
  });
});
