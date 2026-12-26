/**
 * History Link Resolver Tests
 *
 * Tests for resolving Discord message links in extended context history.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChannelType, MessageType, type Message, type Client } from 'discord.js';
import { resolveHistoryLinks } from './HistoryLinkResolver.js';
import { buildMessageContent } from './MessageContentBuilder.js';

const { mockGetConfig } = vi.hoisted(() => ({ mockGetConfig: vi.fn() }));

// Partial mock: the real (relocated) MessageLinkParser must run — these
// tests exercise actual link parsing; only the logger is stubbed.
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

vi.mock('./MessageContentBuilder.js', () => ({
  buildMessageContent: vi.fn().mockResolvedValue({
    content: 'Mocked resolved content',
    attachments: [
      {
        id: 'att-1',
        url: 'https://cdn.discord.com/img.png',
        contentType: 'image/png',
        name: 'photo.png',
      },
    ],
    hasVoiceMessage: false,
    isForwarded: false,
  }),
}));

vi.mock('@tzurot/common-types/config/config', () => ({ getConfig: mockGetConfig }));

// Test constants
const USER_ID = 'user-123';
const DEFAULT_GUILD_ID = '111222333444555666';
const DEFAULT_CHANNEL_ID = '222333444555666777';
// Message IDs must be numeric to match Discord URL regex
const LINKED_MSG_ID = '333444555666777888';
const LINKED_MSG_ID_2 = '444555666777888999';

/**
 * Create a mock message
 */
function createMockMessage(options: {
  id: string;
  content: string;
  createdTimestamp?: number;
  authorId?: string;
  webhookId?: string | null;
  authorBot?: boolean;
}): Message {
  const ts = options.createdTimestamp ?? Date.now();
  return {
    id: options.id,
    content: options.content,
    createdTimestamp: ts,
    createdAt: new Date(ts),
    author: {
      id: options.authorId ?? USER_ID,
      globalName: 'TestUser',
      username: 'testuser',
      ...(options.authorBot !== undefined ? { bot: options.authorBot } : {}),
    },
    member: {
      displayName: 'TestUser',
    },
    ...(options.webhookId !== undefined ? { webhookId: options.webhookId } : {}),
    attachments: new Map(),
  } as unknown as Message;
}

/**
 * Create a mock Discord client with properly structured cache and access-check stubs
 */
function createMockClient(options: {
  messages?: Map<string, Message>;
  guildId?: string;
  channelId?: string;
  membersFetch?: ReturnType<typeof vi.fn>;
  permissionsHas?: ReturnType<typeof vi.fn>;
  isThread?: boolean;
  channelType?: ChannelType;
  threadMembersFetch?: ReturnType<typeof vi.fn>;
  messagesFetch?: ReturnType<typeof vi.fn>;
  channelsFetch?: ReturnType<typeof vi.fn>;
  resolvedChannelGuildId?: string;
  resolvedChannelIsDMBased?: boolean;
}): Client {
  const {
    messages = new Map(),
    guildId = DEFAULT_GUILD_ID,
    channelId = DEFAULT_CHANNEL_ID,
    membersFetch = vi.fn().mockResolvedValue({ id: USER_ID }),
    permissionsHas = vi.fn(() => true),
    isThread = false,
    channelType = ChannelType.GuildText,
    threadMembersFetch = vi.fn().mockResolvedValue({ id: USER_ID }),
    messagesFetch = vi.fn().mockImplementation(async (messageId: string) => {
      const msg = messages.get(messageId);
      if (msg === undefined) {
        throw new Error('Unknown Message');
      }
      return msg;
    }),
    channelsFetch = vi.fn().mockRejectedValue(new Error('Channel not accessible')),
    resolvedChannelGuildId = guildId,
    resolvedChannelIsDMBased = false,
  } = options;

  const mockGuild = {
    id: resolvedChannelGuildId,
    members: {
      fetch: membersFetch,
    },
    channels: {
      cache: {
        get: vi.fn(),
      },
    },
  };

  const mockChannel = {
    id: channelId,
    type: channelType,
    isDMBased: vi.fn(() => resolvedChannelIsDMBased),
    isThread: vi.fn(() => isThread),
    guild: mockGuild,
    permissionsFor: vi.fn(() => ({ has: permissionsHas })),
    members: {
      fetch: threadMembersFetch,
    },
    messages: {
      fetch: messagesFetch,
    },
  };

  mockGuild.channels.cache.get.mockImplementation((id: string) => {
    if (id === channelId) {
      return mockChannel;
    }
    return undefined;
  });

  // Create a Map-like object for guilds cache
  const guildsCache = {
    get: vi.fn().mockImplementation((id: string) => {
      if (id === guildId) {
        return mockGuild;
      }
      return undefined;
    }),
  };

  return {
    guilds: {
      cache: guildsCache,
    },
    channels: {
      fetch: channelsFetch,
    },
  } as unknown as Client;
}

