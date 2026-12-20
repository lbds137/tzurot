import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Message } from 'discord.js';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';

const mockSaveUserMessageFromFields = vi.fn().mockResolvedValue(undefined);

vi.mock('../serviceRegistry.js', () => ({
  getConversationPersistence: () => ({
    saveUserMessageFromFields: mockSaveUserMessageFromFields,
  }),
}));

import { sendAndPersistUserMessage } from './characterTurnUserEcho.js';

const mockPersonality = {
  id: 'pers-1',
  name: 'Alice',
  slug: 'alice',
} as unknown as LoadedPersonality;

describe('sendAndPersistUserMessage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends a single chunk echo, persists it, and returns its triggerMessageId', async () => {
    const createdAt = new Date('2026-06-04T12:00:00.000Z');
    const echo = { id: '111111111111111111', createdAt } as unknown as Message;
    const send = vi.fn().mockResolvedValue(echo);
    const channel = { id: 'chan-1', send } as unknown as TypingChannel;

    const result = await sendAndPersistUserMessage({
      channel,
      displayName: 'Bob',
      message: 'Hello there',
      personality: mockPersonality,
      personaId: 'persona-1',
      guildId: 'guild-1',
    });

    expect(send).toHaveBeenCalledWith('**Bob:** Hello there');
    expect(result.anchorMessage).toBe(echo);
    expect(result.triggerMessageIds).toEqual(['111111111111111111']);
    await vi.waitFor(() => {
      expect(mockSaveUserMessageFromFields).toHaveBeenCalledWith({
        channelId: 'chan-1',
        guildId: 'guild-1',
        discordMessageId: '111111111111111111',
        personality: mockPersonality,
        personaId: 'persona-1',
        messageContent: 'Hello there',
        timestamp: createdAt,
      });
    });
  });

  it('splits long messages across chunks and returns all echoed triggerMessageIds', async () => {
    const t1 = new Date('2026-06-04T12:00:00.000Z');
    const t2 = new Date('2026-06-04T12:00:01.000Z');
    const echo1 = { id: '222222222222222222', createdAt: t1 } as unknown as Message;
    const echo2 = { id: '333333333333333333', createdAt: t2 } as unknown as Message;
    const send = vi.fn().mockResolvedValueOnce(echo1).mockResolvedValueOnce(echo2);
    const channel = { id: 'chan-1', send } as unknown as TypingChannel;

    const longMessage = `${'word '.repeat(500).trim()}`;
    const result = await sendAndPersistUserMessage({
      channel,
      displayName: 'Bob',
      message: longMessage,
      personality: mockPersonality,
      personaId: 'persona-1',
      guildId: null,
      incognito: true,
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(result.anchorMessage).toBe(echo2);
    expect(result.triggerMessageIds).toEqual(['222222222222222222', '333333333333333333']);
    expect(mockSaveUserMessageFromFields).toHaveBeenCalledTimes(2);
    expect(mockSaveUserMessageFromFields).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        discordMessageId: '222222222222222222',
        incognito: true,
        incognitoKind: 'summon',
      })
    );
    expect(mockSaveUserMessageFromFields).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        discordMessageId: '333333333333333333',
        incognito: true,
        incognitoKind: 'summon',
      })
    );
  });
});
