/**
 * Tests for DiscordChannelFetcher
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Collection, MessageType, MessageReferenceType } from 'discord.js';
import type { Message, TextChannel } from 'discord.js';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { DiscordChannelFetcher, type FetchableChannel } from './DiscordChannelFetcher.js';
import { executeDatabaseSync } from './channelFetcher/SyncExecutor.js';
import { resolveHistoryLinks } from '../utils/HistoryLinkResolver.js';
import { resolveForwardedOrigin } from '../utils/forwardedMessageUtils.js';
import {
  __resetForwardedOriginCacheForTests,
  MAX_FORWARD_ORIGIN_RESOLUTIONS_PER_FETCH,
} from '../utils/forwardedOriginCache.js';
import { OPT_OUT_FOOTER } from './releaseDm/releaseDmContext.js';

// Mock the logger (keep everything else from actual module)
vi.mock('@tzurot/common-types/constants/message', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/constants/message')>(
    '@tzurot/common-types/constants/message'
  );
  return {
    ...actual,
    MESSAGE_LIMITS: {
      ...actual.MESSAGE_LIMITS,
      MAX_EXTENDED_CONTEXT: 100,
      MAX_REACTION_MESSAGES: 5,
      MAX_REACTIONS_PER_MESSAGE: 3,
      MAX_USERS_PER_REACTION: 5,
    },
  };
});

// One stable logger instance (createLogger runs once at module load), so tests
// can assert on the LEVEL a given path logs at — the transcript-cache-miss
// fallback recurs by design and must stay off the info stream.
const { loggerMock } = vi.hoisted(() => ({
  loggerMock: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => loggerMock,
  };
});

vi.mock('./channelFetcher/SyncExecutor.js', () => ({
  executeDatabaseSync: vi.fn().mockResolvedValue({ updated: 0, deleted: 0 }),
}));

// Partial mock: only the network-touching origin resolver is replaced, so the
// pre-pass, the real cache, and convertMessage all run for real — this is the
// wiring seam, and mocking the cache too would hide it.
vi.mock('../utils/forwardedMessageUtils.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/forwardedMessageUtils.js')>(
    '../utils/forwardedMessageUtils.js'
  );
  return { ...actual, resolveForwardedOrigin: vi.fn(() => Promise.resolve(undefined)) };
});

// Spy-passthrough: the real resolver still runs; the spy only lets a seam test
// assert what the fetcher hands it.
vi.mock('../utils/HistoryLinkResolver.js', async () => {
  const actual = await vi.importActual<typeof import('../utils/HistoryLinkResolver.js')>(
    '../utils/HistoryLinkResolver.js'
  );
  return { ...actual, resolveHistoryLinks: vi.fn(actual.resolveHistoryLinks) };
});

// Mock role interface for testing
interface MockRole {
  id: string;
  name: string;
  position: number;
}

// Helper to create mock Discord messages
// Mock attachment properties needed by extractAttachments
interface MockAttachment {
  id?: string;
  url?: string;
  contentType: string | null;
  name: string | null;
  size?: number;
  duration?: number | null; // null = not a voice message, undefined = treated as voice message (bug)
  waveform?: string;
}

// Mock reaction interface for testing
interface MockReaction {
  emoji: { id: string | null; name: string | null };
  users: {
    fetch: (options?: { limit?: number }) => Promise<Collection<string, MockReactorUser>>;
  };
}

interface MockReactorUser {
  id: string;
  username: string;
  displayName?: string;
  bot: boolean;
}

function createMockMessage(
  overrides: Partial<{
    id: string;
    content: string;
    authorId: string;
    authorUsername: string;
    authorGlobalName: string | null;
    memberDisplayName: string | null;
    memberRoles: MockRole[] | null;
    memberDisplayHexColor: string | null;
    memberJoinedAt: Date | null;
    guildId: string | null;
    isBot: boolean;
    webhookId: string | null;
    applicationId: string | null;
    type: MessageType;
    createdAt: Date;
    attachments: Map<string, MockAttachment>;
    reference: { messageId: string; type?: number; channelId?: string } | null;
    reactions: Map<string, MockReaction>;
    stickers: Map<string, { name: string; description: string | null }>;
    poll: unknown;
    embeds: { toJSON: () => Record<string, unknown> }[];
  }>
): Message {
  const defaults = {
    id: '123456789',
    content: 'Test message',
    authorId: 'user123',
    authorUsername: 'testuser',
    authorGlobalName: null,
    memberDisplayName: null,
    memberRoles: null,
    memberDisplayHexColor: null,
    memberJoinedAt: null,
    guildId: null,
    isBot: false,
    webhookId: null,
    applicationId: null,
    type: MessageType.Default,
    createdAt: new Date('2024-01-01T12:00:00Z'),
    attachments: new Map(),
    reference: null,
    reactions: new Map<string, MockReaction>(),
    stickers: new Map<string, { name: string; description: string | null }>(),
    poll: null,
    embeds: [] as { toJSON: () => Record<string, unknown> }[],
  };

  const config = { ...defaults, ...overrides };

  // Build member object with optional guild info
  let member = null;
  if (config.memberDisplayName !== null || config.memberRoles !== null) {
    const rolesCache = new Collection<string, MockRole>();
    if (config.memberRoles) {
      for (const role of config.memberRoles) {
        rolesCache.set(role.id, role);
      }
    }

    member = {
      displayName: config.memberDisplayName ?? config.authorUsername,
      roles: config.memberRoles ? { cache: rolesCache } : undefined,
      displayHexColor: config.memberDisplayHexColor ?? '#000000',
      joinedAt: config.memberJoinedAt,
      // A real GuildMember always carries its guild — the @everyone filter
      // reads the id from here rather than from the message.
      guild: config.guildId ? { id: config.guildId } : null,
    };
  }

  return {
    id: config.id,
    content: config.content,
    author: {
      id: config.authorId,
      username: config.authorUsername,
      globalName: config.authorGlobalName,
      bot: config.isBot,
    },
    member,
    webhookId: config.webhookId,
    applicationId: config.applicationId,
    guild: config.guildId ? { id: config.guildId } : null,
    type: config.type,
    createdAt: config.createdAt,
    createdTimestamp: config.createdAt.getTime(),
    attachments: new Collection(config.attachments),
    reference: config.reference,
    // Reactions cache for extended context processing
    reactions: { cache: new Collection(config.reactions) },
    stickers: new Collection(config.stickers),
    poll: config.poll,
    embeds: config.embeds,
  } as unknown as Message;
}

/**
 * Helper to create a mock reaction with user fetching
 */
function createMockReaction(
  emoji: { id: string | null; name: string | null },
  users: MockReactorUser[]
): MockReaction {
  return {
    emoji,
    users: {
      fetch: vi.fn().mockImplementation((options?: { limit?: number }) => {
        const userCollection = new Collection<string, MockReactorUser>();
        const limit = options?.limit ?? users.length;
        const usersToAdd = users.slice(0, limit);
        for (const user of usersToAdd) {
          userCollection.set(user.id, user);
        }
        return Promise.resolve(userCollection);
      }),
    },
  };
}

// Helper to create mock channel
function createMockChannel(messages: Message[]): FetchableChannel {
  const messageCollection = new Collection<string, Message>();
  for (const msg of messages) {
    messageCollection.set(msg.id, msg);
  }

  return {
    id: 'channel123',
    messages: {
      fetch: vi.fn().mockResolvedValue(messageCollection),
    },
  } as unknown as TextChannel;
}