describe('HistoryLinkResolver', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetConfig.mockReturnValue({ DISCORD_INSTANCE_ORIGIN: undefined });
  });

  describe('resolveHistoryLinks', () => {
    it('returns unchanged messages when no links present', async () => {
      const messages = [
        createMockMessage({ id: 'msg-1', content: 'Hello world' }),
        createMockMessage({ id: 'msg-2', content: 'How are you?' }),
      ];

      const client = createMockClient({});

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(0);
      expect(result.skippedCount).toBe(0);
      expect(result.trimmedCount).toBe(0);
      expect(result.messages).toHaveLength(2);
      expect(result.resolvedReferences.size).toBe(0);
    });

    it('resolves a single link and builds structured reference', async () => {
      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'This is the linked content',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Check this out: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(1);
      expect(result.failedCount).toBe(0);
      expect(result.messages).toHaveLength(1);
      // URL should be stripped from content
      expect(result.messages[0].content).not.toContain('discord.com/channels');
      expect(result.messages[0].content).toContain('Check this out:');
      // Structured reference should exist for the source message
      const refs = result.resolvedReferences.get('msg-1');
      expect(refs).toHaveLength(1);
      expect(refs![0].content).toBe('Mocked resolved content');
      expect(refs![0].authorDisplayName).toBe('TestUser');
      // Should capture Discord user ID and attachments for downstream hydration
      expect(refs![0].authorDiscordId).toBe(USER_ID);
      expect(refs![0].attachments).toHaveLength(1);
      expect(refs![0].attachments![0].contentType).toBe('image/png');
    });

    it('renders a link to a member join as the join line', async () => {
      // The join line lives in the real builder, so run it for this case.
      const actual = await vi.importActual<typeof import('./MessageContentBuilder.js')>(
        './MessageContentBuilder.js'
      );
      vi.mocked(buildMessageContent).mockImplementationOnce(actual.buildMessageContent);

      const linkedMessage = {
        ...createMockMessage({ id: LINKED_MSG_ID, content: '' }),
        type: MessageType.UserJoin,
        embeds: [],
        stickers: new Map(),
        poll: null,
        reference: null,
        messageSnapshots: new Map(),
      } as unknown as Message;
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Look: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client: createMockClient({ messages: new Map([[LINKED_MSG_ID, linkedMessage]]) }),
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedReferences.get('msg-1')?.[0].content).toBe(
        '[TestUser joined the server]'
      );
    });

    describe('denylist context filter', () => {
      const run = async (isBlockDenied: ((id: string) => boolean) | undefined) => {
        const linkedMessage = createMockMessage({
          id: LINKED_MSG_ID,
          content: 'This is the linked content',
        });
        const messages = [
          createMockMessage({
            id: 'msg-1',
            content: `Look https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
          }),
        ];
        const client = createMockClient({ messages: new Map([[LINKED_MSG_ID, linkedMessage]]) });
        return resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
          isBlockDenied,
        });
      };

      it('replaces a link to a blocked author with the hidden placeholder', async () => {
        const isBlockDenied = vi.fn((id: string) => id === USER_ID);

        const result = await run(isBlockDenied);

        const refs = result.resolvedReferences.get('msg-1');
        expect(isBlockDenied).toHaveBeenCalledWith(USER_ID);
        expect(refs).toHaveLength(1);
        expect(refs![0]).toEqual({
          discordMessageId: LINKED_MSG_ID,
          authorUsername: 'hidden',
          authorDisplayName: 'hidden',
          content: 'message hidden',
          timestamp: refs![0].timestamp,
          locationContext: '',
        });
        for (const key of ['attachments', 'authorDiscordId', 'authorRole', 'authorPersonalityId']) {
          expect(refs![0]).not.toHaveProperty(key);
        }
        expect(JSON.stringify(refs)).not.toContain('Mocked resolved content');
      });

      it('keeps the reference when the author is not blocked', async () => {
        const result = await run(id => id === 'someone-else');

        const refs = result.resolvedReferences.get('msg-1');
        expect(refs![0].content).toBe('Mocked resolved content');
        expect(refs![0].authorDiscordId).toBe(USER_ID);
      });

      it('keeps the reference when no predicate is configured', async () => {
        const result = await run(undefined);

        expect(result.resolvedReferences.get('msg-1')![0].content).toBe('Mocked resolved content');
      });
    });

    it('strips our bot suffix from a link-resolved webhook-authored message', async () => {
      // A linked character message: member is null and globalName is null for
      // webhook pseudo-users, so the author fallback lands on the raw webhook
      // username — which carries the bot suffix without the producer strip.
      const linkedMessage = {
        ...createMockMessage({ id: LINKED_MSG_ID, content: 'Character words' }),
        member: null,
        webhookId: 'webhook-1',
        author: { id: 'wh-user-1', globalName: null, username: 'COLD · Tzurot' },
      } as unknown as Message;

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });
      (client as { user?: unknown }).user = { tag: 'Tzurot#1234' };

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      const refs = result.resolvedReferences.get('msg-1');
      expect(refs![0].authorDisplayName).toBe('COLD');
    });

    it('skips links to messages already in context', async () => {
      // msg-2 is a numeric ID that will be in context
      const MSG_2_ID = '555666777888999000';
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Check this: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${MSG_2_ID}`,
        }),
        createMockMessage({
          id: MSG_2_ID,
          content: 'I am already in context',
        }),
      ];

      const client = createMockClient({});

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      // Link should be skipped because MSG_2_ID is already in messages
      expect(result.resolvedCount).toBe(0);
      expect(result.skippedCount).toBe(0); // Not counted as skipped, just not processed
      expect(result.messages).toHaveLength(2);
    });

    it('handles failed link resolution gracefully', async () => {
      const NONEXISTENT_ID = '999000111222333444';
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Check this: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${NONEXISTENT_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map(), // Empty - message not found
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(result.messages).toHaveLength(1);
      // Original content should be unchanged (URL not stripped on failure)
      expect(result.messages[0].content).toContain('https://discord.com/channels');
      // No references in the map
      expect(result.resolvedReferences.size).toBe(0);
    });

    it('trims oldest messages when budget exceeded', async () => {
      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'Linked content',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Link: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
          createdTimestamp: 3000,
        }),
        createMockMessage({
          id: 'msg-2',
          content: 'Middle message',
          createdTimestamp: 2000,
        }),
        createMockMessage({
          id: 'msg-3',
          content: 'Oldest message',
          createdTimestamp: 1000,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      // Budget of 3, but we have 3 messages + 1 resolved = 4
      // Should trim 1 oldest message
      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 3,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(1);
      expect(result.trimmedCount).toBe(1);
      expect(result.messages).toHaveLength(2);
      // Oldest message (msg-3) should be trimmed
      expect(result.messages.map(m => m.id)).not.toContain('msg-3');
    });

    it('deduplicates links to the same message', async () => {
      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'Single linked message',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `First link: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
        createMockMessage({
          id: 'msg-2',
          content: `Same link again: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      // Should only resolve once despite two links
      expect(result.resolvedCount).toBe(1);
    });

    it('respects budget when many links present', async () => {
      // Create numeric IDs for linked messages
      const createLinkedMessage = (idx: number) => {
        const id = String(100000000000000000 + idx);
        return createMockMessage({ id, content: `Content of ${id}` });
      };

      // Create 10 messages with links to numeric IDs
      const messages = Array.from({ length: 10 }, (_, i) => {
        const linkedId = String(100000000000000000 + i);
        return createMockMessage({
          id: `msg-${i}`,
          content: `Link: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${linkedId}`,
        });
      });

      const linkedMessages = new Map(
        Array.from({ length: 10 }, (_, i) => {
          const id = String(100000000000000000 + i);
          return [id, createLinkedMessage(i)];
        })
      );

      const client = createMockClient({ messages: linkedMessages });

      // Budget of 12: 10 messages + at most 2 resolved
      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 12,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      // Should limit links resolved to stay within budget
      expect(result.messages.length + result.resolvedCount).toBeLessThanOrEqual(12);
    });

    it('handles multiple links in single message', async () => {
      const linked1 = createMockMessage({ id: LINKED_MSG_ID, content: 'First linked' });
      const linked2 = createMockMessage({ id: LINKED_MSG_ID_2, content: 'Second linked' });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Two links: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID} and https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID_2}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([
          [LINKED_MSG_ID, linked1],
          [LINKED_MSG_ID_2, linked2],
        ]),
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(2);
      // Both URLs should be stripped
      expect(result.messages[0].content).not.toContain('discord.com/channels');
      // Both should be in the resolvedReferences map for msg-1
      const refs = result.resolvedReferences.get('msg-1');
      expect(refs).toHaveLength(2);
    });

    it('handles inaccessible guild gracefully', async () => {
      const OTHER_GUILD_ID = '999888777666555444';
      const OTHER_MSG_ID = '888777666555444333';
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Link to other guild: https://discord.com/channels/${OTHER_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${OTHER_MSG_ID}`,
        }),
      ];

      const client = createMockClient({}); // Only has DEFAULT_GUILD_ID

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: null,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
    });

    it('resolves DM-format links via direct channel fetch (guildId === null)', async () => {
      // Regression: DM-format URLs (`/channels/@me/...`) parse with `guildId: null`.
      // `fetchAndFormatMessage` skips the guild fetch and resolves the channel directly
      // via `client.channels.fetch(channelId)`.
      const DM_CHANNEL_ID = '111222333444555666';
      const DM_MSG_ID = '777666555444333222';
      const linkedMessage = createMockMessage({
        id: DM_MSG_ID,
        content: 'Content from a DM',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Look at this: https://discord.com/channels/@me/${DM_CHANNEL_ID}/${DM_MSG_ID}`,
        }),
      ];

      // Hand-rolled client with channels.fetch (createMockClient only mocks guilds.cache)
      const client = {
        guilds: { cache: { get: vi.fn(() => undefined) } },
        channels: {
          fetch: vi.fn().mockImplementation(async (channelId: string) => {
            if (channelId === DM_CHANNEL_ID) {
              return {
                id: DM_CHANNEL_ID,
                isDMBased: vi.fn(() => true),
                recipientId: USER_ID,
                messages: {
                  fetch: vi.fn().mockImplementation(async (messageId: string) => {
                    if (messageId === DM_MSG_ID) return linkedMessage;
                    throw new Error('Unknown Message');
                  }),
                },
              };
            }
            throw new Error('Channel not accessible');
          }),
        },
      } as unknown as Client;

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: null,
      });

      expect(result.resolvedCount).toBe(1);
      expect(result.failedCount).toBe(0);
      const refs = result.resolvedReferences.get('msg-1');
      expect(refs).toHaveLength(1);
      // `buildMessageContent` is mocked to return 'Mocked resolved content' — we're
      // asserting the resolution path completed, not the raw `linkedMessage.content`.
      expect(refs![0].content).toBe('Mocked resolved content');
    });

    it('handles DM channel fetch failure gracefully (guildId === null)', async () => {
      // Coverage for the catch branch in `fetchAndFormatMessage`'s DM path —
      // when `client.channels.fetch(channelId)` throws (e.g., bot lost access to
      // the DM, or the channel ID is invalid), the function logs and returns null,
      // and the link is counted as a failure rather than crashing history resolution.
      const DM_CHANNEL_ID = '111222333444555666';
      const DM_MSG_ID = '777666555444333222';

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Look at this: https://discord.com/channels/@me/${DM_CHANNEL_ID}/${DM_MSG_ID}`,
        }),
      ];

      const client = {
        guilds: { cache: { get: vi.fn(() => undefined) } },
        channels: {
          fetch: vi.fn().mockRejectedValue(new Error('Channel not accessible')),
        },
      } as unknown as Client;

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: null,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(result.resolvedReferences.size).toBe(0);
    });

    it('replaces empty content with placeholder when message is only a link', async () => {
      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'Linked content',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          // Message is ONLY a Discord link — no surrounding text
          content: `https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(1);
      // Content should be the placeholder, not empty
      expect(result.messages[0].content).toBe('[shared a message]');
      // Structured reference should still be created
      const refs = result.resolvedReferences.get('msg-1');
      expect(refs).toHaveLength(1);
    });

    it('handles PTB and Canary Discord URLs', async () => {
      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'Linked content',
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `PTB link: https://ptb.discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
        createMockMessage({
          id: 'msg-2',
          content: `Canary link: https://canary.discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      // Both PTB and Canary URLs should be recognized (though deduped to same target)
      expect(result.resolvedCount).toBe(1);
    });
    it('finds an instance-origin link via getConfig when scanning for links (seam test)', async () => {
      const ORIGIN = 'https://deck.tailnet.example:8443';
      mockGetConfig.mockReturnValue({ DISCORD_INSTANCE_ORIGIN: ORIGIN });
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Linked content' });
      const link = `${ORIGIN}/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`;
      const messages = [createMockMessage({ id: 'msg-1', content: `Check: ${link}` })];
      const client = createMockClient({ messages: new Map([[LINKED_MSG_ID, linkedMessage]]) });
      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });
      expect(result.resolvedCount).toBe(1);
    });
    it('strips an instance-origin link from content during injection (seam test)', async () => {
      const ORIGIN = 'https://deck.tailnet.example:8443';
      mockGetConfig.mockReturnValue({ DISCORD_INSTANCE_ORIGIN: ORIGIN });
      const link = `${ORIGIN}/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`;
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Linked content' });
      const messages = [createMockMessage({ id: 'msg-1', content: `Check: ${link}` })];
      const client = createMockClient({ messages: new Map([[LINKED_MSG_ID, linkedMessage]]) });
      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });
      expect(result.messages[0].content).not.toContain(ORIGIN);
    });

    it('skips resolution when invoker lacks channel permissions', async () => {
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Restricted' });
      const messagesFetch = vi.fn().mockResolvedValue(linkedMessage);
      const client = createMockClient({
        messagesFetch,
        permissionsHas: vi.fn(() => false),
      });
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('skips resolution when invoker is not a member of the target guild', async () => {
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Guild content' });
      const messagesFetch = vi.fn().mockResolvedValue(linkedMessage);
      const client = createMockClient({
        messagesFetch,
        membersFetch: vi.fn().mockRejectedValue(new Error('Unknown Member')),
      });
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('skips resolution when invoker is not a member of a private thread', async () => {
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Thread content' });
      const messagesFetch = vi.fn().mockResolvedValue(linkedMessage);
      const client = createMockClient({
        messagesFetch,
        isThread: true,
        channelType: ChannelType.PrivateThread,
        threadMembersFetch: vi.fn().mockRejectedValue(new Error('Unknown Member')),
      });
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('skips DM link resolution when invoker is not the DM recipient', async () => {
      const DM_CHANNEL_ID = '111222333444555666';
      const DM_MSG_ID = '777666555444333222';
      const dmMessagesFetch = vi
        .fn()
        .mockResolvedValue(createMockMessage({ id: DM_MSG_ID, content: 'DM text' }));

      const client = {
        guilds: { cache: { get: vi.fn(() => undefined) } },
        channels: {
          fetch: vi.fn().mockResolvedValue({
            id: DM_CHANNEL_ID,
            isDMBased: vi.fn(() => true),
            recipientId: 'other-user-999',
            messages: { fetch: dmMessagesFetch },
          }),
        },
      } as unknown as Client;

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/@me/${DM_CHANNEL_ID}/${DM_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: null,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(dmMessagesFetch).not.toHaveBeenCalled();
    });

    it('skips cross-guild and DM links when resolving history for a guild channel', async () => {
      const OTHER_GUILD_ID = '999888777666555444';
      const DM_CHANNEL_ID = '111222333444555666';
      const messagesFetch = vi.fn();
      const channelsFetch = vi.fn();
      const client = createMockClient({
        guildId: OTHER_GUILD_ID,
        messagesFetch,
        channelsFetch,
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `Cross-guild: https://discord.com/channels/${OTHER_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID} and DM: https://discord.com/channels/@me/${DM_CHANNEL_ID}/${LINKED_MSG_ID_2}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(2);
      expect(channelsFetch).not.toHaveBeenCalled();
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('skips resolution when resolved channel guild does not match sourceGuildId', async () => {
      const messagesFetch = vi.fn();
      const client = createMockClient({
        guildId: DEFAULT_GUILD_ID,
        resolvedChannelGuildId: '999888777666555444',
        messagesFetch,
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('resolves accessible guild links when resolving history for a DM channel', async () => {
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Guild message' });
      const client = createMockClient({
        messages: new Map([[LINKED_MSG_ID, linkedMessage]]),
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: null,
      });

      expect(result.resolvedCount).toBe(1);
      expect(result.failedCount).toBe(0);
      expect(result.resolvedReferences.get('msg-1')).toHaveLength(1);
    });

    it.each([
      { label: 'undefined', invokerDiscordId: undefined },
      { label: 'empty string', invokerDiscordId: '' },
      { label: 'whitespace', invokerDiscordId: '   ' },
    ])('fails closed when invokerDiscordId is $label', async ({ invokerDiscordId }) => {
      const linkedMessage = createMockMessage({ id: LINKED_MSG_ID, content: 'Linked' });
      const messagesFetch = vi.fn().mockResolvedValue(linkedMessage);
      const client = createMockClient({
        messagesFetch,
      });

      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(0);
      expect(result.failedCount).toBe(1);
      expect(messagesFetch).not.toHaveBeenCalled();
    });

    it('memoizes channel access checks per channel AND user within one resolution pass', async () => {
      const POSTER_ID = 'poster-777000111222333444';
      const linked1 = createMockMessage({ id: LINKED_MSG_ID, content: 'First linked' });
      const linked2 = createMockMessage({ id: LINKED_MSG_ID_2, content: 'Second linked' });
      const membersFetch = vi.fn().mockImplementation(async (id: string) => ({ id }));
      const permissionsHas = vi.fn(() => true);

      const client = createMockClient({
        messages: new Map([
          [LINKED_MSG_ID, linked1],
          [LINKED_MSG_ID_2, linked2],
        ]),
        membersFetch,
        permissionsHas,
      });

      // Both carrier messages are authored by a user distinct from the talker,
      // so one pass checks TWO users against the SAME channel.
      const messages = [
        createMockMessage({
          id: 'msg-1',
          content: `First: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
          authorId: POSTER_ID,
        }),
        createMockMessage({
          id: 'msg-2',
          content: `Second: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID_2}`,
          authorId: POSTER_ID,
        }),
      ];

      const result = await resolveHistoryLinks(messages, {
        client,
        budget: 100,
        invokerDiscordId: USER_ID,
        sourceGuildId: DEFAULT_GUILD_ID,
      });

      expect(result.resolvedCount).toBe(2);
      expect(result.failedCount).toBe(0);
      // The talking user and the poster — one member fetch each, on the same
      // channel. A channel-only cache would have answered the poster's check
      // with the talking user's cached result.
      expect(membersFetch).toHaveBeenCalledTimes(2);
      expect(membersFetch).toHaveBeenCalledWith(USER_ID);
      expect(membersFetch).toHaveBeenCalledWith(POSTER_ID);
      expect(permissionsHas).toHaveBeenCalledTimes(2);

      // A separate resolution pass does not reuse the previous pass's cache.
      await resolveHistoryLinks(
        [
          createMockMessage({
            id: 'msg-3',
            content: `Again: https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
            authorId: POSTER_ID,
          }),
        ],
        {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        }
      );

      expect(membersFetch).toHaveBeenCalledTimes(4);
    });

    describe('poster access gate', () => {
      const POSTER_ID = 'poster-777000111222333444';
      const POSTER_A_ID = 'poster-a-777000111222333';
      const POSTER_B_ID = 'poster-b-888000111222333';

      /** Client whose target guild denies membership fetches for the given ids. */
      function clientWithDeniedMembers(
        denied: string[],
        messagesFetch?: ReturnType<typeof vi.fn>
      ): Client {
        return createMockClient({
          messages: new Map([
            [LINKED_MSG_ID, createMockMessage({ id: LINKED_MSG_ID, content: 'Linked content' })],
          ]),
          ...(messagesFetch !== undefined ? { messagesFetch } : {}),
          membersFetch: vi.fn().mockImplementation(async (id: string) => {
            if (denied.includes(id)) {
              throw new Error('Unknown Member');
            }
            return { id };
          }),
        });
      }

      function carrierMessage(id: string, authorId: string, overrides = {}): Message {
        return createMockMessage({
          id,
          content: `See https://discord.com/channels/${DEFAULT_GUILD_ID}/${DEFAULT_CHANNEL_ID}/${LINKED_MSG_ID}`,
          authorId,
          ...overrides,
        });
      }

      it('skips resolution when the poster lacks access on the channel the talker can see', async () => {
        const messagesFetch = vi.fn();
        const client = clientWithDeniedMembers([POSTER_ID], messagesFetch);
        const messages = [carrierMessage('msg-1', POSTER_ID)];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        expect(result.resolvedCount).toBe(0);
        expect(result.failedCount).toBe(1);
        expect(messagesFetch).not.toHaveBeenCalled();
      });

      it('skips resolution when the talker lacks access even though the poster has it', async () => {
        const messagesFetch = vi.fn();
        const client = clientWithDeniedMembers([USER_ID], messagesFetch);
        const messages = [carrierMessage('msg-1', POSTER_ID)];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        expect(result.resolvedCount).toBe(0);
        expect(result.failedCount).toBe(1);
        expect(messagesFetch).not.toHaveBeenCalled();
      });

      it('resolves when both the talker and the poster can access', async () => {
        const client = clientWithDeniedMembers([]);
        const messages = [carrierMessage('msg-1', POSTER_ID)];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        expect(result.resolvedCount).toBe(1);
        expect(result.failedCount).toBe(0);
        expect(result.resolvedReferences.get('msg-1')).toHaveLength(1);
      });

      it('skips resolution when the carrier is webhook-authored (no eligible poster)', async () => {
        const messagesFetch = vi.fn();
        const client = clientWithDeniedMembers([], messagesFetch);
        const messages = [carrierMessage('msg-1', POSTER_ID, { webhookId: 'webhook-9' })];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        expect(result.resolvedCount).toBe(0);
        expect(result.failedCount).toBe(1);
        expect(messagesFetch).not.toHaveBeenCalled();
      });

      it('skips resolution when the carrier is bot-authored (no eligible poster)', async () => {
        const messagesFetch = vi.fn();
        const client = clientWithDeniedMembers([], messagesFetch);
        const messages = [carrierMessage('msg-1', POSTER_ID, { authorBot: true })];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        expect(result.resolvedCount).toBe(0);
        expect(result.failedCount).toBe(1);
        expect(messagesFetch).not.toHaveBeenCalled();
      });

      it('resolves when at least one of two posters can access', async () => {
        const client = clientWithDeniedMembers([POSTER_A_ID]);
        const messages = [
          carrierMessage('msg-1', POSTER_A_ID),
          carrierMessage('msg-2', POSTER_B_ID),
        ];

        const result = await resolveHistoryLinks(messages, {
          client,
          budget: 100,
          invokerDiscordId: USER_ID,
          sourceGuildId: DEFAULT_GUILD_ID,
        });

        // One target fetched once; the allowed poster's carrier carries the
        // resolution into the context.
        expect(result.resolvedCount).toBe(1);
        expect(result.failedCount).toBe(0);
        expect(result.resolvedReferences.get('msg-2')).toHaveLength(1);
      });
    });
  });
});
