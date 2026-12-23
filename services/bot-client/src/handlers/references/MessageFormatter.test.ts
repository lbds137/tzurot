/**
 * Tests for MessageFormatter
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  Collection,
  MessageFlags,
  MessageFlagsBitField,
  MessageReferenceType,
  MessageType,
} from 'discord.js';
import type { Message, MessageSnapshot } from 'discord.js';
import { MessageFormatter } from './MessageFormatter.js';
import { createMockMessage, createMockUser } from '../../test/mocks/Discord.mock.js';

// Mock the utility functions
vi.mock('../../utils/discordContext.js', () => ({
  extractDiscordEnvironment: vi.fn().mockReturnValue({
    type: 'guild',
    guild: { id: 'guild-123', name: 'Test Guild' },
    channel: { id: 'channel-456', name: 'general', type: 'text' },
  }),
}));

// Mock the shared location formatter from common-types
vi.mock('@tzurot/common-types/utils/environmentFormatter', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/utils/environmentFormatter')
  >('@tzurot/common-types/utils/environmentFormatter');
  return {
    ...actual,
    formatLocationAsXml: vi
      .fn()
      .mockReturnValue(
        '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>'
      ),
  };
});

vi.mock('../../utils/attachmentExtractor.js', () => ({
  extractAttachments: vi.fn().mockReturnValue(null),
}));

vi.mock('../../utils/embedImageExtractor.js', () => ({
  extractEmbedImages: vi.fn().mockReturnValue([]),
}));

vi.mock('../../utils/EmbedParser.js', () => ({
  EmbedParser: {
    parseMessageEmbeds: vi.fn().mockReturnValue([]),
  },
}));

// Mock forwarded message utilities
vi.mock('../../utils/forwardedMessageUtils.js', () => ({
  isForwardedMessage: vi.fn().mockReturnValue(false),
  hasForwardedSnapshots: vi.fn().mockReturnValue(false),
  extractForwardedAttachments: vi.fn().mockReturnValue([]),
  extractForwardedContentForPrompt: vi.fn().mockReturnValue(''),
}));

describe('MessageFormatter', () => {
  let formatter: MessageFormatter;

  beforeEach(async () => {
    vi.clearAllMocks();

    // `vi.clearAllMocks()` clears call history, not a `mockImplementation`/
    // `mockReturnValue` set by an earlier test — reset every mocked
    // collaborator back to its module-level default (matching the `vi.mock`
    // factories above) so a later test never inherits an earlier one's
    // real-implementation plug or custom return value.
    const { extractEmbedImages } = await import('../../utils/embedImageExtractor.js');
    vi.mocked(extractEmbedImages).mockReturnValue([]);
    const { EmbedParser } = await import('../../utils/EmbedParser.js');
    vi.mocked(EmbedParser.parseMessageEmbeds).mockReturnValue([] as unknown as string);
    const {
      isForwardedMessage,
      hasForwardedSnapshots,
      extractForwardedAttachments,
      extractForwardedContentForPrompt,
    } = await import('../../utils/forwardedMessageUtils.js');
    vi.mocked(isForwardedMessage).mockReturnValue(false);
    vi.mocked(hasForwardedSnapshots).mockReturnValue(false);
    vi.mocked(extractForwardedAttachments).mockReturnValue([]);
    vi.mocked(extractForwardedContentForPrompt).mockReturnValue('');

    formatter = new MessageFormatter();
  });

  describe('Basic Formatting', () => {
    it('should format a simple message', () => {
      const message = createMockMessage({
        id: 'msg-123',
        content: 'Hello world',
        author: createMockUser({
          id: 'user-456',
          username: 'TestUser',
          globalName: 'Test User',
        }),
        createdAt: new Date('2025-01-01T12:00:00Z'),
        webhookId: null,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result).toEqual({
        referenceNumber: 1,
        discordMessageId: 'msg-123',
        sourceChannelId: '444444444444444444',
        webhookId: undefined,
        discordUserId: 'user-456',
        authorUsername: 'TestUser',
        authorDisplayName: 'TestUser', // Mock uses username when displayName not explicitly set
        authorRole: 'user', // human author (no webhook, not a bot) → user
        content: 'Hello world',
        embeds: [],
        timestamp: '2025-01-01T12:00:00.000Z',
        locationContext:
          '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        attachments: undefined,
        isForwarded: undefined,
      });
    });

    it('should include webhook ID if present', () => {
      const message = createMockMessage({
        id: 'msg-123',
        content: 'Webhook message',
        webhookId: 'webhook-789',
        author: createMockUser({ username: 'WebhookUser' }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.webhookId).toBe('webhook-789');
    });

    it('strips our bot suffix from a webhook-authored referenced message', () => {
      // A webhook author's displayName IS the webhook username — without the
      // strip, replying to a character rendered from="Name · Bot" in the
      // prompt, injecting the bot's own name into a character attribution.
      const message = createMockMessage({
        author: createMockUser({ username: 'COLD · Tzurot', globalName: null }),
        webhookId: 'webhook-1',
        client: { user: { id: 'bot-id', tag: 'Tzurot#1234' } } as any,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;
      expect(result.authorDisplayName).toBe('COLD');
    });

    it('leaves a foreign webhook name without our suffix unchanged', () => {
      const message = createMockMessage({
        author: createMockUser({ username: 'Some Other Bot', globalName: null }),
        webhookId: 'webhook-2',
        client: { user: { id: 'bot-id', tag: 'Tzurot#1234' } } as any,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;
      expect(result.authorDisplayName).toBe('Some Other Bot');
    });

    it('passes the raw name through when the client user tag is unavailable', () => {
      // Degraded branch: no tag means no derivable suffix — fall back to the
      // raw name rather than guessing at a suffix shape.
      const message = createMockMessage({
        author: createMockUser({ username: 'COLD · Tzurot', globalName: null }),
        webhookId: 'webhook-1',
        client: { user: { id: 'bot-id' } } as any,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;
      expect(result.authorDisplayName).toBe('COLD · Tzurot');
    });

    it('should render a referenced member join as the join line, keeping its author', () => {
      const message = createMockMessage({
        content: '',
        type: MessageType.UserJoin,
        author: createMockUser({ id: 'joiner-1', username: 'jason_h', globalName: 'Jason' }),
        member: null,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.content).toBe('[Jason joined the server]');
      expect(result.authorUsername).toBe('jason_h');
      expect(result.discordUserId).toBe('joiner-1');
    });

    it('should describe a sticker-only referenced message instead of rendering it blank', () => {
      const stickers = new Map([['1', { name: 'partyblob', description: null }]]);
      const message = createMockMessage({
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
        stickers: stickers as any,
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.content).toBe('[Stickers: partyblob]');
    });

    it('should attach a referenced sticker so vision can describe it, not just name it', () => {
      // The name line above is only half. Without the sticker reaching
      // `attachments`, a character replying to a sticker saw what it was CALLED
      // and never what it depicted — while the same sticker sent directly was
      // described. This is the wiring, not the conversion (that is unit-tested
      // in stickerAttachments.test.ts); it fails if the call site is dropped.
      const stickers = new Map([
        [
          '99',
          {
            id: '99',
            name: 'partyblob',
            description: null,
            format: 1, // StickerFormatType.PNG
            url: 'https://cdn.discordapp.com/stickers/99.png',
          },
        ],
      ]);
      const message = createMockMessage({
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
        stickers: stickers as any,
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments).toEqual([
        expect.objectContaining({ id: '99', isSticker: true, contentType: 'image/png' }),
      ]);
    });

    it('should mark message as forwarded when flag is set', () => {
      const message = createMockMessage({
        content: 'Forwarded message',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1, true).reference;

      expect(result.isForwarded).toBe(true);
    });

    it('should presence-encode authorIsBot for bot authors', () => {
      const message = createMockMessage({
        content: 'Bot message',
        author: createMockUser({ username: 'SomeBot', bot: true }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.authorIsBot).toBe(true);
    });

    it('should omit authorIsBot for human authors', () => {
      const message = createMockMessage({
        content: 'Human message',
        author: createMockUser({ username: 'Human', bot: false }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.authorIsBot).toBeUndefined();
    });

    it('stamps authorRole="assistant" for our own bot webhook (applicationId === client id)', () => {
      // Wiring check: applicationId matching the mock's client.user.id classifies as
      // our own persona. (Mock client.user.id is 'mock-client-bot-id'.)
      const message = createMockMessage({
        applicationId: 'mock-client-bot-id',
        webhookId: 'wh-self',
        author: createMockUser({ username: 'Lilith', bot: true }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.authorRole).toBe('assistant');
    });

    it('stamps authorRole="bot" for a non-persona webhook (different applicationId)', () => {
      const message = createMockMessage({
        applicationId: 'some-other-app',
        webhookId: 'wh-other',
        author: createMockUser({ username: 'MEE6', bot: true }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.authorRole).toBe('bot');
    });

    it('should use username as displayName when displayName is null', () => {
      const message = createMockMessage({
        content: 'Test',
        author: createMockUser({ username: 'TestUser', globalName: null }),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.authorDisplayName).toBe('TestUser');
    });

    it('populates sourceChannelId from message.channelId and omits it when empty', () => {
      const withChannel = createMockMessage({
        channelId: 'source-chan-789',
        attachments: new Map() as any,
        embeds: [],
      });
      expect(formatter.buildRawReference(withChannel, 1).reference.sourceChannelId).toBe(
        'source-chan-789'
      );

      const emptyChannel = createMockMessage({
        channelId: '',
        attachments: new Map() as any,
        embeds: [],
      });
      expect(
        formatter.buildRawReference(emptyChannel, 1).reference.sourceChannelId
      ).toBeUndefined();
    });
  });

  describe('Bot footer stripping', () => {
    it('strips an inline footer from one of our own character messages', () => {
      const message = createMockMessage({
        id: 'msg-inline-footer',
        content:
          'Here is my answer.\n-# Model: [glm-5.2](<https://docs.z.ai/guides/llm/glm-5.2>) • via Z.AI Coding Plan',
        author: createMockUser({ username: 'COLD', globalName: null }),
        webhookId: 'webhook-1',
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.content).toBe('Here is my answer.');
    });

    it('ships a contentless reference when the whole message is a standalone footer', () => {
      // A standalone footer (pushed as its own message by
      // appendFooterToChunks (utils/appendFooterToChunks.ts) when it doesn't fit the
      // last chunk) strips to empty content. The reference is still present
      // and still carries the reply signal via its author metadata — this is
      // deliberate, not a hole to fill with placeholder text.
      const message = createMockMessage({
        id: 'msg-standalone-footer',
        content:
          '-# Model: [deepseek/deepseek-r1-0528:free](<https://openrouter.ai/deepseek/deepseek-r1-0528:free>) • 📍 auto',
        author: createMockUser({ username: 'COLD', globalName: null }),
        webhookId: 'webhook-1',
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.content).toBe('');
      expect(result.discordMessageId).toBe('msg-standalone-footer');
      expect(result.authorUsername).toBe('COLD');
      expect(result.authorDisplayName).toBe('COLD');
    });

    it('keeps user-typed "-#" subtext unchanged (pattern-specific, not generic "-#" removal)', () => {
      const message = createMockMessage({
        id: 'msg-human-subtext',
        content: 'Hello\n-# This is small text from user\n\nMore content',
        author: createMockUser({
          id: 'user-456',
          username: 'TestUser',
          globalName: 'Test User',
        }),
        webhookId: null,
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.content).toBe('Hello\n-# This is small text from user\n\nMore content');
    });
  });

  describe('Attachments', () => {
    it('should include attachments when present', async () => {
      const { extractAttachments } = await import('../../utils/attachmentExtractor.js');
      vi.mocked(extractAttachments).mockReturnValue([
        {
          url: 'https://example.com/image.png',
          contentType: 'image/png',
          name: 'image.png',
        },
      ]);

      const message = createMockMessage({
        content: 'Check this image',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments).toHaveLength(1);
      expect(result.attachments?.[0].url).toBe('https://example.com/image.png');
    });

    it('should combine regular attachments and embed images', async () => {
      const { extractAttachments } = await import('../../utils/attachmentExtractor.js');
      const { extractEmbedImages } = await import('../../utils/embedImageExtractor.js');

      vi.mocked(extractAttachments).mockReturnValue([
        {
          url: 'https://example.com/file.pdf',
          contentType: 'application/pdf',
          name: 'file.pdf',
        },
      ]);

      vi.mocked(extractEmbedImages).mockReturnValue([
        {
          url: 'https://example.com/embed-image.png',
          contentType: 'image/png',
        },
      ]);

      const message = createMockMessage({
        content: 'Message with attachments',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [{} as any],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments).toHaveLength(2);
      expect(result.attachments?.[0].url).toBe('https://example.com/file.pdf');
      expect(result.attachments?.[1].url).toBe('https://example.com/embed-image.png');
    });

    it('classifies a video/webm attachment on an IsVoiceMessage referenced message as a voice message', async () => {
      const { extractAttachments } = await import('../../utils/attachmentExtractor.js');
      vi.mocked(extractAttachments).mockImplementation((_attachments, context) => [
        {
          url: 'https://example.com/voice-message.ogg',
          contentType: 'video/webm',
          name: 'voice-message.ogg',
          isVoiceMessage: context?.messageIsVoice === true,
        },
      ]);

      const message = createMockMessage({
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
        flags: new MessageFlagsBitField(MessageFlags.IsVoiceMessage),
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments?.[0].isVoiceMessage).toBe(true);
    });

    it('keeps a video/webm attachment on a referenced message without IsVoiceMessage a plain file', async () => {
      const { extractAttachments } = await import('../../utils/attachmentExtractor.js');
      vi.mocked(extractAttachments).mockImplementation((_attachments, context) => [
        {
          url: 'https://example.com/voice-message.ogg',
          contentType: 'video/webm',
          name: 'voice-message.ogg',
          isVoiceMessage: context?.messageIsVoice === true,
        },
      ]);

      const message = createMockMessage({
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments?.[0].isVoiceMessage).toBe(false);
    });
  });

  describe('Embeds', () => {
    it('should parse and include embeds', async () => {
      const { EmbedParser } = await import('../../utils/EmbedParser.js');

      vi.mocked(EmbedParser.parseMessageEmbeds).mockReturnValue('Embed Title\nEmbed Description');

      const message = createMockMessage({
        content: 'Message with embeds',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [{} as any],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.embeds).toBe('Embed Title\nEmbed Description');
    });
  });

  describe('Forwarded Message Handling', () => {
    it('should extract voice attachments from forwarded message snapshots', async () => {
      // Setup forwarded message detection
      const {
        isForwardedMessage,
        hasForwardedSnapshots,
        extractForwardedAttachments,
        extractForwardedContentForPrompt,
      } = await import('../../utils/forwardedMessageUtils.js');

      vi.mocked(isForwardedMessage).mockReturnValue(true);
      vi.mocked(hasForwardedSnapshots).mockReturnValue(true);
      vi.mocked(extractForwardedContentForPrompt).mockReturnValue('Forwarded text content');
      vi.mocked(extractForwardedAttachments).mockReturnValue([
        {
          url: 'https://cdn.discord.com/voice.ogg',
          contentType: 'audio/ogg',
          name: 'voice.ogg',
          isVoiceMessage: true,
          duration: 5.5,
        },
      ]);

      const message = createMockMessage({
        id: 'forwarding-msg-999', // The forwarding message's ID
        content: '', // Forwarded messages often have empty main content
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      // Should be marked as forwarded
      expect(result.isForwarded).toBe(true);

      // Content comes from the snapshot, unenriched — the worker appends the
      // transcript itself from the raw attachment record below.
      expect(result.content).toBe('Forwarded text content');

      // Voice attachment should be in attachments
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments?.[0].isVoiceMessage).toBe(true);
    });

    it('should extract images from forwarded message snapshots', async () => {
      const {
        isForwardedMessage,
        hasForwardedSnapshots,
        extractForwardedAttachments,
        extractForwardedContentForPrompt,
      } = await import('../../utils/forwardedMessageUtils.js');

      vi.mocked(isForwardedMessage).mockReturnValue(true);
      vi.mocked(hasForwardedSnapshots).mockReturnValue(true);
      vi.mocked(extractForwardedContentForPrompt).mockReturnValue('Look at this image');
      vi.mocked(extractForwardedAttachments).mockReturnValue([
        {
          url: 'https://cdn.discord.com/forwarded-image.png',
          contentType: 'image/png',
          name: 'image.png',
        },
      ]);

      const message = createMockMessage({
        id: 'forwarding-image-msg',
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      // Should be marked as forwarded
      expect(result.isForwarded).toBe(true);

      // Should have extracted content
      expect(result.content).toBe('Look at this image');

      // Image attachment should be extracted from snapshot
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments?.[0].url).toBe('https://cdn.discord.com/forwarded-image.png');
      expect(result.attachments?.[0].contentType).toBe('image/png');
    });

    it('should fall back to regular attachment extraction when forwarded message has no snapshots', async () => {
      const { extractAttachments } = await import('../../utils/attachmentExtractor.js');
      const { extractEmbedImages } = await import('../../utils/embedImageExtractor.js');
      const {
        isForwardedMessage,
        hasForwardedSnapshots,
        extractForwardedAttachments,
        extractForwardedContentForPrompt,
      } = await import('../../utils/forwardedMessageUtils.js');

      // Forwarded but no snapshots (Discord API edge case)
      vi.mocked(isForwardedMessage).mockReturnValue(true);
      vi.mocked(hasForwardedSnapshots).mockReturnValue(false);
      vi.mocked(extractForwardedContentForPrompt).mockReturnValue('');
      vi.mocked(extractForwardedAttachments).mockReturnValue([]);

      // Regular attachment extraction fallback
      vi.mocked(extractAttachments).mockReturnValue([
        {
          url: 'https://example.com/fallback-image.jpg',
          contentType: 'image/jpeg',
          name: 'fallback.jpg',
        },
      ]);
      // Reset embed images to empty for this test
      vi.mocked(extractEmbedImages).mockReturnValue([]);

      const message = createMockMessage({
        id: 'forwarding-no-snapshots',
        content: 'Fallback content from main message',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      // Should still be marked as forwarded
      expect(result.isForwarded).toBe(true);

      // Content should come from main message
      expect(result.content).toBe('Fallback content from main message');

      // Should have fallen back to regular attachment extraction
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments?.[0].url).toBe('https://example.com/fallback-image.jpg');
    });

    it('a forwarded reference whose wrapper carries an image embed mints that image and echoes its name', async () => {
      const actualEmbedImageExtractor = await vi.importActual<
        typeof import('../../utils/embedImageExtractor.js')
      >('../../utils/embedImageExtractor.js');
      const actualEmbedParser = await vi.importActual<typeof import('../../utils/EmbedParser.js')>(
        '../../utils/EmbedParser.js'
      );
      const { extractEmbedImages } = await import('../../utils/embedImageExtractor.js');
      const { EmbedParser } = await import('../../utils/EmbedParser.js');
      vi.mocked(extractEmbedImages).mockImplementation(
        actualEmbedImageExtractor.extractEmbedImages
      );
      vi.mocked(EmbedParser.parseMessageEmbeds).mockImplementation(m =>
        actualEmbedParser.EmbedParser.parseMessageEmbeds(m)
      );

      const {
        isForwardedMessage,
        hasForwardedSnapshots,
        extractForwardedAttachments,
        extractForwardedContentForPrompt,
      } = await import('../../utils/forwardedMessageUtils.js');
      vi.mocked(isForwardedMessage).mockReturnValue(true);
      vi.mocked(hasForwardedSnapshots).mockReturnValue(true);
      vi.mocked(extractForwardedAttachments).mockReturnValue([]);
      vi.mocked(extractForwardedContentForPrompt).mockReturnValue('');

      const wrapperEmbedPayload = { image: { url: 'https://example.com/wrapper-image.png' } };
      const message = createMockMessage({
        id: 'forwarding-wrapper-embed',
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [{ ...wrapperEmbedPayload, toJSON: () => wrapperEmbedPayload } as any],
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments?.map(a => a.name)).toContain('embed-1-image.png');
      expect(result.embeds).toContain('filename="embed-1-image.png"');
      expect(extractEmbedImages).toHaveBeenCalledWith(message.embeds);
    });

    it('a forwarded reference with a snapshot image embed carries the scoped name forward-1-embed-1-image.png in its attachments', async () => {
      const actualForwardedMessageUtils = await vi.importActual<
        typeof import('../../utils/forwardedMessageUtils.js')
      >('../../utils/forwardedMessageUtils.js');
      const actualEmbedImageExtractor = await vi.importActual<
        typeof import('../../utils/embedImageExtractor.js')
      >('../../utils/embedImageExtractor.js');

      const {
        isForwardedMessage,
        hasForwardedSnapshots,
        extractForwardedAttachments,
        extractForwardedContentForPrompt,
      } = await import('../../utils/forwardedMessageUtils.js');
      const { extractEmbedImages } = await import('../../utils/embedImageExtractor.js');
      vi.mocked(isForwardedMessage).mockReturnValue(true);
      vi.mocked(hasForwardedSnapshots).mockReturnValue(true);
      vi.mocked(extractForwardedAttachments).mockImplementation(
        actualForwardedMessageUtils.extractForwardedAttachments
      );
      vi.mocked(extractForwardedContentForPrompt).mockReturnValue('Forwarded with image');
      vi.mocked(extractEmbedImages).mockImplementation(
        actualEmbedImageExtractor.extractEmbedImages
      );

      const snapshotEmbedPayload = { image: { url: 'https://example.com/snapshot-image.png' } };
      const messageSnapshots = new Collection<string, MessageSnapshot>();
      messageSnapshots.set('1', {
        content: 'Forwarded with image',
        embeds: [{ ...snapshotEmbedPayload, toJSON: () => snapshotEmbedPayload }],
        attachments: new Collection(),
        createdTimestamp: Date.now(),
      } as unknown as MessageSnapshot);

      const message = createMockMessage({
        id: 'forwarding-snapshot-embed',
        content: '',
        author: createMockUser(),
        attachments: new Map() as any,
        embeds: [],
        reference: { type: MessageReferenceType.Forward } as Message['reference'],
        messageSnapshots,
      });

      const result = formatter.buildRawReference(message, 1).reference;

      expect(result.attachments?.map(a => a.name)).toContain('forward-1-embed-1-image.png');
    });
  });
});