describe('DiscordChannelFetcher', () => {
  let fetcher: DiscordChannelFetcher;

  beforeEach(() => {
    vi.clearAllMocks();
    __resetForwardedOriginCacheForTests();
    vi.mocked(resolveForwardedOrigin).mockResolvedValue(undefined);
    fetcher = new DiscordChannelFetcher();
  });

  describe('fetchRecentMessages', () => {
    it('should fetch and convert messages from Discord', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello world',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Hi there',
          authorId: 'user2',
          authorUsername: 'bob',
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.fetchedCount).toBe(2);
      expect(result.keptCount).toBe(2);
      expect(result.messages).toHaveLength(2);

      // Should be newest first - content no longer has [Name]: prefix (uses from attribute in XML)
      expect(result.messages[0].content).toBe('Hi there');
      expect(result.messages[1].content).toBe('Hello world');
    });

    it('hands the block-denied predicate to link resolution', async () => {
      const channel = createMockChannel([
        createMockMessage({
          id: '1',
          content: 'Hello world',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ]);
      const isBlockDenied = vi.fn(() => false);

      await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123', isBlockDenied });

      expect(resolveHistoryLinks).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({ isBlockDenied })
      );
    });

    it('includes a forwarded message with empty top-level content in history results', async () => {
      // Real invariant (keep beyond the temporary forward-shape diagnostic):
      // a forward whose top-level content is empty is NOT filtered out of the
      // history path — isForwardedMessage is true via the Forward reference
      // type, so it passes the processable-content gate. (It also exercises the
      // forward-shape diagnostic log, which is why a logger.info fires here.)
      const messages = [
        createMockMessage({
          id: 'fwd-1',
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          reference: { messageId: 'orig-1', type: MessageReferenceType.Forward, channelId: 'src' },
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      // Forwards are never filtered out even with empty extracted content.
      expect(result.fetchedCount).toBe(1);
      expect(result.messages).toHaveLength(1);
    });

    describe('forwarded origin attribution', () => {
      const forwardOrigin = {
        authorName: 'COLD',
        authorId: 'orig-author',
        timestamp: '2026-08-18T11:13:53.000Z',
      };

      function forwardMessage(id: string, minute: number): Message {
        return createMockMessage({
          id,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          reference: {
            messageId: `orig-${id}`,
            type: MessageReferenceType.Forward,
            channelId: 'src',
          },
          createdAt: new Date(Date.UTC(2024, 0, 1, 12, minute, 0)),
        });
      }

      it('carries the resolved origin into the outgoing message metadata', async () => {
        vi.mocked(resolveForwardedOrigin).mockResolvedValue(forwardOrigin);
        const channel = createMockChannel([forwardMessage('fwd-1', 0)]);

        const result = await fetcher.fetchRecentMessages(channel, {
          botUserId: 'bot123',
          resolveForwardedAuthorPersonalityId: vi.fn(() => Promise.resolve(undefined)),
        });

        // The whole point of the fix: a forward seen only through extended
        // context must reach the worker carrying its attribution.
        expect(result.messages[0].messageMetadata?.forwardedFrom).toEqual(forwardOrigin);
      });

      it('hands the resolver across the seam to resolveForwardedOrigin', async () => {
        const resolver = vi.fn(() => Promise.resolve('personality-uuid'));
        const message = forwardMessage('fwd-1', 0);
        const channel = createMockChannel([message]);

        await fetcher.fetchRecentMessages(channel, {
          botUserId: 'bot123',
          resolveForwardedAuthorPersonalityId: resolver,
        });

        // Dropping the resolver here would still attribute the author, just
        // never the `from_id` — invisible in the returned object alone.
        expect(resolveForwardedOrigin).toHaveBeenCalledWith(message, resolver);
      });

      it('skips the pre-pass entirely when no resolver is wired', async () => {
        const channel = createMockChannel([forwardMessage('fwd-1', 0)]);

        const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

        expect(resolveForwardedOrigin).not.toHaveBeenCalled();
        expect(result.messages[0].messageMetadata?.forwardedFrom).toBeUndefined();
      });

      it('resolves nothing when the window holds no forwards', async () => {
        const channel = createMockChannel([
          createMockMessage({ id: '1', content: 'plain', authorId: 'user1' }),
        ]);

        await fetcher.fetchRecentMessages(channel, {
          botUserId: 'bot123',
          resolveForwardedAuthorPersonalityId: vi.fn(() => Promise.resolve(undefined)),
        });

        expect(resolveForwardedOrigin).not.toHaveBeenCalled();
      });

      it('caps resolutions at the newest N forwards', async () => {
        const overCap = MAX_FORWARD_ORIGIN_RESOLUTIONS_PER_FETCH + 2;
        const messages = Array.from({ length: overCap }, (_, i) => forwardMessage(`fwd-${i}`, i));
        const channel = createMockChannel(messages);

        await fetcher.fetchRecentMessages(channel, {
          botUserId: 'bot123',
          resolveForwardedAuthorPersonalityId: vi.fn(() => Promise.resolve(undefined)),
        });

        expect(resolveForwardedOrigin).toHaveBeenCalledTimes(
          MAX_FORWARD_ORIGIN_RESOLUTIONS_PER_FETCH
        );
        // Oldest-first ordering means the dropped ones are the OLDEST; the two
        // assertions below pin which end of the window the cap keeps.
        const resolvedIds = vi
          .mocked(resolveForwardedOrigin)
          .mock.calls.map(call => (call[0] as Message).id);
        expect(resolvedIds).toContain(`fwd-${overCap - 1}`);
        expect(resolvedIds).not.toContain('fwd-0');
      });
    });

    it('identifies our webhook character reply as assistant role (registry detection)', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'User message',
          authorId: 'user1',
          authorUsername: 'alice',
        }),
        createMockMessage({
          id: '2',
          content: 'Bot response',
          // Real webhook messages are authored by the WEBHOOK, not the primary
          // bot user: author.id !== botUserId and webhookId is set. (The old
          // tests modelled webhooks as authorId === botUserId, which never
          // matched production — the root of the footer-strip-never-ran bug.)
          authorId: 'webhook-2',
          authorUsername: 'TestBot',
          webhookId: 'webhook-2',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        personalityName: 'TestPersonality',
        // Registry resolves this webhook message to one of our personalities.
        getOurPersonalityId: async id => (id === '2' ? 'personality-uuid' : null),
      });

      const userMsg = result.messages.find(m => m.role === MessageRole.User);
      const assistantMsg = result.messages.find(m => m.role === MessageRole.Assistant);

      expect(userMsg).toBeDefined();
      expect(userMsg!.content).toBe('User message');

      expect(assistantMsg).toBeDefined();
      expect(assistantMsg!.content).toBe('Bot response');
      // personalityName is the webhook display name (the registry stores the
      // UUID; the username carries the human-readable name). No suffix to strip.
      expect(assistantMsg!.personalityName).toBe('TestBot');
      expect(assistantMsg!.personaName).toBeUndefined();
      // The registry-resolved UUID is threaded through so ai-worker can remap
      // attribution to the personality name (display names can collide).
      expect(assistantMsg!.personalityId).toBe('personality-uuid');
    });

    it('extracts personality name from webhook " · BotName" suffix (registry-miss application-ID fallback)', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Bot response from webhook',
          authorId: 'webhook-1',
          // Webhook name format: "DisplayName · BotName" (current canonical form)
          authorUsername: 'Lila · תשב',
          webhookId: 'webhook-1',
          applicationId: botUserId,
        }),
      ];

      const channel = createMockChannel(messages);

      // No getOurPersonalityId → registry miss; applicationId matching botUserId
      // via classifyReferenceAuthorRole establishes ownership, and botSuffix
      // parses the display name.
      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        personalityName: 'CurrentPersonality', // Different from webhook name
      });

      const assistantMsg = result.messages.find(m => m.role === MessageRole.Assistant);
      expect(assistantMsg).toBeDefined();
      // Should extract "Lila" from "Lila · תשב", not use "CurrentPersonality"
      expect(assistantMsg!.personalityName).toBe('Lila');
      // Registry miss → no UUID; ai-worker keeps the display-name attribution.
      expect(assistantMsg!.personalityId).toBeUndefined();
    });

    it('extracts personality name from webhook legacy " | BotName" suffix (application-ID fallback)', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Bot response from legacy webhook',
          authorId: 'webhook-1',
          // Legacy webhook name format: "DisplayName | BotName" — older
          // messages keep their original pipe separator and must still
          // parse correctly (backward-compat read path).
          authorUsername: 'Lila | תשב',
          webhookId: 'webhook-1',
          applicationId: botUserId,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        personalityName: 'CurrentPersonality',
      });

      const assistantMsg = result.messages.find(m => m.role === MessageRole.Assistant);
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg!.personalityName).toBe('Lila');
    });

    it('falls back to raw webhook username for personalityName when no botSuffix is supplied', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Bot response',
          authorId: 'webhook-1',
          authorUsername: 'Lila · תשב',
          webhookId: 'webhook-1',
        }),
      ];

      const channel = createMockChannel(messages);

      // Registry establishes ownership; with no botSuffix there's nothing to
      // strip, so the raw webhook username is used as the personalityName
      // (degraded but not broken — caller's choice to opt in to stripping).
      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        personalityName: 'CurrentPersonality',
        getOurPersonalityId: async () => 'personality-uuid',
      });

      const assistantMsg = result.messages.find(m => m.role === MessageRole.Assistant);
      expect(assistantMsg).toBeDefined();
      expect(assistantMsg!.personalityName).toBe('Lila · תשב');
    });

    it('classifies a primary-bot relay-echo of user input as a user message (Bug B)', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          // Chime-in / slash-command relay echo: sent by the PRIMARY bot user
          // via channel.send("**Name:** message"). The Name is the USER's
          // display name, and the message is USER content — not the bot's.
          content: '**Lila:** poke',
          authorId: botUserId,
          authorUsername: 'Rotzot',
          isBot: true,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        // Relay echoes are NOT in the our-webhook registry (it holds personality
        // responses only), so the registry resolver returns null for them.
        getOurPersonalityId: async () => null,
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      // Attributed to the user from the prefix, not to the bot/personality.
      expect(msg.personaName).toBe('Lila');
      expect(msg.personalityName).toBeUndefined();
      // The "**Name:** " prefix is stripped from the content seen by the model.
      expect(msg.content).toBe('poke');
      // The bot (relay author) must NOT be registered as a participant — the
      // isRealUser guard excludes bot-authored messages from user collection.
      expect(result.extendedContextUsers ?? []).not.toContainEqual(
        expect.objectContaining({ discordId: botUserId })
      );
    });

    it('classifies a primary-bot relay-echo with no prefix as a user message (bot name fallback)', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          // Edge case: a primary-bot message not in the registry and with no
          // "**Name:** " prefix (e.g. an error fallback). It's still user-role
          // (not our assistant), and personaName falls back to the author name.
          content: 'plain bot-authored text, no prefix',
          authorId: botUserId,
          authorUsername: 'Rotzot',
          isBot: true,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        getOurPersonalityId: async () => null, // not registered
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      // No prefix to parse → personaName falls back to the author display name.
      expect(msg.personaName).toBe('Rotzot');
      expect(msg.content).toBe('plain bot-authored text, no prefix');
      // Still excluded from participant collection (bot-authored).
      expect(result.extendedContextUsers ?? []).not.toContainEqual(
        expect.objectContaining({ discordId: botUserId })
      );
    });

    it('classifies a primary-bot DM response as a relay-echo when the registry misses (documented degradation)', async () => {
      // Documents the registry-miss degradation: a real DM personality response
      // whose registry key expired/never-stored is classified as a relay-echo
      // (user role) on the LIVE copy. In production this is dedup-mitigated — the
      // DM response is persisted as role=assistant and the live copy dedups
      // against the DB row, so the misclassification never reaches the model.
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: '**Lila:** hello there',
          authorId: botUserId,
          authorUsername: 'Rotzot',
          isBot: true,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        getOurPersonalityId: async () => null, // registry miss (TTL expired / never stored)
      });

      const msg = result.messages[0];
      // Degrades to user-role relay-echo (the documented, dedup-mitigated path).
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.personaName).toBe('Lila');
      expect(msg.content).toBe('hello there');
    });

    it('classifies a primary-bot DM personality response as an assistant message', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          // DMs can't use webhooks, so personality responses are sent by the
          // primary bot as "**Personality:** content" — and ARE registered.
          content: '**Lila:** hello there',
          authorId: botUserId,
          authorUsername: 'Rotzot',
          isBot: true,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        getOurPersonalityId: async () => 'personality-uuid',
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.Assistant);
      // Personality display name comes from the "**Name:** " prefix in DMs.
      expect(msg.personalityName).toBe('Lila');
      expect(msg.content).toBe('hello there');
    });

    it('strips our -# footers (model / incognito / transcription) from webhook replies (Bug A)', async () => {
      const botUserId = 'bot123';
      const content = [
        'The actual reply.',
        '-# Model: [glm-5.2](<https://example/model>)',
        '-# 👻 Incognito Mode • Memories not being saved',
        '-# Transcribed by [Mistral](<https://example/stt>)',
      ].join('\n');

      const messages = [
        createMockMessage({
          id: '1',
          content,
          authorId: 'webhook-1',
          authorUsername: 'Lila · תשב',
          webhookId: 'webhook-1',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        getOurPersonalityId: async () => 'personality-uuid',
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.Assistant);
      // All three footer kinds gone; only the real reply text reaches the model.
      expect(msg.content).toBe('The actual reply.');
      expect(msg.content).not.toContain('-#');
      expect(msg.content).not.toContain('Incognito');
      expect(msg.content).not.toContain('Transcribed by');
    });

    it('leaves a real user message containing footer/prefix-shaped text intact', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          // A human literally typing these shapes — must NOT be stripped or
          // re-attributed; normalization is scoped to OUR messages only.
          content: '**Important:** read this\n-# Model: not really a footer',
          authorId: 'user1',
          authorUsername: 'alice',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        getOurPersonalityId: async () => null,
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.content).toBe('**Important:** read this\n-# Model: not really a footer');
      expect(msg.personaName).toBe('alice');
    });

    it('treats a foreign webhook (registry miss + no matching applicationId) as a user message', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          // A non-ours webhook (e.g. PluralKit): has a webhookId, but the
          // registry doesn't know it and applicationId does not match botUserId.
          content: 'proxied human message',
          authorId: 'pk-webhook-1',
          authorUsername: 'SomeSystemMember',
          webhookId: 'pk-webhook-1',
          applicationId: null,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        getOurPersonalityId: async () => null, // registry miss
      });

      const msg = result.messages[0];
      // Not ours → user role, content untouched, no personality attribution.
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.content).toBe('proxied human message');
      expect(msg.personalityName).toBeUndefined();
    });

    it('classifies a webhook with matching botSuffix and null applicationId as user when absent from registry', async () => {
      const botUserId = 'bot123';
      const rawContent = '**Note:** hello\n-# Model: [glm-5.2](<https://example/model>)';

      const messages = [
        createMockMessage({
          id: '1',
          content: rawContent,
          authorId: 'ext-webhook-1',
          authorUsername: 'Lila · תשב',
          webhookId: 'ext-webhook-1',
          applicationId: null,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        getOurPersonalityId: async () => null,
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.personalityName).toBeUndefined();
      // Content must remain intact (not normalized as assistant output).
      expect(msg.content).toBe(rawContent);
    });

    it('classifies a webhook with matching legacy botSuffix and foreign applicationId as user when absent from registry', async () => {
      const botUserId = 'bot123';
      const rawContent = '**Note:** hello\n-# 👻 Incognito Mode • Memories not being saved';

      const messages = [
        createMockMessage({
          id: '1',
          content: rawContent,
          authorId: 'ext-webhook-2',
          authorUsername: 'Lila | תשב',
          webhookId: 'ext-webhook-2',
          applicationId: 'other-app-999',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
        botSuffix: ' · תשב',
        getOurPersonalityId: async () => null,
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.personalityName).toBeUndefined();
      // Content must remain intact (not normalized as assistant output).
      expect(msg.content).toBe(rawContent);
    });

    it('does not match applicationId when botUserId is empty', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Webhook text',
          authorId: 'ext-webhook-3',
          authorUsername: 'Lila · תשב',
          webhookId: 'ext-webhook-3',
          applicationId: '',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: '',
        botSuffix: ' · תשב',
        getOurPersonalityId: async () => null,
      });

      const msg = result.messages[0];
      expect(msg.role).toBe(MessageRole.User);
      expect(msg.personalityName).toBeUndefined();
    });

    it('should filter out system messages', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Normal message',
          type: MessageType.Default,
        }),
        createMockMessage({
          id: '2',
          content: 'Someone pinned a message',
          type: MessageType.ChannelPinnedMessage,
        }),
        createMockMessage({
          id: '3',
          content: 'Someone boosted the server',
          type: MessageType.GuildBoost,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.fetchedCount).toBe(3);
      expect(result.keptCount).toBe(1);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].content).toContain('Normal message');
    });

    it('should include Reply messages', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Original message',
          type: MessageType.Default,
        }),
        createMockMessage({
          id: '2',
          content: 'This is a reply',
          type: MessageType.Reply,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.messages).toHaveLength(2);
    });

    it('should filter empty messages without attachments', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Has content',
        }),
        createMockMessage({
          id: '2',
          content: '',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(result.messages[0].content).toContain('Has content');
    });

    it('should KEEP a standalone sticker-only message and describe it', async () => {
      // The pre-filter (hasMessageContent) runs before convertMessage, so a
      // sticker-only message has to clear THAT gate to be described at all.
      const messages = [
        createMockMessage({ id: '1', content: 'Has content' }),
        createMockMessage({
          id: '2',
          content: '',
          stickers: new Map([['s1', { name: 'partyblob', description: null }]]),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.keptCount).toBe(2);
      expect(result.messages.map(m => m.content)).toContain('[Stickers: partyblob]');
    });

    it('should KEEP a standalone poll-only message and describe it', async () => {
      const messages = [
        createMockMessage({ id: '1', content: 'Has content' }),
        createMockMessage({
          id: '2',
          content: '',
          poll: {
            question: { text: 'Pizza?' },
            answers: new Collection([
              [0, { text: 'Yes', emoji: null }],
              [1, { text: 'No', emoji: null }],
            ]),
          },
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.keptCount).toBe(2);
      expect(result.messages.map(m => m.content)).toContain('[Poll: Pizza? — options: Yes, No]');
    });

    it('should filter thinking block messages from extended context', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'User question',
          authorId: 'user123',
        }),
        createMockMessage({
          id: '2',
          // Thinking block message - should be filtered
          content:
            '💭 **Thinking:**\n||Let me analyze this carefully...\nThe user is asking about...||',
          authorId: 'webhook123', // Sent via webhook, different from bot ID
          authorUsername: 'Lilith | שבת',
          isBot: true, // Webhooks show as bot
        }),
        createMockMessage({
          id: '3',
          content: 'The actual response without thinking',
          authorId: 'bot456',
          authorUsername: 'Lilith | שבת',
          isBot: true,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot456',
        personalityName: 'Lilith',
      });

      // Should have 2 messages (user + response), not 3 (thinking filtered out)
      expect(result.fetchedCount).toBe(3);
      expect(result.keptCount).toBe(2);
      expect(result.messages).toHaveLength(2);

      // Verify thinking block was filtered
      const thinkingMsg = result.messages.find(m => m.content?.includes('💭 **Thinking:**'));
      expect(thinkingMsg).toBeUndefined();

      // Verify actual response is present
      const responseMsg = result.messages.find(m =>
        m.content?.includes('The actual response without thinking')
      );
      expect(responseMsg).toBeDefined();
    });

    it('should include empty messages with attachments', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: '',
          authorUsername: 'alice',
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/attachments/photo.png',
                contentType: 'image/png',
                name: 'photo.png',
                duration: null, // Not a voice message
              },
            ],
          ]),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Message should be included even with empty content
      expect(result.messages).toHaveLength(1);
      // Content is empty because attachment descriptions are now handled via imageAttachments
      expect(result.messages[0].content).toBe('');
      // Attachment should be in imageAttachments (for vision processing)
      expect(result.imageAttachments).toHaveLength(1);
      expect(result.imageAttachments?.[0].name).toBe('photo.png');
    });

    it('should use display name for user messages', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorUsername: 'alice_123',
          memberDisplayName: 'Alice',
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.messages[0].content).toBe('Hello');
    });

    it('should use global name when display name is not available', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorUsername: 'alice_123',
          authorGlobalName: 'AliceG',
          memberDisplayName: null,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Content has no prefix - personaName has the display name for XML formatting
      expect(result.messages[0].content).toBe('Hello');
      expect(result.messages[0].personaName).toBe('AliceG');
    });

    it('should respect before parameter', async () => {
      const messages = [createMockMessage({ id: '1', content: 'First' })];

      const channel = createMockChannel(messages);

      await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        before: 'message999',
      });

      expect(channel.messages.fetch).toHaveBeenCalledWith({
        limit: 100,
        before: 'message999',
      });
    });

    it('should handle fetch errors gracefully', async () => {
      const channel = {
        id: 'channel123',
        messages: {
          fetch: vi.fn().mockRejectedValue(new Error('Permission denied')),
        },
      } as unknown as TextChannel;

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.messages).toEqual([]);
      expect(result.fetchedCount).toBe(0);
      expect(result.keptCount).toBe(0);
    });
  });

  describe('mergeWithHistory', () => {
    it('should deduplicate messages by Discord ID', () => {
      // Extended messages from Discord no longer have [Name]: prefix
      const extendedMessages = [
        {
          id: 'msg1',
          role: MessageRole.User,
          content: 'Hello from Discord',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'discord:user1',
          personaName: 'Alice',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
        {
          id: 'msg2',
          role: MessageRole.User,
          content: 'Also from Discord',
          createdAt: new Date('2024-01-01T12:01:00Z'),
          personaId: 'discord:user2',
          personaName: 'Bob',
          discordMessageId: ['discord2'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      // DB history may have old format with [Name]: prefix (backward compatibility)
      const dbHistory = [
        {
          id: 'db1',
          role: MessageRole.User,
          content: '[Alice]: Hello from DB',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'persona1',
          discordMessageId: ['discord1'], // Same as first extended message
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      const merged = fetcher.mergeWithHistory(extendedMessages, dbHistory);

      // Should have 2 messages: 1 from DB (deduplicated), 1 unique from extended
      expect(merged).toHaveLength(2);
      // DB message should be present (has priority)
      expect(merged.some(m => m.content === '[Alice]: Hello from DB')).toBe(true);
      // Unique extended message should be present
      expect(merged.some(m => m.content === 'Also from Discord')).toBe(true);
      // Duplicate from extended should NOT be present
      expect(merged.some(m => m.content === 'Hello from Discord')).toBe(false);
    });

    it('should sort merged messages by timestamp (oldest first = chronological)', () => {
      // Extended message from Discord (no prefix)
      const extendedMessages = [
        {
          id: 'ext1',
          role: MessageRole.User,
          content: 'Newest',
          createdAt: new Date('2024-01-01T12:05:00Z'),
          personaId: 'discord:user3',
          personaName: 'Charlie',
          discordMessageId: ['discord3'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      // DB history (may have old format with prefix)
      const dbHistory = [
        {
          id: 'db1',
          role: MessageRole.User,
          content: '[Alice]: Oldest',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'persona1',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
        {
          id: 'db2',
          role: MessageRole.User,
          content: '[Bob]: Middle',
          createdAt: new Date('2024-01-01T12:02:00Z'),
          personaId: 'persona2',
          discordMessageId: ['discord2'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      const merged = fetcher.mergeWithHistory(extendedMessages, dbHistory);

      // Chronological order: oldest first, newest last (LLM recency bias optimization)
      expect(merged[0].content).toBe('[Alice]: Oldest');
      expect(merged[1].content).toBe('[Bob]: Middle');
      expect(merged[2].content).toBe('Newest');
    });

    it('should handle empty extended messages', () => {
      const dbHistory = [
        {
          id: 'db1',
          role: MessageRole.User,
          content: '[Alice]: From DB',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'persona1',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      const merged = fetcher.mergeWithHistory([], dbHistory);

      expect(merged).toHaveLength(1);
      expect(merged[0].content).toBe('[Alice]: From DB');
    });

    it('should handle empty DB history', () => {
      // Extended message from Discord (no prefix)
      const extendedMessages = [
        {
          id: 'ext1',
          role: MessageRole.User,
          content: 'From Discord',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'discord:user1',
          personaName: 'Alice',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      const merged = fetcher.mergeWithHistory(extendedMessages, []);

      expect(merged).toHaveLength(1);
      expect(merged[0].content).toBe('From Discord');
    });

    it('should enrich DB messages with reactions from extended context', () => {
      // Extended context message WITH reactions
      const extendedMessages = [
        {
          id: 'ext1',
          role: MessageRole.User,
          content: 'Hello from Discord',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'discord:user1',
          personaName: 'Alice',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
          messageMetadata: {
            reactions: [
              {
                emoji: '👍',
                isCustom: false,
                reactors: [{ personaId: 'discord:user2', displayName: 'Bob' }],
              },
            ],
          },
        },
      ];

      // DB message WITHOUT reactions (same message, but stored in DB)
      const dbHistory = [
        {
          id: 'db1',
          role: MessageRole.User,
          content: 'Hello from Discord',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'persona1',
          personaName: 'Alice',
          discordMessageId: ['discord1'], // Same as extended message
          channelId: 'test-channel',
          guildId: 'test-guild',
          // No messageMetadata - reactions not stored in DB
        },
      ];

      const merged = fetcher.mergeWithHistory(extendedMessages, dbHistory);

      // Should have 1 message (deduplicated)
      expect(merged).toHaveLength(1);
      // DB message should have been enriched with reactions
      expect(merged[0].messageMetadata?.reactions).toBeDefined();
      expect(merged[0].messageMetadata?.reactions).toHaveLength(1);
      expect(merged[0].messageMetadata?.reactions?.[0].emoji).toBe('👍');
    });

    it('should enrich DB messages with embeds from extended context', () => {
      // Extended context message with embeds
      const extendedMessages = [
        {
          id: 'ext1',
          role: MessageRole.User,
          content: 'Check this link',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'discord:user1',
          personaName: 'Alice',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
          messageMetadata: {
            embedsXml: ['<embed>Link Preview</embed>'],
          },
        },
      ];

      // DB message without embeds
      const dbHistory = [
        {
          id: 'db1',
          role: MessageRole.User,
          content: 'Check this link',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          personaId: 'persona1',
          personaName: 'Alice',
          discordMessageId: ['discord1'],
          channelId: 'test-channel',
          guildId: 'test-guild',
        },
      ];

      const merged = fetcher.mergeWithHistory(extendedMessages, dbHistory);

      // DB message should have been enriched with embeds
      expect(merged[0].messageMetadata?.embedsXml).toBeDefined();
      expect(merged[0].messageMetadata?.embedsXml?.[0]).toBe('<embed>Link Preview</embed>');
    });
  });

  describe('syncWithDatabase', () => {
    // The sync algorithm itself (edit/delete detection, chunk collation,
    // footer stripping, voice-transcript protection) is tested in common-types
    // (conversationSyncDiff). This test covers only the fetcher's delegation.
    it('delegates the observed snapshot to executeDatabaseSync', async () => {
      vi.mocked(executeDatabaseSync).mockResolvedValueOnce({ updated: 1, deleted: 2 });
      const createdAt = new Date('2024-01-01T12:00:00Z');
      const discordMessages = new Collection<string, Message>();
      discordMessages.set(
        'discord1',
        createMockMessage({ id: 'discord1', content: 'Hello', createdAt })
      );

      const result = await fetcher.syncWithDatabase(
        discordMessages,
        'channel123',
        'personality123'
      );

      expect(result).toEqual({ updated: 1, deleted: 2 });
      expect(executeDatabaseSync).toHaveBeenCalledWith(
        discordMessages,
        'channel123',
        'personality123',
        undefined
      );
    });

    it('forwards observedBefore to executeDatabaseSync as the fourth argument', async () => {
      vi.mocked(executeDatabaseSync).mockResolvedValueOnce({ updated: 0, deleted: 0 });
      const discordMessages = new Collection<string, Message>();

      await fetcher.syncWithDatabase(
        discordMessages,
        'channel123',
        'personality123',
        '222222222222222222'
      );

      expect(executeDatabaseSync).toHaveBeenCalledWith(
        discordMessages,
        'channel123',
        'personality123',
        '222222222222222222'
      );
    });
  });

  describe('participantGuildInfo', () => {
    it('should collect guild info for user participants', async () => {
      const guildId = 'guild123';
      const joinDate = new Date('2023-06-15T10:00:00Z');

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [
            { id: 'role1', name: 'Admin', position: 10 },
            { id: 'role2', name: 'Moderator', position: 5 },
            { id: guildId, name: '@everyone', position: 0 }, // Should be excluded
          ],
          memberDisplayHexColor: '#FF0000',
          memberJoinedAt: joinDate,
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      expect(result.participantGuildInfo!['discord:user1']).toEqual({
        roles: ['Admin', 'Moderator'], // Sorted by position, @everyone excluded
        displayColor: '#FF0000',
        joinedAt: joinDate.toISOString(),
      });
    });

    it('should collect guild info for multiple participants', async () => {
      const guildId = 'guild123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [{ id: 'role1', name: 'Member', position: 1 }],
          memberDisplayHexColor: '#00FF00',
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Hi there',
          authorId: 'user2',
          authorUsername: 'bob',
          memberDisplayName: 'Bob',
          memberRoles: [{ id: 'role2', name: 'VIP', position: 5 }],
          memberDisplayHexColor: '#0000FF',
          guildId,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      expect(Object.keys(result.participantGuildInfo!)).toHaveLength(2);
      expect(result.participantGuildInfo!['discord:user1'].roles).toContain('Member');
      expect(result.participantGuildInfo!['discord:user2'].roles).toContain('VIP');
    });

    it('should not collect guild info for bot messages', async () => {
      const guildId = 'guild123';
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'User message',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [{ id: 'role1', name: 'Member', position: 1 }],
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Bot response',
          authorId: botUserId,
          authorUsername: 'TestBot',
          memberDisplayName: 'TestBot',
          memberRoles: [{ id: 'role2', name: 'Bot', position: 3 }],
          isBot: true,
          guildId,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
      });

      expect(result.participantGuildInfo).toBeDefined();
      // Only user1 should have guild info, not the bot
      expect(Object.keys(result.participantGuildInfo!)).toHaveLength(1);
      expect(result.participantGuildInfo!['discord:user1']).toBeDefined();
      expect(result.participantGuildInfo!['assistant']).toBeUndefined();
    });

    it('should collect guild info only once per participant', async () => {
      const guildId = 'guild123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'First message',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [{ id: 'role1', name: 'Member', position: 1 }],
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Second message from same user',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [{ id: 'role1', name: 'Member', position: 1 }],
          guildId,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      // Should only have one entry for user1
      expect(Object.keys(result.participantGuildInfo!)).toHaveLength(1);
    });

    it('should limit roles to top 5 sorted by position', async () => {
      const guildId = 'guild123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [
            { id: 'role1', name: 'Role1', position: 1 },
            { id: 'role2', name: 'Role2', position: 2 },
            { id: 'role3', name: 'Role3', position: 3 },
            { id: 'role4', name: 'Role4', position: 4 },
            { id: 'role5', name: 'Role5', position: 5 },
            { id: 'role6', name: 'Role6', position: 6 },
            { id: 'role7', name: 'Role7', position: 7 },
          ],
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      const roles = result.participantGuildInfo!['discord:user1'].roles;
      expect(roles).toHaveLength(5);
      // Should be sorted by position (highest first) and limited to 5
      expect(roles).toEqual(['Role7', 'Role6', 'Role5', 'Role4', 'Role3']);
    });

    it('should limit participants to MAX_EXTENDED_CONTEXT_PARTICIPANTS, keeping most recent', async () => {
      const guildId = 'guild123';

      // Create 25 messages from 25 different users (exceeds limit of 20)
      const messages = [];
      for (let i = 1; i <= 25; i++) {
        messages.push(
          createMockMessage({
            id: String(i),
            content: `Message from user ${i}`,
            authorId: `user${i}`,
            authorUsername: `user${i}`,
            memberDisplayName: `User ${i}`,
            memberRoles: [{ id: `role${i}`, name: `Role${i}`, position: 1 }],
            guildId,
            // Spread over time so ordering is clear
            createdAt: new Date(`2024-01-01T12:${String(i).padStart(2, '0')}:00Z`),
          })
        );
      }

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      const participantIds = Object.keys(result.participantGuildInfo!);

      // Should be limited to 20 participants
      expect(participantIds).toHaveLength(20);

      // Should keep the most recent 20 (users 6-25, not 1-20)
      // Most recent users are those closest to the triggering message
      expect(participantIds).not.toContain('discord:user1');
      expect(participantIds).not.toContain('discord:user5');
      expect(participantIds).toContain('discord:user6');
      expect(participantIds).toContain('discord:user25');
    });

    it('should not include displayColor if it is #000000', async () => {
      const guildId = 'guild123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          memberRoles: [{ id: 'role1', name: 'Member', position: 1 }],
          memberDisplayHexColor: '#000000', // Transparent/default
          guildId,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeDefined();
      expect(result.participantGuildInfo!['discord:user1'].displayColor).toBeUndefined();
    });

    it('should return undefined participantGuildInfo when no users with guild info', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          // No member info (DM or unavailable)
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.participantGuildInfo).toBeUndefined();
    });
  });

  describe('voice transcript fallback', () => {
    it('should use the retriever transcript when available', async () => {
      // Voice message with a bot transcript reply in channel
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5, // Has duration = voice message
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // Bot transcript reply
        createMockMessage({
          id: 'transcript-reply-1',
          content: 'Fallback transcript from bot reply',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: voiceMessageId },
        }),
      ];

      const channel = createMockChannel(messages);

      // Retriever returns transcript - should use it, not fallback
      const getTranscript = vi.fn().mockResolvedValue('Cached transcript content');

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      // Should have 1 message (voice message with transcript, bot reply filtered)
      expect(result.keptCount).toBe(1);
      // Voice transcripts are now in messageMetadata for structured XML formatting
      expect(result.messages[0].messageMetadata?.voiceTranscripts).toContain(
        'Cached transcript content'
      );
      // Fallback transcript should not appear
      expect(result.messages[0].messageMetadata?.voiceTranscripts?.join('') ?? '').not.toContain(
        'Fallback transcript'
      );
      // Resolved transcript ⇒ no re-resolution ref shipped to the worker.
      expect(result.voiceAttachments ?? []).toHaveLength(0);
    });

    it('ships a voice attachment ref when the transcript could not be resolved', async () => {
      const voiceMessageId = 'voice-unresolved-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
      ];
      const channel = createMockChannel(messages);
      // No cached transcript, no bot reply in window ⇒ unresolved.
      const getTranscript = vi.fn().mockResolvedValue(null);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      expect(result.messages[0].messageMetadata?.voiceTranscripts ?? []).toHaveLength(0);
      // The worker re-resolves these (DB-first, STT-fallback).
      expect(result.voiceAttachments).toHaveLength(1);
      expect(result.voiceAttachments?.[0].sourceDiscordMessageId).toBe(voiceMessageId);
      expect(result.voiceAttachments?.[0].isVoiceMessage).toBe(true);
    });

    it('should fall back to bot reply when the retriever returns null', async () => {
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // Bot transcript reply
        createMockMessage({
          id: 'transcript-reply-1',
          content: 'Fallback transcript from bot reply',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: voiceMessageId },
        }),
      ];

      const channel = createMockChannel(messages);

      // Retriever returns null - should fall back to bot reply
      const getTranscript = vi.fn().mockResolvedValue(null);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      expect(result.keptCount).toBe(1);
      // Voice transcripts are now in messageMetadata for structured XML formatting
      expect(result.messages[0].messageMetadata?.voiceTranscripts).toContain(
        'Fallback transcript from bot reply'
      );
      // The cache-miss fallback recurs by design for any voice message older
      // than the transcript cache TTL — it logs at debug, never info, and the
      // message names the real mechanism (Redis cache, not a DB).
      expect(loggerMock.debug).toHaveBeenCalledWith(
        { messageId: voiceMessageId },
        'Using bot reply fallback for voice transcript (not in Redis cache)'
      );
      expect(loggerMock.info).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('bot reply fallback')
      );
    });

    it('should fall back to bot reply when the retriever returns empty string', async () => {
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // Bot transcript reply
        createMockMessage({
          id: 'transcript-reply-1',
          content: 'Fallback from empty retriever result',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: voiceMessageId },
        }),
      ];

      const channel = createMockChannel(messages);

      // Retriever returns empty string (corrupted data) - should fall back to bot reply
      const getTranscript = vi.fn().mockResolvedValue('');

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      expect(result.keptCount).toBe(1);
      // Voice transcripts are now in messageMetadata for structured XML formatting
      expect(result.messages[0].messageMetadata?.voiceTranscripts).toContain(
        'Fallback from empty retriever result'
      );
    });

    it('should return null transcript when neither retriever nor fallback available', async () => {
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // NO bot transcript reply in channel
      ];

      const channel = createMockChannel(messages);

      // Retriever returns null, no bot reply available
      const getTranscript = vi.fn().mockResolvedValue(null);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      // Message should still be included (has attachment) but content may be empty/minimal
      expect(result.keptCount).toBe(1);
      // The voice message attachment is processed but has no transcript
      expect(result.messages[0].content).not.toContain('transcript');
    });

    it('should use fallback when no getTranscript function provided', async () => {
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // Bot transcript reply
        createMockMessage({
          id: 'transcript-reply-1',
          content: 'Fallback when no getTranscript function',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: voiceMessageId },
        }),
      ];

      const channel = createMockChannel(messages);

      // No getTranscript provided - should use fallback
      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        // No getTranscript option
      });

      expect(result.keptCount).toBe(1);
      // Voice transcripts are now in messageMetadata for structured XML formatting
      expect(result.messages[0].messageMetadata?.voiceTranscripts).toContain(
        'Fallback when no getTranscript function'
      );
    });

    it('should not use empty bot reply as fallback', async () => {
      const voiceMessageId = 'voice-msg-1';
      const messages = [
        createMockMessage({
          id: voiceMessageId,
          content: '',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          attachments: new Map([
            [
              'att1',
              {
                id: 'att1',
                url: 'https://cdn.discord.com/voice-message.ogg',
                contentType: 'audio/ogg',
                name: 'voice-message.ogg',
                duration: 5,
                waveform: 'abc',
              },
            ],
          ]),
        }),
        // Bot reply with empty content (shouldn't be used as fallback)
        createMockMessage({
          id: 'bot-reply-empty',
          content: '',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: voiceMessageId },
          attachments: new Map([
            [
              'img1',
              {
                id: 'img1',
                url: 'https://cdn.discord.com/image.png',
                contentType: 'image/png',
                name: 'image.png',
                duration: null,
              },
            ],
          ]),
        }),
      ];

      const channel = createMockChannel(messages);

      const getTranscript = vi.fn().mockResolvedValue(null);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        getTranscript,
      });

      // Voice message included (has attachment), bot reply with image also included
      // but no transcript should be in the content
      expect(result.keptCount).toBe(2);
    });
  });

  describe('release-notes DM filtering', () => {
    it('should filter out release DMs but keep a user quoting the footer', async () => {
      const footerText = OPT_OUT_FOOTER.trimStart();
      const messages = [
        // Bot-authored release DM (should be FILTERED OUT — otherwise it
        // classifies as a relay-echo and enters context as user speech)
        createMockMessage({
          id: 'release-dm-1',
          content: `## v3.0.0 released!\nNew stuff.\n\n${footerText}`,
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
        }),
        // A user quoting the footer text (should be INCLUDED — author gate)
        createMockMessage({
          id: 'user-msg-1',
          content: `what does ${footerText} mean?`,
          authorId: 'user2',
          authorUsername: 'bob',
          createdAt: new Date('2024-01-01T12:00:02Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(result.messages.some(m => m.content.includes('v3.0.0 released'))).toBe(false);
      expect(result.messages.some(m => m.content.includes('what does'))).toBe(true);
    });
  });

  describe('bot transcript reply filtering', () => {
    it('should filter out bot transcript replies from extended context', async () => {
      // Bot transcript replies are: bot message + reply reference + has text content
      // They should be filtered out because transcripts are retrieved via TranscriptRetriever
      const messages = [
        // Bot transcript reply (should be FILTERED OUT)
        createMockMessage({
          id: 'transcript-reply-1',
          content: 'This is the transcript of the voice message',
          authorId: 'bot123', // From the bot
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:01Z'),
          reference: { messageId: 'voice-msg-1' }, // Replying to voice message
        }),
        // Regular user message (should be included)
        createMockMessage({
          id: 'user-msg-1',
          content: 'Hello everyone!',
          authorId: 'user2',
          authorUsername: 'bob',
          createdAt: new Date('2024-01-01T12:00:02Z'),
        }),
        // Bot response NOT a reply (should be included)
        createMockMessage({
          id: 'bot-response-1',
          content: 'Hi there! How can I help?',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:03Z'),
          // No reference - not a reply
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Should have 2 messages (user msg, bot response)
      // Should NOT have transcript reply
      expect(result.keptCount).toBe(2);
      expect(result.messages.some(m => m.content.includes('transcript of the voice'))).toBe(false);
      expect(result.messages.some(m => m.content.includes('Hello everyone'))).toBe(true);
      expect(result.messages.some(m => m.content.includes('How can I help'))).toBe(true);
    });

    it('should NOT filter bot messages without reply reference', async () => {
      // Bot messages without a reply reference are normal responses, not transcript replies
      const messages = [
        createMockMessage({
          id: 'bot-msg-1',
          content: 'I am a bot response without reply reference',
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:00Z'),
          // No reference
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(result.messages[0].content).toContain('bot response without reply reference');
    });

    it('should NOT filter bot reply messages with empty content', async () => {
      // Bot reply without text content (e.g., just an attachment) is not a transcript reply
      const messages = [
        createMockMessage({
          id: 'bot-reply-1',
          content: '', // Empty content
          authorId: 'bot123',
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:00Z'),
          reference: { messageId: 'some-msg' },
          attachments: new Map([
            [
              '1',
              {
                id: '1',
                url: 'https://cdn.discord.com/attachments/image.png',
                contentType: 'image/png',
                name: 'image.png',
                duration: null, // Not a voice message
              },
            ],
          ]),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Should still be included (has attachment, not a text transcript reply)
      expect(result.keptCount).toBe(1);
    });

    it('should NOT filter user reply messages', async () => {
      // User replies with text content should NOT be filtered (only bot transcript replies)
      const messages = [
        createMockMessage({
          id: 'user-reply-1',
          content: 'This is a user reply to something',
          authorId: 'user1',
          authorUsername: 'alice',
          isBot: false,
          createdAt: new Date('2024-01-01T12:00:00Z'),
          reference: { messageId: 'some-msg' },
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(result.messages[0].content).toContain('user reply');
    });
  });

  describe('bot slash-command reply admission', () => {
    it('should admit a non-our-bot ChatInputCommand reply with text content', async () => {
      const messages = [
        createMockMessage({
          id: 'other-bot-command-reply-1',
          content: 'Here is your command result',
          authorId: 'otherbot1',
          authorUsername: 'OtherBot',
          isBot: true,
          type: MessageType.ChatInputCommand,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(result.messages.some(m => m.content.includes('Here is your command result'))).toBe(
        true
      );
    });

    it('should admit a non-our-bot ChatInputCommand reply with embed-only content', async () => {
      const messages = [
        createMockMessage({
          id: 'other-bot-command-reply-2',
          content: '',
          authorId: 'otherbot1',
          authorUsername: 'OtherBot',
          isBot: true,
          type: MessageType.ChatInputCommand,
          createdAt: new Date('2024-01-01T12:00:00Z'),
          embeds: [
            {
              toJSON: () => ({
                title: 'Command Result',
                description: 'The embed-only payload',
              }),
            },
          ],
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.keptCount).toBe(1);
      expect(
        result.messages[0].messageMetadata?.embedsXml?.some(x =>
          x.includes('The embed-only payload')
        )
      ).toBe(true);
    });
  });

  describe('own-bot command-reply exclusion', () => {
    it('should EXCLUDE our own bot ChatInputCommand reply (utility surface, not conversation)', async () => {
      const messages = [
        createMockMessage({
          id: 'our-bot-command-reply-1',
          content: 'Here is your dashboard',
          authorId: 'bot123',
          authorUsername: 'Tzurot',
          isBot: true,
          type: MessageType.ChatInputCommand,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Same shape as the admitted other-bot case above, differing ONLY in
      // authorId === botUserId — pinning that the exclusion keys on ownership.
      expect(result.keptCount).toBe(0);
    });
  });

  describe('member joins', () => {
    function createJoin(overrides: Parameters<typeof createMockMessage>[0] = {}): Message {
      return createMockMessage({
        id: 'join-1',
        content: '',
        type: MessageType.UserJoin,
        authorId: 'joiner1',
        authorUsername: 'jason_h',
        memberDisplayName: 'Jason',
        createdAt: new Date('2024-01-01T12:01:00Z'),
        ...overrides,
      });
    }

    const spoken = (overrides: Parameters<typeof createMockMessage>[0] = {}): Message =>
      createMockMessage({
        id: 'msg-1',
        content: 'hello there',
        authorId: 'user1',
        authorUsername: 'alice',
        createdAt: new Date('2024-01-01T12:00:00Z'),
        ...overrides,
      });

    it('keeps a join in time order as a user-role line', async () => {
      const channel = createMockChannel([
        createJoin(),
        spoken(),
        spoken({
          id: 'msg-2',
          content: 'welcome',
          createdAt: new Date('2024-01-01T12:02:00Z'),
        }),
      ]);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      // Newest first
      expect(result.messages.map(m => m.content)).toEqual([
        'welcome',
        '[Jason joined the server]',
        'hello there',
      ]);
      expect(result.messages[1].role).toBe(MessageRole.User);
      expect(result.messages[1].personaId).toBe('discord:joiner1');
    });

    it('drops the join of a block-denied member', async () => {
      const channel = createMockChannel([createJoin()]);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        isBlockDenied: userId => userId === 'joiner1',
      });

      expect(result.messages).toEqual([]);
    });

    it('drops a join from before the context epoch', async () => {
      const channel = createMockChannel([createJoin()]);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        contextEpoch: new Date('2024-01-01T13:00:00Z'),
      });

      expect(result.messages).toEqual([]);
    });

    it("excludes our own bot's join", async () => {
      const channel = createMockChannel([createJoin({ authorId: 'bot123', isBot: true })]);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.messages).toEqual([]);
    });

    it('creates no account and no guild info from a join alone', async () => {
      const channel = createMockChannel([
        createJoin({ memberRoles: [{ id: 'r1', name: 'Newcomer', position: 1 }] }),
      ]);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.messages).toHaveLength(1);
      expect(result.extendedContextUsers ?? []).toEqual([]);
      expect(result.participantGuildInfo ?? {}).toEqual({});
    });

    it('lists a joiner who also spoke exactly once', async () => {
      const channel = createMockChannel([
        createJoin(),
        spoken({
          id: 'msg-3',
          authorId: 'joiner1',
          authorUsername: 'jason_h',
          memberDisplayName: 'Jason',
          createdAt: new Date('2024-01-01T12:02:00Z'),
        }),
      ]);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.extendedContextUsers).toEqual([
        expect.objectContaining({ discordId: 'joiner1' }),
      ]);
    });

    it('still collects the reactors on a join', async () => {
      const reactions = new Map<string, MockReaction>([
        [
          '👋',
          createMockReaction({ id: null, name: '👋' }, [
            { id: 'user2', username: 'bob', displayName: 'Bob', bot: false },
          ]),
        ],
      ]);
      const channel = createMockChannel([createJoin({ reactions })]);

      const result = await fetcher.fetchRecentMessages(channel, { botUserId: 'bot123' });

      expect(result.messages[0].messageMetadata?.reactions?.[0].reactors[0].personaId).toBe(
        'discord:user2'
      );
      expect(result.reactorUsers).toEqual([expect.objectContaining({ discordId: 'user2' })]);
    });
  });

  describe('extendedContextUsers', () => {
    it('should collect user info from non-bot messages', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          authorGlobalName: 'Alice Global',
          memberDisplayName: 'Alice Display',
          isBot: false,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Hello from Bob',
          authorId: 'user2',
          authorUsername: 'bob',
          memberDisplayName: 'Bob Display',
          isBot: false,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.extendedContextUsers).toBeDefined();
      expect(result.extendedContextUsers).toHaveLength(2);

      const alice = result.extendedContextUsers?.find(u => u.discordId === 'user1');
      expect(alice).toBeDefined();
      expect(alice!.username).toBe('alice');
      expect(alice!.displayName).toBe('Alice Display');
      expect(alice!.isBot).toBe(false);

      const bob = result.extendedContextUsers?.find(u => u.discordId === 'user2');
      expect(bob).toBeDefined();
      expect(bob!.username).toBe('bob');
      expect(bob!.displayName).toBe('Bob Display');
    });

    it('should not include bot users', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'User message',
          authorId: 'user1',
          authorUsername: 'alice',
          isBot: false,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Bot response',
          authorId: botUserId,
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
      });

      expect(result.extendedContextUsers).toBeDefined();
      expect(result.extendedContextUsers).toHaveLength(1);
      expect(result.extendedContextUsers![0].discordId).toBe('user1');
    });

    it('should deduplicate users appearing in multiple messages', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'First message from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          isBot: false,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Second message from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          isBot: false,
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
        createMockMessage({
          id: '3',
          content: 'Third message from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          isBot: false,
          createdAt: new Date('2024-01-01T12:02:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.extendedContextUsers).toBeDefined();
      expect(result.extendedContextUsers).toHaveLength(1);
      expect(result.extendedContextUsers![0].discordId).toBe('user1');
    });

    it('should use global name as displayName when member display name unavailable', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          authorGlobalName: 'Alice Global',
          memberDisplayName: null, // No server-specific display name
          isBot: false,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.extendedContextUsers).toBeDefined();
      expect(result.extendedContextUsers![0].displayName).toBe('Alice Global');
    });

    it('should return undefined when no valid users', async () => {
      const botUserId = 'bot123';

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Bot message only',
          authorId: botUserId,
          authorUsername: 'TestBot',
          isBot: true,
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId,
      });

      // No valid users (only bot), so extendedContextUsers should be undefined or empty
      expect(
        result.extendedContextUsers === undefined || result.extendedContextUsers.length === 0
      ).toBe(true);
    });
  });

  describe('reaction integration with fetchRecentMessages', () => {
    it('should attach reactions to messages in fetchRecentMessages result', async () => {
      const reactions = new Map<string, MockReaction>();
      reactions.set(
        '👍',
        createMockReaction({ id: null, name: '👍' }, [
          { id: 'user2', username: 'bob', displayName: 'Bob', bot: false },
        ])
      );

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          reactions,
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.reactions).toBeDefined();
      expect(result.messages[0].messageMetadata?.reactions).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.reactions?.[0].emoji).toBe('👍');
      expect(result.messages[0].messageMetadata?.reactions?.[0].reactors[0].displayName).toBe(
        'Bob'
      );
    });

    it('should collect reactor users separate from extended context users', async () => {
      const reactions = new Map<string, MockReaction>();
      reactions.set(
        '👍',
        createMockReaction({ id: null, name: '👍' }, [
          // Reactor not in message authors
          { id: 'user3', username: 'carol', displayName: 'Carol', bot: false },
        ])
      );

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          reactions,
        }),
        createMockMessage({
          id: '2',
          content: 'Hi there',
          authorId: 'user2',
          authorUsername: 'bob',
          memberDisplayName: 'Bob',
          createdAt: new Date('2024-01-01T12:01:00Z'),
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Extended context users should have alice and bob (message authors)
      expect(result.extendedContextUsers).toHaveLength(2);
      expect(result.extendedContextUsers?.map(u => u.discordId).sort()).toEqual(['user1', 'user2']);

      // Reactor users should have carol (reacted but didn't author messages)
      expect(result.reactorUsers).toHaveLength(1);
      expect(result.reactorUsers?.[0].discordId).toBe('user3');
    });

    it('should dedupe reactor users with extended context users', async () => {
      // User1 is both a message author AND a reactor
      const reactions = new Map<string, MockReaction>();
      reactions.set(
        '👍',
        createMockReaction({ id: null, name: '👍' }, [
          { id: 'user1', username: 'alice', displayName: 'Alice', bot: false },
        ])
      );

      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello from Alice',
          authorId: 'user1',
          authorUsername: 'alice',
          memberDisplayName: 'Alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
        }),
        createMockMessage({
          id: '2',
          content: 'Another message',
          authorId: 'user2',
          authorUsername: 'bob',
          memberDisplayName: 'Bob',
          createdAt: new Date('2024-01-01T12:01:00Z'),
          reactions, // user1 reacted to this
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Alice is in extended context users (message author)
      expect(result.extendedContextUsers?.some(u => u.discordId === 'user1')).toBe(true);

      // Alice should NOT be in reactor users (already in extended context)
      // reactorUsers may be undefined if all reactors are already in extended context
      const hasUser1InReactors = result.reactorUsers?.some(u => u.discordId === 'user1') ?? false;
      expect(hasUser1InReactors).toBe(false);
    });

    it('should only extract reactions from last MAX_REACTION_MESSAGES messages', async () => {
      // Create 10 messages, only last 5 should have reactions extracted
      const messages = [];
      for (let i = 1; i <= 10; i++) {
        const reactions = new Map<string, MockReaction>();
        // Each message has a unique reactor
        reactions.set(
          '👍',
          createMockReaction({ id: null, name: '👍' }, [
            { id: `reactor${i}`, username: `reactor${i}`, displayName: `Reactor ${i}`, bot: false },
          ])
        );

        messages.push(
          createMockMessage({
            id: String(i),
            content: `Message ${i}`,
            authorId: `user${i}`,
            authorUsername: `user${i}`,
            memberDisplayName: `User ${i}`,
            createdAt: new Date(`2024-01-01T12:${String(i).padStart(2, '0')}:00Z`),
            reactions,
          })
        );
      }

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // Reactor users should only be from last 5 messages (6-10)
      // And dedupe with extended context users
      const reactorIds = result.reactorUsers?.map(u => u.discordId) ?? [];
      // Reactors 1-5 should NOT be in reactor users (from older messages)
      expect(reactorIds).not.toContain('reactor1');
      expect(reactorIds).not.toContain('reactor5');
    });

    it('should return undefined reactorUsers when no reactions', async () => {
      const messages = [
        createMockMessage({
          id: '1',
          content: 'Hello',
          authorId: 'user1',
          authorUsername: 'alice',
          createdAt: new Date('2024-01-01T12:00:00Z'),
          // No reactions
        }),
      ];

      const channel = createMockChannel(messages);

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      // No reactions, so reactorUsers should be undefined
      expect(result.reactorUsers).toBeUndefined();
    });
  });

  describe('history link access verification', () => {
    const SOURCE_GUILD_ID = '111222333444555666';
    const OTHER_GUILD_ID = '999888777666555444';
    const TARGET_CHANNEL_ID = '222333444555666777';
    const LINKED_MSG_ID = '333444555666777888';
    const INVOKER_ID = 'invoker-user-1';

    function createGuildChannelWithLinkedTarget(options: {
      linkGuildId?: string;
      hasAccess?: boolean;
    }): {
      channel: FetchableChannel;
      targetMessagesFetch: ReturnType<typeof vi.fn>;
    } {
      const linkGuildId = options.linkGuildId ?? SOURCE_GUILD_ID;
      const hasAccess = options.hasAccess ?? true;

      const linkedMessage = createMockMessage({
        id: LINKED_MSG_ID,
        content: 'Resolved linked message body',
        authorId: 'author-2',
        authorUsername: 'targetAuthor',
        createdAt: new Date('2024-01-01T11:00:00Z'),
      });
      const targetMessagesFetch = vi.fn().mockResolvedValue(linkedMessage);

      const targetGuild = {
        id: linkGuildId,
        members: {
          fetch: vi.fn().mockResolvedValue({ id: INVOKER_ID }),
        },
        channels: {
          cache: new Map(),
        },
      };

      const targetChannel = {
        id: TARGET_CHANNEL_ID,
        isDMBased: vi.fn(() => false),
        isThread: vi.fn(() => false),
        guild: targetGuild,
        permissionsFor: vi.fn(() => ({ has: vi.fn(() => hasAccess) })),
        messages: {
          fetch: targetMessagesFetch,
        },
      };

      targetGuild.channels.cache.set(TARGET_CHANNEL_ID, targetChannel);

      const historyMessage = createMockMessage({
        id: '100000000000000001',
        content: `Reference: https://discord.com/channels/${linkGuildId}/${TARGET_CHANNEL_ID}/${LINKED_MSG_ID}`,
        authorId: 'user1',
        authorUsername: 'alice',
        createdAt: new Date('2024-01-01T12:00:00Z'),
      });

      const messageCollection = new Collection<string, Message>([
        [historyMessage.id, historyMessage],
      ]);

      const mockClient = {
        guilds: {
          cache: new Map([[linkGuildId, targetGuild]]),
        },
        channels: {
          fetch: vi.fn(),
        },
      };

      const channel = {
        id: 'source-channel-1',
        guildId: SOURCE_GUILD_ID,
        guild: { id: SOURCE_GUILD_ID },
        client: mockClient,
        messages: {
          fetch: vi.fn().mockResolvedValue(messageCollection),
        },
      } as unknown as FetchableChannel;

      return { channel, targetMessagesFetch };
    }

    it('resolves same-guild link when invokerDiscordId has channel access', async () => {
      const { channel, targetMessagesFetch } = createGuildChannelWithLinkedTarget({
        linkGuildId: SOURCE_GUILD_ID,
        hasAccess: true,
      });

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        invokerDiscordId: INVOKER_ID,
      });

      expect(targetMessagesFetch).toHaveBeenCalledWith(LINKED_MSG_ID);
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.referencedMessages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.referencedMessages?.[0].content).toBe(
        'Resolved linked message body'
      );
    });

    it('skips link when invokerDiscordId lacks channel access', async () => {
      const { channel, targetMessagesFetch } = createGuildChannelWithLinkedTarget({
        linkGuildId: SOURCE_GUILD_ID,
        hasAccess: false,
      });

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        invokerDiscordId: INVOKER_ID,
      });

      expect(targetMessagesFetch).not.toHaveBeenCalled();
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.referencedMessages).toBeUndefined();
    });

    it('skips link when invokerDiscordId is omitted', async () => {
      const { channel, targetMessagesFetch } = createGuildChannelWithLinkedTarget({
        linkGuildId: SOURCE_GUILD_ID,
        hasAccess: true,
      });

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
      });

      expect(targetMessagesFetch).not.toHaveBeenCalled();
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.referencedMessages).toBeUndefined();
    });

    it('skips cross-guild link in guild channel history', async () => {
      const { channel, targetMessagesFetch } = createGuildChannelWithLinkedTarget({
        linkGuildId: OTHER_GUILD_ID,
        hasAccess: true,
      });

      const result = await fetcher.fetchRecentMessages(channel, {
        botUserId: 'bot123',
        invokerDiscordId: INVOKER_ID,
      });

      expect(targetMessagesFetch).not.toHaveBeenCalled();
      expect(result.messages).toHaveLength(1);
      expect(result.messages[0].messageMetadata?.referencedMessages).toBeUndefined();
    });
  });
});
