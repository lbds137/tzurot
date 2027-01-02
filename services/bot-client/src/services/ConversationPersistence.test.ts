/**
 * ConversationPersistence Unit Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ConversationPersistence } from './ConversationPersistence.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { Message } from 'discord.js';

vi.mock('../utils/attachmentPlaceholders.js', () => ({
  generateAttachmentPlaceholders: vi.fn(attachments => {
    return `\n\n[Placeholder: ${attachments.length} attachment(s)]`;
  }),
}));

vi.mock('../utils/forwardedMessageUtils.js', () => ({
  isForwardedMessage: vi.fn(() => false),
  // Resolves to undefined by default — the shape a forward takes when its
  // original cannot be re-fetched, which is also every pre-existing row.
  resolveForwardedOrigin: vi.fn(() => Promise.resolve(undefined)),
}));

// Default mock returns no embeds. Tests that need forwarded embed behavior
// override with mockResolvedValueOnce().
vi.mock('../utils/MessageContentBuilder.js', () => ({
  buildMessageContent: vi.fn().mockResolvedValue({
    content: '',
    attachments: [],
    hasVoiceMessage: false,
    embedsXml: undefined,
  }),
}));

// One shared logger instance so tests can assert on the warn the empty-chunk
// guard emits (a per-call factory would hand each caller a different spy).
const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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

// The conversation write IS the gateway endpoint — bot-client performs no
// local Prisma write for this surface.
vi.mock('../utils/gatewayWriteHelpers.js', () => ({
  persistAssistantMessageViaGateway: vi.fn().mockResolvedValue(undefined),
  persistUserMessageViaGateway: vi.fn().mockResolvedValue(undefined),
  patchForwardedOriginViaGateway: vi.fn().mockResolvedValue(undefined),
}));

import {
  persistAssistantMessageViaGateway,
  persistUserMessageViaGateway,
  patchForwardedOriginViaGateway,
} from '../utils/gatewayWriteHelpers.js';

describe('ConversationPersistence', () => {
  let persistence: ConversationPersistence;
  let mockPersonality: LoadedPersonality;

  beforeEach(() => {
    vi.clearAllMocks();
    persistence = new ConversationPersistence();

    mockPersonality = {
      id: 'personality-123',
      name: 'TestBot',
      displayName: 'Test Bot',
      systemPrompt: 'You are a test bot',
      llmConfig: {
        model: 'test-model',
        provider: 'openrouter',
        temperature: 0.7,
        maxTokens: 1000,
      },
    } as unknown as LoadedPersonality;
  });

  describe('saveUserMessage', () => {
    it('should save user message with text content only', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Hello bot!',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Hello bot!',
        discordMessageId: 'discord-msg-123',
        messageMetadata: undefined, // no references
        messageTime: expect.any(Date),
      });
    });

    it('should pass Discord message createdAt as the row timestamp', async () => {
      // Regression test: the row's createdAt must be the Discord post time, not
      // the DB insert time — otherwise the assistant row (userMessageTime + 1ms)
      // could predate the user row, reversing the turn-pair ordering.
      const discordPostTime = new Date('2026-05-16T15:42:10.000Z');
      const mockMessage = createMockMessage({
        id: 'discord-msg-timestamp',
        channelId: 'channel-timestamp',
        guildId: 'guild-timestamp',
      });
      // Set createdAt after construction — createMockMessage's options object
      // is typed `MockInput<Message> = Record<string, any>`, but TS catches the
      // mismatch against Discord's Message type when `createdAt` is declared in
      // the overrides literal. Direct assignment avoids that.
      Object.assign(mockMessage as unknown as { createdAt: Date }, {
        createdAt: discordPostTime,
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-timestamp',
        messageContent: 'Hi',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({ messageTime: discordPostTime })
      );
    });

    it('should use default content when message content is empty', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: null,
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: '',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: null,
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: '[no text content]',
        discordMessageId: 'discord-msg-123',
        messageMetadata: undefined,
        messageTime: expect.any(Date),
      });
    });

    it('should include attachment placeholders', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      const attachments = [{ url: 'https://cdn.discord.com/image.png', contentType: 'image/png' }];

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Check this image',
        attachments,
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Check this image\n\n[Placeholder: 1 attachment(s)]',
        discordMessageId: 'discord-msg-123',
        messageMetadata: undefined, // no references
        messageTime: expect.any(Date),
      });
    });

    it('does NOT write referencedMessages — the worker owns that field', async () => {
      // The worker is the side that resolves a quote's images and voice notes,
      // so it writes the snapshot together with the enrichment that makes the
      // snapshot worth having. A second writer here would race it and store a
      // stripped copy. The option this test used to exercise is gone; what
      // remains is the guarantee that nothing reintroduces it.
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Replying to [Reference 1]',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Replying to [Reference 1]',
        discordMessageId: 'discord-msg-123',
        messageMetadata: undefined,
        messageTime: expect.any(Date),
      });
    });

    it('should persist isForwarded in messageMetadata for forwarded messages', async () => {
      const { isForwardedMessage } = await import('../utils/forwardedMessageUtils.js');
      vi.mocked(isForwardedMessage).mockReturnValueOnce(true);

      const mockMessage = createMockMessage({
        id: 'discord-msg-fwd',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Forwarded content',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Forwarded content',
        discordMessageId: 'discord-msg-fwd',
        messageMetadata: { isForwarded: true },
        messageTime: expect.any(Date),
      });
    });

    it('back-fills the recovered origin AFTER the row is written, off the persist', async () => {
      const { isForwardedMessage, resolveForwardedOrigin } =
        await import('../utils/forwardedMessageUtils.js');
      vi.mocked(isForwardedMessage).mockReturnValueOnce(true);
      vi.mocked(resolveForwardedOrigin).mockResolvedValueOnce({
        authorName: 'COLD',
        authorId: '1472768398135001108',
        authorPersonalityId: 'personality-uuid-cold',
        timestamp: '2026-08-18T11:13:53.053Z',
      });

      const resolverStub = vi.fn();
      const persistence = new ConversationPersistence({
        resolveForwardedAuthorPersonalityId: resolverStub,
      });

      await persistence.saveUserMessage({
        message: createMockMessage({
          id: 'discord-msg-fwd-origin',
          channelId: 'channel-123',
          guildId: 'guild-123',
        }),
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Forwarded content',
      });
      // The back-fill is fired without await, so let its microtasks drain.
      await vi.waitFor(() => expect(patchForwardedOriginViaGateway).toHaveBeenCalled());

      // The injected resolver must actually REACH resolveForwardedOrigin. The
      // mock returns the same object whether the caller forwarded the callback
      // or silently dropped it, so without this a refactor could pass
      // undefined, leave every test green, and stop from_id resolving in prod.
      expect(resolveForwardedOrigin).toHaveBeenCalledWith(expect.anything(), resolverStub);

      // The persist itself must stay clean: resolving the origin costs Discord
      // round-trips, and this call is awaited before AI job submission.
      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({ messageMetadata: { isForwarded: true } })
      );

      // The back-fill must address the SAME row, which means the SAME
      // timestamp the persist used — the row id is derived from it, so a
      // different value silently no-ops against a row that does not exist.
      const persistCall = vi.mocked(persistUserMessageViaGateway).mock.calls[0][0];
      expect(patchForwardedOriginViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        personalityId: mockPersonality.id,
        personaId: 'persona-uuid-123',
        messageTime: persistCall.messageTime,
        forwardedFrom: {
          authorName: 'COLD',
          authorId: '1472768398135001108',
          authorPersonalityId: 'personality-uuid-cold',
          timestamp: '2026-08-18T11:13:53.053Z',
        },
      });
    });

    it('skips the back-fill entirely when nothing was recoverable', async () => {
      const { isForwardedMessage } = await import('../utils/forwardedMessageUtils.js');
      vi.mocked(isForwardedMessage).mockReturnValueOnce(true);

      await persistence.saveUserMessage({
        message: createMockMessage({
          id: 'discord-msg-fwd-none',
          channelId: 'channel-123',
          guildId: 'guild-123',
        }),
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Forwarded content',
      });

      // resolveForwardedOrigin defaults to undefined, so no call should go out
      // at all — an empty patch would bump updated_at for nothing.
      expect(patchForwardedOriginViaGateway).not.toHaveBeenCalled();
    });

    it('should persist embedsXml in messageMetadata for forwarded messages with embeds', async () => {
      const { isForwardedMessage } = await import('../utils/forwardedMessageUtils.js');
      vi.mocked(isForwardedMessage).mockReturnValueOnce(true);

      const { buildMessageContent } = await import('../utils/MessageContentBuilder.js');
      vi.mocked(buildMessageContent).mockResolvedValueOnce({
        content: '',
        attachments: [],
        hasVoiceMessage: false,
        isForwarded: true,
        embedsXml: ['<embed title="Link Preview">Some content</embed>'],
      });

      const mockMessage = createMockMessage({
        id: 'discord-msg-fwd-embeds',
        channelId: 'channel-123',
        guildId: 'guild-123',
        embeds: [{ data: { title: 'Link Preview' } }],
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Forwarded with embeds',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: {
            isForwarded: true,
            embedsXml: ['<embed title="Link Preview">Some content</embed>'],
          },
        })
      );
    });

    it('should persist embedsXml for non-forwarded messages with embeds (link previews)', async () => {
      // Regression: a regular link-embed message (not forwarded) must persist
      // its embed XML so the history doesn't render blank once the message ages
      // out of the Discord API fetch window. isForwardedMessage stays false here.
      const { buildMessageContent } = await import('../utils/MessageContentBuilder.js');
      vi.mocked(buildMessageContent).mockResolvedValueOnce({
        content: '',
        attachments: [],
        hasVoiceMessage: false,
        isForwarded: false,
        embedsXml: ['<embed title="Link Preview">Some content</embed>'],
      });

      const mockMessage = createMockMessage({
        id: 'discord-msg-link-embed',
        channelId: 'channel-123',
        guildId: 'guild-123',
        embeds: [{ data: { title: 'Link Preview' } }],
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Check out this link',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: { embedsXml: ['<embed title="Link Preview">Some content</embed>'] },
        })
      );
    });

    it('uses the pre-parsed embedsXml from the caller without calling buildMessageContent again', async () => {
      const { buildMessageContent } = await import('../utils/MessageContentBuilder.js');
      vi.mocked(buildMessageContent).mockClear();

      const builderEmbedsXml = ['<embed>\n<title>From Builder</title>\n</embed>'];
      const mockMessage = createMockMessage({
        id: 'discord-msg-preparsed-embed',
        channelId: 'channel-123',
        guildId: 'guild-123',
        embeds: [{ data: { title: 'From Builder' } }],
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'https://x.com/post',
        embedsXml: builderEmbedsXml,
      });

      expect(buildMessageContent).not.toHaveBeenCalled();
      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: { embedsXml: builderEmbedsXml },
        })
      );
      const persistCall = vi.mocked(persistUserMessageViaGateway).mock.calls[0][0];
      expect(persistCall.messageMetadata?.embedsXml).toBe(builderEmbedsXml);
    });

    it('should not call buildMessageContent for messages without embeds', async () => {
      const { buildMessageContent } = await import('../utils/MessageContentBuilder.js');
      vi.mocked(buildMessageContent).mockClear();

      const mockMessage = createMockMessage({
        id: 'discord-msg-normal',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Normal message',
      });

      expect(buildMessageContent).not.toHaveBeenCalled();
    });

    it('puts attachments in content as placeholders, and nothing else in metadata', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      const attachments = [{ url: 'https://cdn.discord.com/image.png', contentType: 'image/png' }];

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Image with reference',
        attachments,
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Image with reference\n\n[Placeholder: 1 attachment(s)]',
        discordMessageId: 'discord-msg-123',
        messageMetadata: undefined,
        messageTime: expect.any(Date),
      });
    });

    it('propagates gateway write failures to the caller', async () => {
      vi.mocked(persistUserMessageViaGateway).mockRejectedValueOnce(new Error('gateway down'));
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await expect(
        persistence.saveUserMessage({
          message: mockMessage,
          personality: mockPersonality,
          personaId: 'persona-uuid-123',
          messageContent: 'Hello bot!',
        })
      ).rejects.toThrow('gateway down');
    });

    it('persists incognito and incognitoKind in messageMetadata when supplied to saveUserMessageFromFields', async () => {
      await persistence.saveUserMessageFromFields({
        channelId: 'channel-123',
        guildId: 'guild-123',
        discordMessageId: 'discord-msg-incog',
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Secret hello',
        incognito: true,
        incognitoKind: 'summon',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: { incognito: true, incognitoKind: 'summon' },
        })
      );
    });

    it('persists incognito: true without incognitoKind when no kind is supplied', async () => {
      await persistence.saveUserMessageFromFields({
        channelId: 'channel-123',
        guildId: 'guild-123',
        discordMessageId: 'discord-msg-incog-nokind',
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Legacy incognito hello',
        incognito: true,
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: { incognito: true },
        })
      );
    });

    it('omits incognitoKind from messageMetadata when incognito is false', async () => {
      await persistence.saveUserMessageFromFields({
        channelId: 'channel-123',
        guildId: 'guild-123',
        discordMessageId: 'discord-msg-non-incog',
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'Public hello',
        incognito: false,
        incognitoKind: 'summon',
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          messageMetadata: { incognito: false },
        })
      );
    });
  });

  describe('saveAssistantMessage', () => {
    it('forwards the reasoning trace to the gateway write', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
        thinkingContent: 'TRACE_SENTINEL weighed the options',
      });

      // Seam assertion: the trace must cross into the gateway write. Dropping
      // it here leaves the column null with no error anywhere.
      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({ thinkingContent: 'TRACE_SENTINEL weighed the options' })
      );
    });

    it('forwards incognito to the gateway write when provided', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
        incognito: true,
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({ incognito: true })
      );
    });

    it('forwards incognitoKind to the gateway write when provided', async () => {
      await persistence.saveAssistantMessage({
        message: createMockMessage({ id: 'm', channelId: 'c', guildId: 'g' }),
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
        incognito: true,
        incognitoKind: 'session',
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({ incognito: true, incognitoKind: 'session' })
      );
    });

    it('sends userMessageTime to the gateway (the +1ms assistant time is derived gateway-side)', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      const userMessageTime = new Date('2025-01-01T10:00:00.000Z');

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime,
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime,
        triggerMessageIds: ['discord-msg-123'],
      });
    });

    it('deduplicates message.id and extraTriggerMessageIds into triggerMessageIds', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Assistant response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
        incognito: true,
        incognitoKind: 'session',
        extraTriggerMessageIds: ['discord-msg-120', 'discord-msg-123', 'discord-msg-121'],
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          incognito: true,
          incognitoKind: 'session',
          triggerMessageIds: ['discord-msg-123', 'discord-msg-120', 'discord-msg-121'],
        })
      );
    });

    it('propagates gateway write failures to the caller', async () => {
      vi.mocked(persistAssistantMessageViaGateway).mockRejectedValueOnce(new Error('gateway down'));
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await expect(
        persistence.saveAssistantMessage({
          message: mockMessage,
          personality: mockPersonality,
          personaId: 'persona-uuid-123',
          content: 'Assistant response',
          chunkMessageIds: ['chunk-1'],
          userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
        })
      ).rejects.toThrow('gateway down');
    });

    it('should handle multiple chunk message IDs', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      const userMessageTime = new Date('2025-01-01T10:00:00.000Z');

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Long response that was chunked',
        chunkMessageIds: ['chunk-1', 'chunk-2', 'chunk-3'],
        userMessageTime,
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'channel-123',
        guildId: 'guild-123',
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'Long response that was chunked',
        chunkMessageIds: ['chunk-1', 'chunk-2', 'chunk-3'],
        userMessageTime,
        triggerMessageIds: ['discord-msg-123'],
      });
    });

    // Zero delivered ids means nothing reached Discord (both send paths throw
    // on failure), so persisting would fabricate a turn that no user can see.
    it('skips the save when chunkMessageIds is empty', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'channel-123',
        guildId: 'guild-123',
      });

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'Response',
        chunkMessageIds: [],
        userMessageTime: new Date('2025-01-01T10:00:00.000Z'),
      });

      expect(persistAssistantMessageViaGateway).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'No chunk message IDs, skipping assistant message save'
      );
    });

    it('should handle DM channels (no guild)', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-msg-123',
        channelId: 'dm-channel-123',
        guildId: null,
      });

      const userMessageTime = new Date('2025-01-01T10:00:00.000Z');

      await persistence.saveAssistantMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        content: 'DM response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime,
      });

      expect(persistAssistantMessageViaGateway).toHaveBeenCalledWith({
        channelId: 'dm-channel-123',
        guildId: null,
        personalityId: 'personality-123',
        personaId: 'persona-uuid-123',
        content: 'DM response',
        chunkMessageIds: ['chunk-1'],
        userMessageTime,
        triggerMessageIds: ['discord-msg-123'],
      });
    });
  });

  describe('voiceTranscription metadata persistence', () => {
    it('persists voiceTranscription metadata on saveUserMessage when provided', async () => {
      const mockMessage = createMockMessage({
        id: 'discord-voice-msg-1',
        channelId: 'channel-voice-1',
        guildId: 'guild-voice-1',
      });
      const voiceTranscription = {
        engine: 'parakeet-cpp',
        version: 'parakeet.cpp-v0.6.1/tdt-0.6b-v3-q8_0',
        transcribedAt: '2027-01-02T04:00:00.000Z',
      };

      await persistence.saveUserMessage({
        message: mockMessage,
        personality: mockPersonality,
        personaId: 'persona-uuid-123',
        messageContent: 'spoken words',
        voiceTranscription,
      });

      expect(persistUserMessageViaGateway).toHaveBeenCalledWith(
        expect.objectContaining({
          discordMessageId: 'discord-voice-msg-1',
          messageMetadata: expect.objectContaining({
            voiceTranscription,
          }),
        })
      );
    });
  });
});

// Helper function to create mock Discord messages
function createMockMessage(options: {
  id: string;
  channelId: string;
  guildId: string | null;
  embeds?: unknown[];
}): Message {
  return {
    id: options.id,
    channel: {
      id: options.channelId,
      isThread: () => false,
    },
    guild: options.guildId ? { id: options.guildId } : null,
    embeds: options.embeds ?? [],
  } as unknown as Message;
}
