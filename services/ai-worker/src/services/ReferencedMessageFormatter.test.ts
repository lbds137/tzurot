/**
 * Tests for ReferencedMessageFormatter
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ReferencedMessageFormatter } from './ReferencedMessageFormatter.js';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { type ProcessedAttachment } from './MultimodalProcessor.js';
import { enrichmentKey } from './prompt/QuoteFormatter.js';
import { runWithFakeTimers } from '../test/fakeTimers.js';
import { type ResolvedPersona } from './reference/UserReferencePatterns.js';
import { OWN_VOICE_DESCRIPTION } from './voice/ownVoiceGuard.js';
import {
  hexToArrayBuffer,
  CHROMIUM_AUDIO_WEBM_PREFIX_HEX,
} from '../test/mocks/fixtures/webmHeaders.js';

// Use vi.hoisted() to create mocks that persist across test resets
const {
  mockDescribeImage,
  mockProcessAttachments,
  mockTranscribeAudio,
  mockFormatPromptTimestamp,
  mockBatchResolveByDiscordIds,
  mockFetchAudioBuffer,
  mockLogger,
  mockChildLogger,
} = vi.hoisted(() => {
  // AttachmentProcessor binds a request-scoped child off the same mocked
  // createLogger, so `child` has to exist here for the live attachment path to
  // run at all — and the implementation is passed to vi.fn() rather than
  // configured afterwards so a mock reset restores it.
  const child = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  // The stand-in for one image's description walk. `processAttachments` is the
  // seam the live path calls; its stand-in asks this one per image and, like the
  // real function, reports a failure as `processingFailed` instead of throwing.
  const describeOne = vi.fn();
  return {
    mockDescribeImage: describeOne,
    mockProcessAttachments: vi.fn(
      async (attachments: { url: string }[], personality: unknown, _options?: unknown) =>
        Promise.all(
          attachments.map(async attachment => {
            const base = { type: 'image', originalUrl: attachment.url, metadata: attachment };
            try {
              const description = (await describeOne(attachment, personality)) as string;
              return { ...base, description };
            } catch {
              return { ...base, description: '[Image unavailable]', processingFailed: true };
            }
          })
        )
    ),
    mockTranscribeAudio: vi.fn(),
    mockFormatPromptTimestamp: vi.fn(),
    mockBatchResolveByDiscordIds: vi.fn(),
    mockFetchAudioBuffer: vi.fn(),
    mockChildLogger: child,
    mockLogger: {
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      child: vi.fn(() => child),
    },
  };
});

// Mock the MultimodalProcessor module
vi.mock('./MultimodalProcessor.js', () => ({
  processAttachments: mockProcessAttachments,
  transcribeAudio: mockTranscribeAudio,
}));

// Reached only through the image arm's import of the RAG vision helpers.
vi.mock('../redis.js', () => ({ visionDescriptionCache: {} }));

// The plain-WebM sniff's only network seam. Mocked so the live path can see
// audio-only bytes without a real download; the default rejects, which the
// sniff treats as "keep the file stub", the same outcome as before this mock.
vi.mock('./multimodal/AudioProcessor.js', () => ({
  fetchAudioBuffer: (...args: unknown[]) => mockFetchAudioBuffer(...args),
}));

vi.mock('./multimodal/visionDescriptionValidity.js', () => ({
  readValidCachedDescription: vi.fn().mockResolvedValue(null),
}));

// Persona hydration's only database seam. Mocking the resolver rather than
// Prisma keeps the formatter's stub client trivial and puts the assertions on
// the arguments that actually cross the seam (which ids, and how many calls).
vi.mock('./reference/BatchResolvers.js', () => ({
  batchResolveByDiscordIds: mockBatchResolveByDiscordIds,
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const { mockConfig } = vi.hoisted(() => ({
  mockConfig: { NODE_ENV: 'test' as string, LOG_CONTENT_PREVIEWS: false },
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return { ...actual, getConfig: () => mockConfig };
});

// Mock formatPromptTimestamp for consistent test output
vi.mock('@tzurot/common-types/utils/dateFormatting', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/dateFormatting')>(
    '@tzurot/common-types/utils/dateFormatting'
  );
  return {
    ...actual,
    formatPromptTimestamp: mockFormatPromptTimestamp,
  };
});

describe('ReferencedMessageFormatter', () => {
  let formatter: ReferencedMessageFormatter;
  let mockPersonality: LoadedPersonality;

  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig.NODE_ENV = 'test';
    mockConfig.LOG_CONTENT_PREVIEWS = false;

    // Restore default mock implementations after mockReset clears them
    mockFormatPromptTimestamp.mockReturnValue('2025-12-06 (Fri) 00:00 • just now');
    // Default: nobody resolves, so every quote renders its Discord identity —
    // the pre-hydration behaviour the rest of this file pins.
    mockBatchResolveByDiscordIds.mockResolvedValue(new Map<string, ResolvedPersona>());
    mockFetchAudioBuffer.mockReset();
    mockFetchAudioBuffer.mockRejectedValue(new Error('no network in unit tests'));

    formatter = new ReferencedMessageFormatter({} as PrismaClient);
    mockPersonality = {
      id: 'test-personality',
      name: 'TestBot',
      displayName: 'Test Bot',
      slug: 'testbot',
      ownerId: 'owner-uuid-test',
      systemPrompt: 'Test system prompt',
      model: 'test-model',
      provider: 'openrouter',
      temperature: 0.7,
      maxTokens: 2000,
      contextWindowTokens: 131072,
      characterInfo: 'Test character',
      personalityTraits: 'Test traits',
      voiceEnabled: false,
    };
  });

  describe('XML wrapper', () => {
    it('should wrap output in <contextual_references> tags', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Test content',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<contextual_references>');
      expect(result).toContain('</contextual_references>');
    });

    it('should still wrap empty references in XML tags', async () => {
      const { formatted: result } = await formatter.formatReferencedMessages([], mockPersonality);

      expect(result).toContain('<contextual_references>');
      expect(result).toContain('</contextual_references>');
    });

    it('flag-off instruction names <chat_log>; flag-on names "earlier in the conversation" (PR 2.3, D5b)', async () => {
      const { formatted: offResult } = await formatter.formatReferencedMessages(
        [],
        mockPersonality,
        false,
        undefined,
        { realMessagesEnabled: false }
      );
      expect(offResult).toContain('appears in <chat_log>');
      expect(offResult).not.toContain('appears earlier in the conversation');

      const { formatted: onResult } = await formatter.formatReferencedMessages(
        [],
        mockPersonality,
        false,
        undefined,
        { realMessagesEnabled: true }
      );
      expect(onResult).toContain('appears earlier in the conversation');
      expect(onResult).not.toContain('appears in <chat_log>');
    });

    it('should have properly closed XML tags', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'First message',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
        {
          referenceNumber: 2,
          discordMessageId: 'msg-456',
          discordUserId: 'user-456',
          authorUsername: 'user2',
          authorDisplayName: 'User Two',
          content: 'Second message',
          embeds: '',
          timestamp: '2025-12-06T00:01:00Z',
          locationContext: 'Test Guild > #random',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // Count opening and closing tags
      const openTags = (result.match(/<contextual_references>/g) || []).length;
      const closeTags = (result.match(/<\/contextual_references>/g) || []).length;
      expect(openTags).toBe(1);
      expect(closeTags).toBe(1);

      // Each reference should have opening and closing tags
      const refOpenTags = (result.match(/<quote number="/g) || []).length;
      const refCloseTags = (result.match(/<\/quote>/g) || []).length;
      expect(refOpenTags).toBe(2);
      expect(refCloseTags).toBe(2);
    });

    it('should place content inside XML tags', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Unique test content XYZ123',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // Content should be between the XML tags
      const openTagIndex = result.indexOf('<contextual_references>');
      const closeTagIndex = result.indexOf('</contextual_references>');
      const contentIndex = result.indexOf('Unique test content XYZ123');

      expect(contentIndex).toBeGreaterThan(openTagIndex);
      expect(contentIndex).toBeLessThan(closeTagIndex);
    });

    it('should include relative time delta in timestamp using XML attributes', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Test content',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // One timestamp format across every quote path: the t attribute, built by
      // the same helper <message> uses in <chat_log>. The live paths used to
      // render a <time absolute relative/> child instead, so the same quote
      // carried its timestamp two different ways depending on its source.
      expect(result).toContain('t="2025-12-06 (Fri) 00:00 • just now"');
      expect(result).not.toContain('<time');
    });
  });

  describe('formatReferencedMessages', () => {
    it('should format a simple text message in XML', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Hello world!',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );
      expect(result).toContain('</quote>');
      // Location is now pre-formatted XML from bot-client (DRY with current message context)
      expect(result).toContain('<location type="guild">');
      expect(result).toContain('<server name="Test Guild"/>');
      expect(result).toContain('<channel name="general" type="text"/>');
      // Time now includes both absolute date and relative time (mocked)
      expect(result).toContain('t="2025-12-06 (Fri) 00:00 • just now"');
      expect(result).toContain('<content>Hello world!</content>');
    });

    it('should format message with embeds', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Check this out',
          embeds: 'Title: Cool Embed\nDescription: Embed content',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<content>Check this out</content>');
      expect(result).toContain('<embeds>');
      expect(result).toContain('Title: Cool Embed');
      expect(result).toContain('Embed content');
    });

    it('should handle message with no content', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: '',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );
      // Empty content should not generate <content> tag
      expect(result).not.toContain('<content>');
    });

    it('should format multiple references', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'First message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
        {
          referenceNumber: 2,
          discordMessageId: 'msg-456',
          discordUserId: 'user-456',
          authorUsername: 'user2',
          authorDisplayName: 'User Two',
          content: 'Second message',
          embeds: '',
          timestamp: '2025-11-04T00:01:00Z',
          locationContext: 'Test Guild > #random',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<quote number="1" from="User One" username="user1" role="user"');
      expect(result).toContain('First message');

      expect(result).toContain('<quote number="2" from="User Two" username="user2" role="user"');
      expect(result).toContain('Second message');
    });

    it('renders role="assistant" on a non-deduped quote from the responding persona', async () => {
      // The stamp says "one of our personas"; the render resolves WHICH — the
      // responding persona's own line keeps role="assistant".
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-bot-1',
          discordUserId: 'bot-user-id',
          authorUsername: 'Test Bot',
          authorDisplayName: 'Test Bot',
          content: 'Something I said earlier',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          authorRole: 'assistant',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<quote number="1" from="Test Bot" role="assistant"');
      expect(result).toContain('<content>Something I said earlier</content>');
    });

    it('demotes a stamped-assistant quote from a SIBLING persona to role="character"', async () => {
      // The bot-client stamp says "one of our personas" (applicationId match) — it
      // can't know which persona responds. A sibling's quote must not render as
      // the responding persona's own line.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-sibling-1',
          discordUserId: 'bot-user-id',
          authorUsername: 'Ha-Shem',
          authorDisplayName: 'Ha-Shem',
          content: 'A sibling persona said this',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext: '',
          authorRole: 'assistant',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        undefined,
        // Demotion requires positive sibling evidence — the caller threads the
        // personalities seen in history (ConversationInputProcessor does this).
        { allPersonalityNames: new Set(['Ha-Shem', 'Test Bot']) }
      );

      expect(result).toContain('<quote number="1" from="Ha-Shem" role="character"');
      // The legend text mentions role="assistant"; assert on the quote attribute shape.
      expect(result).not.toContain('from="Ha-Shem" username="Ha-Shem" role="assistant"');
    });

    it('renders authorRole="bot" on a non-deduped quote (non-persona automation)', async () => {
      // A non-persona bot/webhook (e.g. MEE6, an unrecognized proxy) reads as
      // role="bot": not us, not the human the user is addressing.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-bot-2',
          discordUserId: 'other-bot-id',
          authorUsername: 'SomeBot',
          authorDisplayName: 'SomeBot',
          content: 'an automated message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          authorRole: 'bot',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<quote number="1" from="SomeBot" role="bot"');
    });

    it('falls back to role="user" when authorRole is absent and the author is not a persona', async () => {
      // Pre-classifier / deploy-window references carry no authorRole. The name-match
      // fallback resolves a non-persona author to user — a missing signal never
      // mislabels a human as our own line.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-legacy',
          discordUserId: 'user-x',
          authorUsername: 'someone',
          authorDisplayName: 'Someone',
          content: 'legacy message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<quote number="1" from="Someone" username="someone" role="user"');
    });

    it('falls back to role="assistant" when authorRole is absent but the author matches the active personality', async () => {
      // Deploy-window safety: an old bot-client (pre-classifier) can send a live ref
      // with no authorRole. Without the name-match fallback, our own personality's
      // reply-target would read as role="user" until both services finish deploying,
      // re-opening the self-reply confusion the classifier prevents. mockPersonality's
      // displayName is 'Test Bot', so a 'Test Bot'-authored ref resolves to assistant.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-self',
          discordUserId: 'bot-x',
          authorUsername: 'test-bot',
          authorDisplayName: 'Test Bot',
          content: 'our own earlier line',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('role="assistant"');
    });
  });

  /**
   * Live persona hydration — the identity seam.
   *
   * Before this, a live quote rendered the Discord display name with no
   * `from_id`, while <chat_log> and stored quotes rendered the persona name
   * WITH one: the same person named two ways inside one prompt, and only one of
   * the names bound to a `<participants>` id. The assertions below run across
   * the resolver seam (which ids it is called with, how many times) rather than
   * only on the rendered string, because a batch that silently degrades to
   * per-reference queries renders identically.
   */
  describe('persona hydration (live path)', () => {
    function resolved(personaId: string, personaName: string): ResolvedPersona {
      return { personaId, personaName, preferredName: null, pronouns: null, content: '' };
    }

    function makeRef(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: 'msg-1',
        discordUserId: 'discord-1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'quoted text',
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext: '',
        ...overrides,
      };
    }

    it('resolves the whole batch in ONE call, with the author ids deduplicated', async () => {
      await formatter.formatReferencedMessages(
        [
          makeRef({ referenceNumber: 1, discordUserId: 'discord-1' }),
          // Same author as #1 — one id, not two.
          makeRef({ referenceNumber: 2, discordUserId: 'discord-1' }),
          makeRef({ referenceNumber: 3, discordUserId: 'discord-2' }),
        ],
        mockPersonality
      );

      expect(mockBatchResolveByDiscordIds).toHaveBeenCalledTimes(1);
      expect(mockBatchResolveByDiscordIds).toHaveBeenCalledWith(expect.anything(), [
        'discord-1',
        'discord-2',
      ]);
    });

    it('skips the query entirely when no reference carries an author id', async () => {
      // The resolver short-circuits on an empty array anyway; passing it an
      // empty list keeps the intent visible at this seam.
      await formatter.formatReferencedMessages([makeRef({ discordUserId: '' })], mockPersonality);

      expect(mockBatchResolveByDiscordIds).toHaveBeenCalledWith(expect.anything(), []);
    });

    it.each([
      ['a full reference', false],
      ['a DEDUPED reference', true],
    ])('renders the persona name and from_id on %s', async (_label, isDeduplicated) => {
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-1', 'Vladlena')]])
      );

      const { formatted } = await formatter.formatReferencedMessages(
        [makeRef({ isDeduplicated: isDeduplicated ? true : undefined })],
        mockPersonality
      );

      expect(formatted).toContain(
        '<quote number="1" from="Vladlena" from_id="persona-uuid-1" username="testuser" role="user"'
      );
      // The Discord display name is fully replaced, not appended.
      expect(formatted).not.toContain('from="Test User"');
    });

    it('falls back to the Discord display name, and emits no from_id, on a resolver miss', async () => {
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['someone-else', resolved('persona-uuid-9', 'Not This Person')]])
      );

      const { formatted } = await formatter.formatReferencedMessages([makeRef()], mockPersonality);

      expect(formatted).toContain('<quote number="1" from="Test User" username="testuser"');
      expect(formatted).not.toContain('from_id=');
      expect(formatted).not.toContain('Not This Person');
    });

    it('keeps username when the persona name differs from it, and drops it when they match', async () => {
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-1', 'Vladlena')]])
      );
      const differs = await formatter.formatReferencedMessages([makeRef()], mockPersonality);
      expect(differs.formatted).toContain(
        'from="Vladlena" from_id="persona-uuid-1" username="testuser"'
      );

      // Hydration can make `from` equal the username, which is exactly the
      // duplicated-token case informativeUsername exists to suppress.
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-1', 'testuser')]])
      );
      const matches = await formatter.formatReferencedMessages([makeRef()], mockPersonality);
      expect(matches.formatted).toContain('from="testuser" from_id="persona-uuid-1" role="user"');
      expect(matches.formatted).not.toContain('username=');
    });

    it('binds a sibling character quote to its personality id, not a persona id', async () => {
      // A persona DOES resolve for the author id here, so the assertion
      // discriminates between the two id spaces rather than between an id and
      // nothing.
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-1', 'Vladlena')]])
      );

      const { formatted } = await formatter.formatReferencedMessages(
        [makeRef({ authorRole: 'assistant', authorPersonalityId: 'sibling-personality' })],
        mockPersonality
      );

      expect(formatted).toContain('from_id="sibling-personality"');
      expect(formatted).toContain('role="character"');
      expect(formatted).not.toContain('persona-uuid-1');
    });

    it('reads the responder own quoted line as assistant, by id rather than by name', async () => {
      const { formatted } = await formatter.formatReferencedMessages(
        [
          makeRef({
            authorRole: 'assistant',
            authorPersonalityId: 'test-personality',
            // A display name matching NOTHING, so only the id can produce
            // `assistant` — the name path would demote or misread it.
            authorDisplayName: 'Renamed Since',
          }),
        ],
        mockPersonality
      );

      expect(formatted).toContain('role="assistant"');
      expect(formatted).not.toContain('from_id=');
    });

    it('derives the role from the DISCORD name, not the hydrated persona name', async () => {
      // Both directions of the substitution that would break role derivation if
      // the hydrated name were fed to it. deriveRefRole matches against the
      // responding personality's displayName ('Test Bot'), which is Discord
      // vocabulary — a persona name is a different namespace entirely.
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-1', 'Vladlena')]])
      );
      const ownLine = await formatter.formatReferencedMessages(
        // No authorRole stamp → the name-match fallback runs. The Discord name
        // matches the personality, so this is still our own line.
        [makeRef({ authorUsername: 'test-bot', authorDisplayName: 'Test Bot' })],
        mockPersonality
      );
      // No `from_id`: the two-id-space rule emits a persona id only under
      // role="user" (see referenceFromId). The `from` name is still hydrated —
      // that half is what this test is about.
      expect(ownLine.formatted).toContain(
        '<quote number="1" from="Vladlena" username="test-bot" role="assistant"'
      );

      // ...and the converse: a human whose PERSONA name happens to match the
      // personality must not be promoted to assistant by hydration.
      mockBatchResolveByDiscordIds.mockResolvedValue(
        new Map([['discord-1', resolved('persona-uuid-2', 'Test Bot')]])
      );
      const human = await formatter.formatReferencedMessages(
        [makeRef({ authorUsername: 'someone', authorDisplayName: 'Someone' })],
        mockPersonality
      );
      expect(human.formatted).toContain(
        '<quote number="1" from="Test Bot" from_id="persona-uuid-2" username="someone" role="user"'
      );
    });
  });

  describe('Formatted referenced messages logging', () => {
    const distinctiveQuoteContent = 'a distinctive quoted passage for the log-preview pin';

    function makeRef(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: 'msg-1',
        discordUserId: 'discord-1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: distinctiveQuoteContent,
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext: '',
        ...overrides,
      };
    }

    function formattedReferencesLogFields(): Record<string, unknown> {
      const call = mockLogger.info.mock.calls.find(
        call => call[1] === '[ReferencedMessageFormatter] Formatted referenced messages for prompt'
      );
      expect(call).toBeDefined();
      return call?.[0] as Record<string, unknown>;
    }

    it('omits the preview by default, keeping the always-on totalLength', async () => {
      await formatter.formatReferencedMessages([makeRef()], mockPersonality);

      const fields = formattedReferencesLogFields();
      expect(fields.preview).toBeUndefined();
      expect(fields.totalLength).toEqual(expect.any(Number));
      expect(JSON.stringify(mockLogger.info.mock.calls)).not.toContain(distinctiveQuoteContent);
    });

    it('includes the preview when content previews are enabled', async () => {
      mockConfig.NODE_ENV = 'development';
      mockConfig.LOG_CONTENT_PREVIEWS = true;

      await formatter.formatReferencedMessages([makeRef()], mockPersonality);

      const fields = formattedReferencesLogFields();
      expect(fields.preview).toContain(distinctiveQuoteContent);
    });

    it('omits the preview for empty formatted text even with previews enabled', async () => {
      mockConfig.NODE_ENV = 'development';
      mockConfig.LOG_CONTENT_PREVIEWS = true;

      // No references means no rendered elements, so the joined formatted text
      // is the empty string — the field must vanish rather than log as `''`.
      await formatter.formatReferencedMessages([], mockPersonality);

      const fields = formattedReferencesLogFields();
      expect(fields.preview).toBeUndefined();
      expect(fields.totalLength).toBe(0);
    });
  });

  describe('Deduplicated stubs', () => {
    it('should format deduped stubs as lightweight quotes with reply-target note', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'deduped-123',
          discordUserId: 'user-123',
          authorUsername: 'alice123',
          authorDisplayName: 'Alice',
          content: 'Some truncated content...',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('<quote number="1" from="Alice" username="alice123" role="user"');
      expect(result).toContain('[Referenced message — full text in the chat log]');
      expect(result).toContain('Some truncated content...');
      expect(result).toContain('</quote>');
    });

    it('includes a <contextual_references> instruction on how to read quotes', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'm',
          discordUserId: 'u',
          authorUsername: 'a',
          authorDisplayName: 'A',
          content: 'hi',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
        },
      ];
      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );
      expect(result).toContain('<instruction>');
      // Assert all four role clauses — a future edit dropping one would otherwise
      // pass undetected since the assistant clause's substring stays present.
      expect(result).toContain('role="assistant" is one of your own earlier lines');
      expect(result).toContain('role="user" is a person');
      expect(result).toContain('role="character" is a different AI character');
      expect(result).toContain('role="bot" is a non-character bot or automated webhook');
    });

    it('renders role="assistant" on a deduped reply-target from the responding persona', async () => {
      // Deduped stub of the responding persona's own line: role="assistant", marker-only.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'm',
          discordUserId: 'u',
          authorUsername: 'Test Bot',
          authorDisplayName: 'Test Bot',
          authorRole: 'assistant',
          content: '',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        },
      ];
      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );
      expect(result).toContain('<quote number="1" from="Test Bot" role="assistant"');
      expect(result).toContain('[Referenced message — full text in the chat log]');
    });

    it('renders the text preview on a deduped assistant stub, same as every other role', async () => {
      // A contentless assistant stub names nothing the model can resolve; the
      // continuation risk is blocked in the prompt (OUTPUT_CONSTRAINTS plus the
      // <contextual_references> instruction) rather than by withholding text.
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'm',
          discordUserId: 'u',
          authorUsername: 'Test Bot',
          authorDisplayName: 'Test Bot',
          authorRole: 'assistant',
          content: 'my earlier line',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        },
      ];
      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );
      expect(result).toContain('<quote number="1" from="Test Bot" role="assistant"');
      expect(result).toContain('[Referenced message — full text in the chat log]');
      expect(result).toContain('my earlier line');
    });

    it('renders authorRole="bot" on a deduped third-party reply-target', async () => {
      // A deduped stub from a non-persona bot/webhook reads as role="bot".
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'm',
          discordUserId: 'u',
          authorUsername: 'SomeBot',
          authorDisplayName: 'SomeBot',
          authorRole: 'bot',
          content: 'automated text',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        },
      ];
      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );
      expect(result).toContain('<quote number="1" from="SomeBot" role="bot"');
    });

    it('should not process attachments for deduped stubs', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'deduped-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Has attachments',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
          attachments: [
            {
              url: 'https://example.com/image.png',
              contentType: 'image/png',
              name: 'image.png',
              size: 1000,
            },
          ],
        },
      ];

      await formatter.formatReferencedMessages(references, mockPersonality);

      // Should NOT call vision or transcription APIs
      expect(mockDescribeImage).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('should include timestamp for deduped stubs', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'deduped-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Stub content',
          embeds: '',
          timestamp: '2025-12-06T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain('t="2025-12-06 (Fri) 00:00 • just now"');
    });
  });

  describe('Image attachment processing', () => {
    it('should process image attachments in parallel', async () => {
      // Prove concurrency directly rather than via wall-clock timing: count how many
      // describeImage callbacks overlap. Attachment processing dispatches via
      // Promise.allSettled, so all three enter before any resolves (peak overlap = 3);
      // sequential processing would never exceed 1. Deterministic — no real delays to flake.
      let inFlight = 0;
      let maxInFlight = 0;
      // Use hoisted mock directly (mockDescribeImage from vi.hoisted())
      mockDescribeImage.mockImplementation(async (attachment: { name: string }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve(); // suspend so concurrently-dispatched callbacks overlap
        inFlight--;
        return `Description of ${attachment.name}`;
      });

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Check these images',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image1.png',
              contentType: 'image/png',
              name: 'image1.png',
              size: 1000,
            },
            {
              url: 'https://example.com/image2.png',
              contentType: 'image/png',
              name: 'image2.png',
              size: 2000,
            },
            {
              url: 'https://example.com/image3.png',
              contentType: 'image/png',
              name: 'image3.png',
              size: 3000,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // Verify all images were processed
      expect(mockDescribeImage).toHaveBeenCalledTimes(3);
      expect(result).toContain(
        '<image filename="image1.png" type="image/png">Description of image1.png</image>'
      );
      expect(result).toContain(
        '<image filename="image2.png" type="image/png">Description of image2.png</image>'
      );
      expect(result).toContain(
        '<image filename="image3.png" type="image/png">Description of image3.png</image>'
      );

      // All three describeImage callbacks were in-flight simultaneously → parallel processing.
      expect(maxInFlight).toBe(3);
    });

    it('should handle image processing failures gracefully', async () => {
      // Use hoisted mock directly
      mockDescribeImage.mockRejectedValue(new Error('Vision model failed'));

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Image',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/broken.png',
              contentType: 'image/png',
              name: 'broken.png',
              size: 1000,
            },
          ],
        },
      ];

      const { formatted: result } = await runWithFakeTimers(() =>
        formatter.formatReferencedMessages(references, mockPersonality)
      );

      expect(result).toContain(
        '<image filename="broken.png" type="image/png" status="undescribed"/>'
      );
    });

    it('should handle mixed success and failure in parallel processing', async () => {
      // Use URL-based implementation to avoid mockOnce timing issues with parallel calls
      mockDescribeImage.mockImplementation(
        async (attachment: { url: string; name: string }): Promise<string> => {
          if (attachment.url.includes('image1')) {
            return 'Description of image1';
          }
          if (attachment.url.includes('image2')) {
            throw new Error('Failed');
          }
          if (attachment.url.includes('image3')) {
            return 'Description of image3';
          }
          return 'Unknown';
        }
      );

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Images',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image1.png',
              contentType: 'image/png',
              name: 'image1.png',
              size: 1000,
            },
            {
              url: 'https://example.com/image2.png',
              contentType: 'image/png',
              name: 'image2.png',
              size: 2000,
            },
            {
              url: 'https://example.com/image3.png',
              contentType: 'image/png',
              name: 'image3.png',
              size: 3000,
            },
          ],
        },
      ];

      const { formatted: result } = await runWithFakeTimers(() =>
        formatter.formatReferencedMessages(references, mockPersonality)
      );

      expect(result).toContain(
        '<image filename="image1.png" type="image/png">Description of image1</image>'
      );
      expect(result).toContain(
        '<image filename="image2.png" type="image/png" status="undescribed"/>'
      );
      expect(result).toContain(
        '<image filename="image3.png" type="image/png">Description of image3</image>'
      );
    });

    it('renders source="link-preview" for an embed-preview image on the full live path', async () => {
      mockDescribeImage.mockResolvedValue('a still from the video');

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'look at this link',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/embed-1-image.png',
              contentType: 'image/png',
              name: 'embed-1-image.png',
              size: 1000,
              isEmbedPreview: true,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<image filename="embed-1-image.png" type="image/png" source="link-preview">a still from the video</image>'
      );
    });

    it('renders spoiler="true" for a spoilered plain image on the full live path', async () => {
      mockDescribeImage.mockResolvedValue('a cat');

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'look at this',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/SPOILER_cat.png',
              contentType: 'image/png',
              name: 'SPOILER_cat.png',
              size: 1000,
              isSpoiler: true,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<image filename="SPOILER_cat.png" type="image/png" spoiler="true">a cat</image>'
      );
    });
  });

  describe('Voice message processing', () => {
    it('renders source="shared-file" for an audio-only plain WebM on the full live path', async () => {
      // A plain video/webm with no voice flag is sniffed: audio-only bytes route
      // it to STT, and the rendered <voice> must carry the shared-file provenance
      // that the persona-voice redaction and the constraint both key on.
      mockFetchAudioBuffer.mockResolvedValueOnce(hexToArrayBuffer(CHROMIUM_AUDIO_WEBM_PREFIX_HEX));
      mockTranscribeAudio.mockResolvedValueOnce({
        text: 'uploaded audio words',
        actualProvider: 'voice-engine',
      });

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: '',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/clip.webm',
              contentType: 'video/webm',
              name: 'clip.webm',
              size: 4000,
            },
          ],
        },
      ];

      const { formatted } = await formatter.formatReferencedMessages(references, mockPersonality);

      expect(mockFetchAudioBuffer).toHaveBeenCalledWith('https://example.com/clip.webm');
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
      expect(formatted).toContain(
        '<voice filename="clip.webm" type="video/webm" source="shared-file">uploaded audio words</voice>'
      );
    });

    it('should transcribe voice messages in parallel', async () => {
      // Prove concurrency directly rather than via wall-clock timing: count overlapping
      // transcribe callbacks. Both voice messages dispatch via Promise.allSettled, so peak
      // overlap = 2; sequential would never exceed 1. Deterministic — no real delays.
      let inFlight = 0;
      let maxInFlight = 0;
      // Use hoisted mock directly
      mockTranscribeAudio.mockImplementation(async (attachment: { duration: number }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve(); // suspend so concurrently-dispatched callbacks overlap
        inFlight--;
        return {
          text: `Transcription of voice ${attachment.duration}s`,
          actualProvider: 'voice-engine',
        };
      });

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: '',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/voice1.ogg',
              contentType: 'audio/ogg',
              name: 'voice1.ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 5,
            },
            {
              url: 'https://example.com/voice2.ogg',
              contentType: 'audio/ogg',
              name: 'voice2.ogg',
              size: 10000,
              isVoiceMessage: true,
              duration: 10,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(mockTranscribeAudio).toHaveBeenCalledTimes(2);
      expect(result).toContain(
        '<voice filename="voice1.ogg" type="audio/ogg" duration="5s">Transcription of voice 5s</voice>'
      );
      expect(result).toContain(
        '<voice filename="voice2.ogg" type="audio/ogg" duration="10s">Transcription of voice 10s</voice>'
      );

      // Both transcribe callbacks were in-flight simultaneously → parallel processing.
      expect(maxInFlight).toBe(2);
    });

    it('should handle voice transcription failures gracefully', async () => {
      // Use hoisted mock directly
      mockTranscribeAudio.mockRejectedValue(new Error('STT failed'));

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: '',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/voice.ogg',
              contentType: 'audio/ogg',
              name: 'voice.ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 5,
            },
          ],
        },
      ];

      const { formatted: result } = await runWithFakeTimers(() =>
        formatter.formatReferencedMessages(references, mockPersonality)
      );

      expect(result).toContain(
        '<voice filename="voice.ogg" type="audio/ogg" duration="5s" status="untranscribed"/>'
      );
    });
  });

  describe('Mixed attachment types', () => {
    it('should handle images, voice messages, and files together in parallel', async () => {
      // Use hoisted mocks directly
      mockDescribeImage.mockResolvedValue('Image description');
      mockTranscribeAudio.mockResolvedValue({
        text: 'Voice transcription',
        actualProvider: 'voice-engine',
      });

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Mixed attachments',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image.png',
              contentType: 'image/png',
              name: 'photo.png',
              size: 1000,
            },
            {
              url: 'https://example.com/voice.ogg',
              contentType: 'audio/ogg',
              name: 'voice.ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 5,
            },
            {
              url: 'https://example.com/document.pdf',
              contentType: 'application/pdf',
              name: 'document.pdf',
              size: 50000,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<image filename="photo.png" type="image/png">Image description</image>'
      );
      expect(result).toContain(
        '<voice filename="voice.ogg" type="audio/ogg" duration="5s">Voice transcription</voice>'
      );
      expect(result).toContain('<file filename="document.pdf" type="application/pdf"/>');

      // Both async processors should have been called
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
      expect(mockTranscribeAudio).toHaveBeenCalledTimes(1);
    });

    it('should handle non-voice audio files as regular files', async () => {
      // Uses hoisted mockTranscribeAudio - no setup needed, just verify it's not called

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Audio file',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/music.mp3',
              contentType: 'audio/mp3',
              name: 'music.mp3',
              size: 5000000,
              isVoiceMessage: false,
            },
          ],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // Should NOT transcribe non-voice messages
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
      expect(result).toContain('<file filename="music.mp3" type="audio/mp3"/>');
    });
  });

  describe('Empty and edge cases', () => {
    it('should handle empty references array', async () => {
      const { formatted: result } = await formatter.formatReferencedMessages([], mockPersonality);

      // Empty array still gets wrapped in XML tags
      expect(result).toContain('<contextual_references>');
      expect(result).toContain('</contextual_references>');
    });

    it('should handle reference with no attachments', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Just text',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [],
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );
      expect(result).toContain('Just text');
      expect(result).not.toContain('<attachments>');
    });

    it('should handle reference with undefined attachments', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Just text',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );
      expect(result).toContain('Just text');
      expect(result).not.toContain('<attachments>');
    });

    it('should format forwarded messages with forwarded attribute', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'forwarded-123',
          discordUserId: 'unknown',
          authorUsername: 'Unknown User',
          authorDisplayName: 'Unknown User',
          content: 'This is a forwarded message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext: 'Test Guild > #general (forwarded message)',
          isForwarded: true,
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // A forwarded reference is now rendered by the SAME renderer as any
      // other, with forwarding as a field on it. It therefore keeps its
      // reference number, role and location, all of which the old
      // forwarded-only wrapper dropped — and `from` is the author the
      // reference actually carries ('Unknown User', because Discord strips
      // author identity from message snapshots) rather than a literal the
      // wrapper hardcoded because it had nothing to render.
      expect(result).toContain('<quote number="1" type="forward" from="Unknown User" role="user"');
      expect(result).not.toContain('forwarded="true"');
      expect(result).toContain('<content>This is a forwarded message</content>');
      expect(result).toContain('(forwarded message)');
    });

    it('should format regular (non-forwarded) messages without forwarded attribute', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'regular-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'This is a regular message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          isForwarded: false,
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // Should NOT have forwarded attribute
      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );
      expect(result).not.toContain('forwarded="true"');
      expect(result).not.toContain('type="forward"');
    });

    it('should handle mixed forwarded and regular references', async () => {
      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'regular-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Regular message',
          embeds: '',
          timestamp: '2025-11-04T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        },
        {
          referenceNumber: 2,
          discordMessageId: 'forwarded-123',
          discordUserId: 'unknown',
          authorUsername: 'Unknown User',
          authorDisplayName: 'Unknown User',
          content: 'Forwarded message',
          embeds: '',
          timestamp: '2025-11-04T00:01:00Z',
          locationContext: 'Test Guild > #general (forwarded message)',
          isForwarded: true,
        },
      ];

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality
      );

      // First reference - regular
      expect(result).toContain(
        '<quote number="1" from="Test User" username="testuser" role="user"'
      );

      // Second reference - forwarded, and now numbered like every other quote
      expect(result).toContain('<quote number="2" type="forward" from="Unknown User" role="user"');
      expect(result).toContain('<content>Forwarded message</content>');
    });
  });

  describe('preprocessed attachments', () => {
    it('should use preprocessed image descriptions instead of calling vision API', async () => {
      // Uses hoisted mockDescribeImage - verify it's NOT called when preprocessed data exists

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Check this image',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image.png',
              contentType: 'image/png',
              name: 'photo.png',
              size: 1000,
            },
          ],
        },
      ];

      // Provide preprocessed data
      const preprocessedAttachments = {
        1: [
          {
            type: AttachmentType.Image,
            description: 'Preprocessed: A beautiful landscape',
            originalUrl: 'https://example.com/image.png',
            metadata: {
              url: 'https://example.com/image.png',
              name: 'photo.png',
              contentType: 'image/png',
              size: 1000,
            },
          },
        ],
      };

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false, // isGuestMode
        preprocessedAttachments
      );

      // Should use preprocessed description
      expect(result).toContain(
        '<image filename="photo.png" type="image/png">Preprocessed: A beautiful landscape</image>'
      );

      // Should NOT call vision API
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('should use preprocessed voice transcriptions instead of calling STT API', async () => {
      // Uses hoisted mockTranscribeAudio - verify it's NOT called when preprocessed data exists

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Listen to this',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/voice.ogg',
              contentType: 'audio/ogg',
              name: 'voice.ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 10,
            },
          ],
        },
      ];

      // Provide preprocessed transcription
      const preprocessedAttachments = {
        1: [
          {
            type: AttachmentType.Audio,
            description: 'Preprocessed: Hello, this is a test message',
            originalUrl: 'https://example.com/voice.ogg',
            metadata: {
              url: 'https://example.com/voice.ogg',
              name: 'voice.ogg',
              contentType: 'audio/ogg',
              size: 5000,
              isVoiceMessage: true,
              duration: 10,
            },
          },
        ],
      };

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        preprocessedAttachments
      );

      // Should use preprocessed transcription
      expect(result).toContain(
        '<voice filename="voice.ogg" type="audio/ogg" duration="10s">Preprocessed: Hello, this is a test message</voice>'
      );

      // Should NOT call STT API
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('should fall back to inline processing when no preprocessed data exists', async () => {
      // Use hoisted mock directly
      mockDescribeImage.mockResolvedValue('Inline processed description');

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Check this',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image.png',
              contentType: 'image/png',
              name: 'photo.png',
              size: 1000,
            },
          ],
        },
      ];

      // No preprocessed data provided (undefined)
      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        undefined
      );

      // Should fall back to inline processing
      expect(result).toContain(
        '<image filename="photo.png" type="image/png">Inline processed description</image>'
      );
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    });

    it('should fall back when preprocessed data has wrong URL', async () => {
      // Use hoisted mock directly
      mockDescribeImage.mockResolvedValue('Inline fallback description');

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Check this',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/actual-image.png',
              contentType: 'image/png',
              name: 'photo.png',
              size: 1000,
            },
          ],
        },
      ];

      // Preprocessed data has different URL
      const preprocessedAttachments = {
        1: [
          {
            type: AttachmentType.Image,
            description: 'Different image description',
            originalUrl: 'https://example.com/different-image.png', // Different URL!
            metadata: {
              url: 'https://example.com/different-image.png',
              name: 'other.png',
              contentType: 'image/png',
              size: 2000,
            },
          },
        ],
      };

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        preprocessedAttachments
      );

      // Should fall back since URL doesn't match
      expect(result).toContain(
        '<image filename="photo.png" type="image/png">Inline fallback description</image>'
      );
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    });

    it('should handle multiple referenced messages with separate preprocessed data', async () => {
      // Uses hoisted mockDescribeImage - verify it's NOT called when preprocessed data exists

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-1',
          discordUserId: 'user-1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'First image',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image1.png',
              contentType: 'image/png',
              name: 'image1.png',
              size: 1000,
            },
          ],
        },
        {
          referenceNumber: 2,
          discordMessageId: 'msg-2',
          discordUserId: 'user-2',
          authorUsername: 'user2',
          authorDisplayName: 'User Two',
          content: 'Second image',
          embeds: '',
          timestamp: '2025-11-30T00:01:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image2.png',
              contentType: 'image/png',
              name: 'image2.png',
              size: 2000,
            },
          ],
        },
      ];

      // Each referenced message has its own preprocessed data
      const preprocessedAttachments = {
        1: [
          {
            type: AttachmentType.Image,
            description: 'Description for reference 1',
            originalUrl: 'https://example.com/image1.png',
            metadata: {
              url: 'https://example.com/image1.png',
              name: 'image1.png',
              contentType: 'image/png',
              size: 1000,
            },
          },
        ],
        2: [
          {
            type: AttachmentType.Image,
            description: 'Description for reference 2',
            originalUrl: 'https://example.com/image2.png',
            metadata: {
              url: 'https://example.com/image2.png',
              name: 'image2.png',
              contentType: 'image/png',
              size: 2000,
            },
          },
        ],
      };

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        preprocessedAttachments
      );

      // Both should use their respective preprocessed descriptions
      expect(result).toContain(
        '<image filename="image1.png" type="image/png">Description for reference 1</image>'
      );
      expect(result).toContain(
        '<image filename="image2.png" type="image/png">Description for reference 2</image>'
      );

      // No inline API calls
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('should skip preprocessed data with empty description', async () => {
      // Use hoisted mock directly
      mockDescribeImage.mockResolvedValue('Inline description');

      const references: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg-123',
          discordUserId: 'user-123',
          authorUsername: 'testuser',
          authorDisplayName: 'Test User',
          content: 'Image',
          embeds: '',
          timestamp: '2025-11-30T00:00:00Z',
          locationContext:
            '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
          attachments: [
            {
              url: 'https://example.com/image.png',
              contentType: 'image/png',
              name: 'photo.png',
              size: 1000,
            },
          ],
        },
      ];

      // Preprocessed data has empty description
      const preprocessedAttachments = {
        1: [
          {
            type: AttachmentType.Image,
            description: '', // Empty!
            originalUrl: 'https://example.com/image.png',
            metadata: {
              url: 'https://example.com/image.png',
              name: 'photo.png',
              contentType: 'image/png',
              size: 1000,
            },
          },
        ],
      };

      const { formatted: result } = await formatter.formatReferencedMessages(
        references,
        mockPersonality,
        false,
        preprocessedAttachments
      );

      // Should fall back to inline processing since description is empty
      expect(result).toContain(
        '<image filename="photo.png" type="image/png">Inline description</image>'
      );
      expect(mockDescribeImage).toHaveBeenCalledTimes(1);
    });
  });

  describe('searchText (the retrieval-query rendering)', () => {
    function makeRef(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: 'msg-123',
        discordUserId: 'user-123',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'The actual message text',
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext:
          '<location type="guild">\n<server name="Test Guild"/>\n<channel name="general" type="text"/>\n</location>',
        ...overrides,
      };
    }

    it('carries content but never instruction boilerplate, XML, or metadata', async () => {
      const { searchText } = await formatter.formatReferencedMessages([makeRef()], mockPersonality);

      expect(searchText).toBe('The actual message text');
      // The scaffolding classes that polluted embedding queries when search
      // text was tag-stripped from the formatted XML block:
      expect(searchText).not.toContain('read them only to understand');
      expect(searchText).not.toContain('<quote');
      expect(searchText).not.toContain('<contextual_references>');
      expect(searchText).not.toContain('Test Guild');
      expect(searchText).not.toContain('Dec 6');
    });

    it('contributes only the raw text of a deduped stub — never the reply-target marker', async () => {
      const withText = await formatter.formatReferencedMessages(
        [makeRef({ content: 'capped copy of the reply target', isDeduplicated: true })],
        mockPersonality
      );
      expect(withText.searchText).toBe('capped copy of the reply target');
      expect(withText.searchText).not.toContain('full text in the chat log');

      // A bot's own reply-target stub has empty content — nothing to embed.
      const empty = await formatter.formatReferencedMessages(
        [makeRef({ content: '', isDeduplicated: true })],
        mockPersonality
      );
      expect(empty.searchText).toBe('');
      // The marker still renders in the PROMPT block, just not the query.
      expect(empty.formatted).toContain('full text in the chat log');
    });

    it('includes attachment descriptions and embed text, tag-stripped', async () => {
      const { searchText } = await formatter.formatReferencedMessages(
        [
          makeRef({
            content: 'Check this image',
            embeds: '<embed><title>Embed title text</title></embed>',
            attachments: [
              {
                url: 'https://example.com/image.png',
                contentType: 'image/png',
                name: 'photo.png',
                size: 1000,
              },
            ],
          }),
        ],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Image,
              description: 'A lighthouse at dusk',
              originalUrl: 'https://example.com/image.png',
              metadata: {
                url: 'https://example.com/image.png',
                name: 'photo.png',
                contentType: 'image/png',
                size: 1000,
              },
            },
          ],
        }
      );

      expect(searchText).toContain('Check this image');
      expect(searchText).toContain('A lighthouse at dusk');
      expect(searchText).toContain('Embed title text');
      expect(searchText).not.toContain('<embed>');
      expect(searchText).not.toContain('<title>');
    });

    it('joins multiple references with blank lines, skipping empty contributions', async () => {
      const { searchText } = await formatter.formatReferencedMessages(
        [
          makeRef({ referenceNumber: 1, content: 'first message' }),
          makeRef({ referenceNumber: 2, content: '', isDeduplicated: true }),
          makeRef({ referenceNumber: 3, content: 'third message' }),
        ],
        mockPersonality
      );

      expect(searchText).toBe('first message\n\nthird message');
    });
  });

  describe('storageText (the memory storage rendering)', () => {
    const TURN_CHANNEL = 'chan-A';

    function makeRef(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: 'msg-123',
        discordUserId: 'user-123',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'quote text',
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext: '<location type="guild"/>',
        ...overrides,
      };
    }

    const mixedRefs = (): ReferencedMessage[] => [
      makeRef({ referenceNumber: 1, sourceChannelId: TURN_CHANNEL, content: 'same channel' }),
      makeRef({ referenceNumber: 2, sourceChannelId: 'chan-B', content: 'other channel' }),
      makeRef({ referenceNumber: 3, content: 'no source channel' }),
    ];

    it('keeps only the same-channel quotes in a server turn, while searchText keeps all', async () => {
      const result = await formatter.formatReferencedMessages(
        mixedRefs(),
        mockPersonality,
        false,
        undefined,
        { storageScope: { channelId: TURN_CHANNEL, isDm: false } }
      );

      expect(result.searchText).toBe('same channel\n\nother channel\n\nno source channel');
      expect(result.storageText).toBe('same channel');
    });

    it('keeps every quote in a DM turn, in both renderings', async () => {
      const result = await formatter.formatReferencedMessages(
        mixedRefs(),
        mockPersonality,
        false,
        undefined,
        { storageScope: { channelId: TURN_CHANNEL, isDm: true } }
      );

      expect(result.storageText).toBe(result.searchText);
      expect(result.storageText).toBe('same channel\n\nother channel\n\nno source channel');
    });

    it('is empty when no storage scope is threaded (fails closed)', async () => {
      const result = await formatter.formatReferencedMessages(mixedRefs(), mockPersonality);

      expect(result.searchText).toBe('same channel\n\nother channel\n\nno source channel');
      expect(result.storageText).toBe('');
    });

    it('keeps a deduplicated and a forwarded quote from the same channel', async () => {
      const result = await formatter.formatReferencedMessages(
        [
          makeRef({
            referenceNumber: 1,
            sourceChannelId: TURN_CHANNEL,
            content: 'capped copy',
            isDeduplicated: true,
          }),
          makeRef({
            referenceNumber: 2,
            sourceChannelId: TURN_CHANNEL,
            content: 'forwarded quote',
            isForwarded: true,
          }),
        ],
        mockPersonality,
        false,
        undefined,
        { storageScope: { channelId: TURN_CHANNEL, isDm: false } }
      );

      expect(result.storageText).toBe('capped copy\n\nforwarded quote');
    });
  });

  /**
   * Enrichment traceability — the economic invariant: PAID WORK MUST APPEAR.
   *
   * Vision and transcription cost money and latency before this renderer runs.
   * Whatever reaches it must come out the other side, in every render mode. The
   * assertion is deliberately NOT a field-by-field parity check: the two bugs of
   * this class dropped two DIFFERENT fields (`authorRole`, then image
   * descriptions), so enumerating fields only ever catches the last one. A
   * sentinel that must survive catches whichever field goes next.
   *
   * Line coverage was green through both bugs — the dropped values executed,
   * they just went nowhere. This is an oracle, not more coverage.
   *
   * The stored half of the matrix lives in xmlMetadataFormatters.test.ts.
   */
  describe('enrichment traceability: paid work must appear (live path)', () => {
    const VISION_SENTINEL = 'SENTINEL_VISION_a7f3c9';
    const TRANSCRIPT_SENTINEL = 'SENTINEL_TRANSCRIPT_b2e8d1';

    function refWithImage(overrides: Partial<ReferencedMessage> = {}): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: 'msg-1',
        discordUserId: 'user-1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'look at this',
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext: '',
        attachments: [
          {
            url: 'https://cdn.example.com/embed-1-image.png',
            contentType: 'image/png',
            name: 'embed-1-image.png',
            size: 1000,
          },
        ],
        ...overrides,
      };
    }

    /** One vision description, already produced by the dependency stage. */
    const preprocessedImage = {
      1: [
        {
          type: AttachmentType.Image,
          description: VISION_SENTINEL,
          originalUrl: 'https://cdn.example.com/embed-1-image.png',
          metadata: {
            url: 'https://cdn.example.com/embed-1-image.png',
            name: 'embed-1-image.png',
            contentType: 'image/png',
            size: 1000,
          },
        },
      ],
    };

    it.each([
      ['a full reference', false],
      ['a DEDUPED reference', true],
    ])('renders a preprocessed vision description into %s', async (_label, isDeduplicated) => {
      const { formatted, searchText } = await formatter.formatReferencedMessages(
        // `attachments: undefined` here is this case's own narrowing, not the
        // wire shape: `referenceEnricher` FLAGS `isDeduplicated` and returns
        // `{ ...raw }` untouched, so a real deduped reference still carries its
        // attachment rows. Dropping them here isolates the path where a
        // description arrives ONLY via preprocessing.
        [refWithImage(isDeduplicated ? { isDeduplicated: true, attachments: undefined } : {})],
        mockPersonality,
        false,
        preprocessedImage
      );

      expect(formatted).toContain(VISION_SENTINEL);
      // Retrieval sees it too — history has no copy of a description to match on.
      expect(searchText).toContain(VISION_SENTINEL);
      // ...and no new spend was incurred to get it there.
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('carries source="link-preview" through the DEDUPED live path', async () => {
      // The deduped sibling of the full-path case above. `referenceEnricher`
      // flags `isDeduplicated` without dropping fields, so a deduped reference
      // still holds its attachment rows and `buildDedupedAttachments` reads the
      // provenance flag off them — the stub is a render-time projection, not a
      // rebuilt subset. Preprocessed enrichment supplies the description, so
      // this asserts provenance without any vision spend.
      const { formatted } = await formatter.formatReferencedMessages(
        [
          refWithImage({
            isDeduplicated: true,
            attachments: [
              {
                url: 'https://cdn.example.com/embed-1-image.png',
                contentType: 'image/png',
                name: 'embed-1-image.png',
                size: 1000,
                isEmbedPreview: true,
              },
            ],
          }),
        ],
        mockPersonality,
        false,
        preprocessedImage
      );

      expect(formatted).toContain('source="link-preview"');
      expect(mockDescribeImage).not.toHaveBeenCalled();
    });

    it('carries source="shared-file" through the DEDUPED live path for an audio-only plain WebM', async () => {
      // The deduped sibling of the plain-WebM live case: the transcript was paid
      // for upstream, so this path sniffs and transcribes nothing. The matched
      // attachment row still classifies as a plain video/webm, so provenance
      // comes from the same render step as the full path.
      const { formatted } = await formatter.formatReferencedMessages(
        [
          {
            referenceNumber: 1,
            discordMessageId: 'msg-1',
            discordUserId: 'user-1',
            authorUsername: 'testuser',
            authorDisplayName: 'Test User',
            content: 'listen to this',
            embeds: '',
            timestamp: '2025-12-06T00:00:00Z',
            locationContext: '',
            isDeduplicated: true,
            attachments: [
              {
                url: 'https://cdn.example.com/clip.webm',
                contentType: 'video/webm',
                name: 'clip.webm',
                size: 4000,
              },
            ],
          },
        ],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: 'https://cdn.example.com/clip.webm',
              metadata: {
                url: 'https://cdn.example.com/clip.webm',
                name: 'clip.webm',
                contentType: 'audio/unknown',
                size: 4000,
              },
            },
          ],
        }
      );

      expect(formatted).toContain(
        '<voice filename="clip.webm" type="video/webm" source="shared-file">' +
          TRANSCRIPT_SENTINEL +
          '</voice>'
      );
      expect(mockFetchAudioBuffer).not.toHaveBeenCalled();
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    describe('ORPHAN audio entries and the shared-file marker', () => {
      const formatOrphanAudio = async (
        metadata: Partial<ProcessedAttachment['metadata']>
      ): Promise<string> => {
        const { formatted } = await formatter.formatReferencedMessages(
          [refWithImage({ isDeduplicated: true, attachments: undefined, content: '' })],
          mockPersonality,
          false,
          {
            1: [
              {
                type: AttachmentType.Audio,
                description: TRANSCRIPT_SENTINEL,
                originalUrl: 'https://cdn.example.com/clip.webm',
                metadata: {
                  url: 'https://cdn.example.com/clip.webm',
                  name: 'clip.webm',
                  contentType: 'video/webm',
                  size: 4000,
                  ...metadata,
                },
              },
            ],
          }
        );
        return formatted;
      };

      it('marks a plain video/webm orphan with no voice flag as a shared file', async () => {
        const formatted = await formatOrphanAudio({});

        expect(formatted).toContain('source="shared-file"');
        expect(formatted).toContain(TRANSCRIPT_SENTINEL);
      });

      it('does not mark the dependency-step placeholder (audio/unknown) as a shared file', async () => {
        const formatted = await formatOrphanAudio({ contentType: 'audio/unknown' });

        expect(formatted).not.toContain('source=');
        expect(formatted).toContain(TRANSCRIPT_SENTINEL);
      });

      it('does not mark an orphan flagged isVoiceMessage as a shared file', async () => {
        const formatted = await formatOrphanAudio({ isVoiceMessage: true });

        expect(formatted).not.toContain('source=');
        expect(formatted).toContain(TRANSCRIPT_SENTINEL);
      });
    });

    it('carries source="link-preview" through the ORPHAN loop of the deduped live path', async () => {
      // The orphan loop in `buildDedupedAttachments` is a separate construction
      // site from the correlated path above — it builds its own attachment
      // object rather than projecting one already matched by URL, so provenance
      // needs its own pin there too.
      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Image,
              description: VISION_SENTINEL,
              originalUrl: 'https://cdn.example.com/embed-1-image.png',
              metadata: {
                url: 'https://cdn.example.com/embed-1-image.png',
                name: 'embed-1-image.png',
                contentType: 'image/png',
                size: 1000,
                isEmbedPreview: true,
              },
            },
          ],
        }
      );

      expect(formatted).toContain('source="link-preview"');
      // The enrichment itself must survive alongside the new attribute.
      expect(formatted).toContain(VISION_SENTINEL);
    });

    it('emits no source= attribute for an ORPHAN image with no provenance flag', async () => {
      // The negative sibling of the test above: an ordinary orphan image (no
      // sticker/embed-preview flag on its metadata) proves the attribute is
      // derived from the flags rather than unconditionally stamped by the
      // orphan loop.
      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        preprocessedImage
      );

      expect(formatted).not.toContain('source=');
    });

    it('renders a preprocessed voice transcript into a deduped reference', async () => {
      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined, content: '' })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: 'https://cdn.example.com/voice.ogg',
              metadata: {
                url: 'https://cdn.example.com/voice.ogg',
                name: 'voice.ogg',
                contentType: 'audio/ogg',
                size: 2000,
                duration: 6,
              },
            },
          ],
        }
      );

      // Duration rides along on THIS path too. Of the voice-rendering call
      // sites, this deduped one was the last to still drop it — the fixture had
      // no `duration` at all, so nothing would have caught the field being
      // wired up wrong in either direction.
      expect(formatted).toContain('<voice filename="voice.ogg" duration="6s">');
      expect(formatted).toContain(TRANSCRIPT_SENTINEL);
      // NOT the synthesized `audio/unknown` the dependency step stamps on
      // preprocessed metadata — a placeholder must not render as fact.
      expect(formatted).not.toContain('type="audio/unknown"');
      expect(formatted).not.toContain('spoiler=');
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('renders spoiler="true" for a spoilered ORPHANED voice entry', async () => {
      // The voice arm of the orphan-entry loop in `buildDedupedAttachments`
      // sets `spoiler` from the entry's own metadata — its own construction
      // site, separate from the correlated path, so provenance needs its own
      // pin here too (mirrors the image orphan-loop spoiler/provenance pins
      // above).
      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined, content: '' })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: 'https://cdn.example.com/SPOILER_voice.ogg',
              metadata: {
                url: 'https://cdn.example.com/SPOILER_voice.ogg',
                name: 'SPOILER_voice.ogg',
                contentType: 'audio/ogg',
                size: 2000,
                duration: 6,
                isSpoiler: true,
              },
            },
          ],
        }
      );

      expect(formatted).toContain(
        '<voice filename="SPOILER_voice.ogg" duration="6s" spoiler="true">'
      );
      expect(formatted).toContain(TRANSCRIPT_SENTINEL);
    });

    it('renders the static own-voice description for a deduped assistant reference, even with a real transcript in the preprocessed batch', async () => {
      // The render-side belt-and-suspenders (design decision #4): the
      // dependency stage's audio-transcription job can run and produce a real
      // transcript before this turn's render decides the reference is our own
      // persona's audio, so the preprocessed transcript existing at all must
      // not be enough to reach the prompt.
      const { formatted } = await formatter.formatReferencedMessages(
        [
          refWithImage({
            isDeduplicated: true,
            attachments: undefined,
            content: '',
            authorRole: 'assistant',
          }),
        ],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: 'https://cdn.example.com/voice.ogg',
              metadata: {
                url: 'https://cdn.example.com/voice.ogg',
                name: 'voice.ogg',
                contentType: 'audio/ogg',
                size: 2000,
                duration: 6,
              },
            },
          ],
        }
      );

      expect(formatted).not.toContain(TRANSCRIPT_SENTINEL);
      expect(formatted).toContain(OWN_VOICE_DESCRIPTION);
      expect(mockTranscribeAudio).not.toHaveBeenCalled();
    });

    it('does not fire the drop tripwire on the deliberate own-voice skip', async () => {
      // The redaction still leaves `description` populated (with the static
      // text), so `countRenderedEnrichment` counts it the same as a real
      // transcript — the deliberate skip must not read as a dropped
      // enrichment.
      await formatter.formatReferencedMessages(
        [
          refWithImage({
            isDeduplicated: true,
            attachments: undefined,
            content: '',
            authorRole: 'assistant',
          }),
        ],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: 'https://cdn.example.com/voice.ogg',
              metadata: {
                url: 'https://cdn.example.com/voice.ogg',
                name: 'voice.ogg',
                contentType: 'audio/ogg',
                size: 2000,
                duration: 6,
              },
            },
          ],
        }
      );

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('pairs the count: every description handed in comes back out', async () => {
      const descriptions = ['SENTINEL_ONE', 'SENTINEL_TWO', 'SENTINEL_THREE'];
      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        {
          1: descriptions.map((description, i) => ({
            type: AttachmentType.Image,
            description,
            originalUrl: `https://cdn.example.com/img-${i}.png`,
            metadata: {
              url: `https://cdn.example.com/img-${i}.png`,
              name: `img-${i}.png`,
              contentType: 'image/png',
              size: 1000,
            },
          })),
        }
      );

      for (const description of descriptions) {
        expect(formatted).toContain(description);
      }
      expect(formatted.match(/<image filename=/g)).toHaveLength(descriptions.length);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    it('warns when enrichment with real content reaches the renderer and is dropped', async () => {
      // The tripwire itself, modelled on the shape it exists to catch: a result
      // carrying a real description that the splitter has no arm for. That is
      // what a THIRD enrichment type would look like on the day it is added and
      // the deduped branch is not taught about it — work computed, work
      // discarded — and the silence around it was why a human was the only
      // detector the first two times.
      //
      // The cast is the point: every `AttachmentType` that exists today either
      // renders (Image, Audio) or is deliberately excluded from the denominator
      // (File — a free stub, not paid work), so the unhandled arm is not
      // otherwise constructible. Pinning it now means the warn is proven to
      // fire before anyone needs it to.
      await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: 'video' as AttachmentType,
              description: 'a clip the splitter cannot render yet',
              originalUrl: 'https://cdn.example.com/clip.mp4',
              metadata: {
                url: 'https://cdn.example.com/clip.mp4',
                name: 'clip.mp4',
                contentType: 'video/mp4',
                size: 1000,
              },
            } satisfies ProcessedAttachment,
          ],
        },
        // The correlation id the warning is close to useless without: the counts
        // say enrichment was lost, this says which request lost it.
        { requestId: 'req-dropped-7' }
      );

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'req-dropped-7',
          referenceNumber: 1,
          renderable: 1,
          rendered: 0,
        }),
        expect.stringContaining('not reaching the prompt')
      );
    });

    it('forwards the request id to the durable writer, so its keyless warn is correlated too', async () => {
      // The seam this pins is the formatter → toStoredReference hop: the second
      // warning about lost paid work lives inside the durable writer, and a
      // correlation id that reaches only the renderer's own warn leaves that one
      // anonymous. Modelled on the reachable shape — a transcription result the
      // dependency step could not key by URL (`originalUrl: ''`), which renders
      // fine for this turn and cannot be persisted for the next.
      await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: TRANSCRIPT_SENTINEL,
              originalUrl: '',
              metadata: {
                url: '',
                name: 'voice-message.ogg',
                contentType: 'audio/ogg',
                size: 1000,
              },
            } satisfies ProcessedAttachment,
          ],
        },
        { requestId: 'req-keyless-11' }
      );

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ requestId: 'req-keyless-11', kind: 'voice' }),
        expect.stringContaining('no attachment URL')
      );
    });

    it('forwards the request id into the live attachment path, so its logs correlate too', async () => {
      // The third correlation seam, and the only one on the COMPUTING arm: the
      // deduped arm's two warnings are correlated above, but a full reference
      // reaches vision and transcription through processAttachmentsParallel,
      // where every failure line is about work that was actually paid for. This
      // runs the real chain (AttachmentProcessor is not mocked here), so the
      // binding is observed where it lands rather than at a mocked call's args.
      mockDescribeImage.mockResolvedValue(VISION_SENTINEL);

      await formatter.formatReferencedMessages(
        [refWithImage()],
        mockPersonality,
        false,
        undefined,
        {
          requestId: 'req-live-3',
        }
      );

      expect(mockLogger.child).toHaveBeenCalledWith({ requestId: 'req-live-3' });
      // Bound, and actually used — a child nobody logs through correlates nothing.
      expect(mockChildLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ referenceNumber: 1 }),
        'Processing image (inline fallback)'
      );
    });

    it('stays silent when a transcription legitimately produces nothing', async () => {
      // A silent audio clip transcribes to '' on SUCCESS. Nothing was dropped,
      // so the tripwire must not fire — otherwise ordinary traffic generates
      // warn noise and the signal that matters gets tuned out.
      await formatter.formatReferencedMessages(
        [refWithImage({ isDeduplicated: true, attachments: undefined })],
        mockPersonality,
        false,
        {
          1: [
            {
              type: AttachmentType.Audio,
              description: '',
              originalUrl: 'https://cdn.example.com/silence.ogg',
              metadata: {
                url: 'https://cdn.example.com/silence.ogg',
                name: 'silence.ogg',
                contentType: 'audio/ogg',
                size: 500,
              },
            },
          ],
        }
      );

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    /**
     * The other half of "paid work must appear": work that was never paid for
     * must not be reported as missing.
     *
     * An attachment with no content processor comes back as a File-typed
     * result carrying a locally-generated "not supported" stub. It renders as a
     * bare <file/> — `RenderableFile` has no enrichment slot by design — so
     * counting the stub as available enrichment would make the drop tripwire
     * fire on any deduped quote of a video or a document, naming
     * vision/transcription spend that never happened.
     */
    describe('file stubs are identity-only, and never counted as paid work', () => {
      const FILE_STUB_DESCRIPTION =
        'Attachment type video/mp4 is not supported — content not analyzed';

      /** The shape MultimodalProcessor returns for an unprocessable type. */
      function fileStubEntry(url: string, name: string, isSpoiler?: true): ProcessedAttachment {
        return {
          type: AttachmentType.File,
          description: FILE_STUB_DESCRIPTION,
          originalUrl: url,
          metadata: { url, name, contentType: 'video/mp4', size: 4000, isSpoiler },
        };
      }

      it('renders a correlated file entry as a bare <file/> without warning', async () => {
        const url = 'https://cdn.example.com/clip.mp4';
        const { formatted } = await formatter.formatReferencedMessages(
          [
            refWithImage({
              isDeduplicated: true,
              attachments: [{ url, contentType: 'video/mp4', name: 'clip.mp4', size: 4000 }],
            }),
          ],
          mockPersonality,
          false,
          { 1: [fileStubEntry(url, 'clip.mp4')] }
        );

        // Identity from the reference's own attachment row, which carries the
        // real content type.
        expect(formatted).toContain('<file filename="clip.mp4" type="video/mp4"/>');
        expect(formatted).not.toContain(FILE_STUB_DESCRIPTION);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });

      it('never renders a File stub on a plain video/webm as a voice transcript', async () => {
        // A plain video/webm WITH a description renders as voice (the stored
        // transcript is the evidence it was audio-only) — so a File stub's
        // "not supported" text must not reach that arm as if it were one.
        const url = 'https://cdn.example.com/clip.webm';
        const webmStub = 'Attachment type video/webm is not supported — content not analyzed';
        const { formatted } = await formatter.formatReferencedMessages(
          [
            refWithImage({
              isDeduplicated: true,
              attachments: [{ url, contentType: 'video/webm', name: 'clip.webm', size: 4000 }],
            }),
          ],
          mockPersonality,
          false,
          {
            1: [
              {
                type: AttachmentType.File,
                description: webmStub,
                originalUrl: url,
                metadata: { url, name: 'clip.webm', contentType: 'video/webm', size: 4000 },
              } satisfies ProcessedAttachment,
            ],
          }
        );

        expect(formatted).toContain('<file filename="clip.webm" type="video/webm"/>');
        expect(formatted).not.toContain('<voice');
        expect(formatted).not.toContain(webmStub);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });

      it('renders an ORPHANED file entry rather than dropping it', async () => {
        // No attachment row correlates, so the entry falls to the orphan loop —
        // where a File used to have no arm and vanished from the quote entirely.
        const { formatted } = await formatter.formatReferencedMessages(
          [refWithImage({ isDeduplicated: true, attachments: undefined })],
          mockPersonality,
          false,
          { 1: [fileStubEntry('https://cdn.example.com/orphan.mp4', 'orphan.mp4')] }
        );

        expect(formatted).toContain('<file filename="orphan.mp4"/>');
        expect(formatted).not.toContain(FILE_STUB_DESCRIPTION);
        expect(formatted).not.toContain('spoiler=');
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });

      it('renders spoiler="true" for a spoilered ORPHANED file entry', async () => {
        // The file arm of the orphan-entry loop in `buildDedupedAttachments`
        // sets `spoiler` from the entry's own metadata — its own construction
        // site, separate from the correlated path, so provenance needs its own
        // pin here too.
        const { formatted } = await formatter.formatReferencedMessages(
          [refWithImage({ isDeduplicated: true, attachments: undefined })],
          mockPersonality,
          false,
          {
            1: [
              fileStubEntry(
                'https://cdn.example.com/SPOILER_orphan.mp4',
                'SPOILER_orphan.mp4',
                true
              ),
            ],
          }
        );

        expect(formatted).toContain('<file filename="SPOILER_orphan.mp4" spoiler="true"/>');
        expect(formatted).not.toContain(FILE_STUB_DESCRIPTION);
      });

      it('excludes only the file stub from the denominator — a real drop still warns', async () => {
        // Both in one reference: the tripwire must subtract the stub and still
        // count the unrenderable paid result. `renderable: 1`, not 2.
        await formatter.formatReferencedMessages(
          [refWithImage({ isDeduplicated: true, attachments: undefined })],
          mockPersonality,
          false,
          {
            1: [
              fileStubEntry('https://cdn.example.com/orphan.mp4', 'orphan.mp4'),
              {
                type: 'video' as AttachmentType,
                description: 'a clip the splitter cannot render yet',
                originalUrl: 'https://cdn.example.com/clip.mkv',
                metadata: {
                  url: 'https://cdn.example.com/clip.mkv',
                  name: 'clip.mkv',
                  contentType: 'video/x-matroska',
                  size: 1000,
                },
              } satisfies ProcessedAttachment,
            ],
          }
        );

        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ referenceNumber: 1, renderable: 1, rendered: 0 }),
          expect.stringContaining('not reaching the prompt')
        );
      });
    });
  });

  /**
   * The other half of the enrichment contract: paid work must appear ONCE.
   *
   * A deduped stub whose description <chat_log> also renders prints the same
   * paid text twice in one prompt. The stub cannot know that — it is a fact
   * about the other renderer's output — so the caller hands it what history
   * carries and `dedupeReference` subtracts. These cases pin both directions,
   * because both fixed answers are wrong in half the input.
   */
  describe('carriedByChatLog: the chat log copy is subtracted from the stub', () => {
    const VISION_SENTINEL = 'SENTINEL_CARRIED_VISION_9d41ab';
    const QUOTED_MESSAGE_ID = 'quoted-msg-1';
    const IMAGE_URL = 'https://cdn.example.com/quoted-cat.png';

    /**
     * The real wire shape of a deduped reference with media: the enricher
     * flags it and strips nothing, and its descriptions arrive via
     * preprocessing (the deduped branch never calls vision itself).
     */
    function dedupedRefWithImage(): ReferencedMessage {
      return {
        referenceNumber: 1,
        discordMessageId: QUOTED_MESSAGE_ID,
        discordUserId: 'user-1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'look at my cat',
        embeds: '',
        timestamp: '2025-12-06T00:00:00Z',
        locationContext: '',
        isDeduplicated: true,
      };
    }

    const preprocessedImage: Record<number, ProcessedAttachment[]> = {
      1: [
        {
          type: AttachmentType.Image,
          description: VISION_SENTINEL,
          originalUrl: IMAGE_URL,
          metadata: {
            url: IMAGE_URL,
            name: 'quoted-cat.png',
            contentType: 'image/png',
            size: 1000,
          },
        },
      ],
    };

    it('drops the description — and the "described here" clause — when the chat log carries it', async () => {
      const { formatted, searchText, durable } = await formatter.formatReferencedMessages(
        [dedupedRefWithImage()],
        mockPersonality,
        false,
        preprocessedImage,
        {
          carriedByChatLog: new Map([
            [QUOTED_MESSAGE_ID, new Set([enrichmentKey('image', VISION_SENTINEL)])],
          ]),
        }
      );

      expect(formatted).not.toContain(VISION_SENTINEL);
      // Nothing enriched survives, so the stub must not promise media here.
      expect(formatted).toContain('[Referenced message — full text in the chat log]');
      expect(formatted).not.toContain('its media is described here');

      // Subtraction is prompt-shaping only: retrieval and the durable row are
      // built from the PRE-projection reference and keep the paid text.
      expect(searchText).toContain(VISION_SENTINEL);
      expect(JSON.stringify(durable)).toContain(VISION_SENTINEL);
    });

    it('previews the description on an IMAGE-ONLY stub the chat log carries', async () => {
      // Same subtraction, but the message has no text to fall back on, so the
      // stub would otherwise be a bare marker naming nothing. The paid vision
      // sentinel must still reach the rendered prompt — as the stub's preview,
      // pointing at the chat log for the rest.
      const { formatted } = await formatter.formatReferencedMessages(
        [{ ...dedupedRefWithImage(), content: '' }],
        mockPersonality,
        false,
        preprocessedImage,
        {
          carriedByChatLog: new Map([
            [QUOTED_MESSAGE_ID, new Set([enrichmentKey('image', VISION_SENTINEL)])],
          ]),
        }
      );

      expect(formatted).toContain(VISION_SENTINEL);
      expect(formatted).toContain('described in full in the chat log');
      expect(formatted).not.toContain('its media is described here');
    });

    it('keeps the description when the map has no entry for that reference', async () => {
      // The miss case — a time-window dedup matches no history entry at all.
      // Subtracting nothing is the safe default: a duplicated description costs
      // tokens, a dropped one costs the answer.
      const { formatted } = await formatter.formatReferencedMessages(
        [dedupedRefWithImage()],
        mockPersonality,
        false,
        preprocessedImage,
        { carriedByChatLog: new Map() }
      );

      expect(formatted).toContain(VISION_SENTINEL);
      expect(formatted).toContain('its media is described here');
    });

    it('keeps the description when no map is threaded at all', async () => {
      const { formatted } = await formatter.formatReferencedMessages(
        [dedupedRefWithImage()],
        mockPersonality,
        false,
        preprocessedImage
      );

      expect(formatted).toContain(VISION_SENTINEL);
      expect(formatted).toContain('its media is described here');
    });

    it('keeps a description the chat log renders DIFFERENTLY', async () => {
      // The set is matched on the enrichment text, not on the message id: an
      // entry whose chat-log copy is some other description subtracts nothing,
      // so the quote's own media still reaches the model.
      const { formatted } = await formatter.formatReferencedMessages(
        [dedupedRefWithImage()],
        mockPersonality,
        false,
        preprocessedImage,
        {
          carriedByChatLog: new Map([
            [QUOTED_MESSAGE_ID, new Set([enrichmentKey('image', 'a completely different photo')])],
          ]),
        }
      );

      expect(formatted).toContain(VISION_SENTINEL);
    });

    it('subtracts only the modality the chat log actually carries', async () => {
      // Same text, wrong kind: the key is (kind, text), so an image description
      // is not cancelled by an identical-looking transcript.
      const { formatted } = await formatter.formatReferencedMessages(
        [dedupedRefWithImage()],
        mockPersonality,
        false,
        preprocessedImage,
        {
          carriedByChatLog: new Map([
            [QUOTED_MESSAGE_ID, new Set([enrichmentKey('voice', VISION_SENTINEL)])],
          ]),
        }
      );

      expect(formatted).toContain(VISION_SENTINEL);
    });

    it('never subtracts from a FULL reference, however the map is populated', async () => {
      // Only a deduped stub defers to <chat_log>; a full reference is the only
      // place its media appears. It carries its own attachment row (the full
      // branch renders from the reference, correlating preprocessing by URL).
      const { formatted } = await formatter.formatReferencedMessages(
        [
          {
            ...dedupedRefWithImage(),
            isDeduplicated: undefined,
            attachments: [
              { url: IMAGE_URL, contentType: 'image/png', name: 'quoted-cat.png', size: 1000 },
            ],
          },
        ],
        mockPersonality,
        false,
        preprocessedImage,
        {
          carriedByChatLog: new Map([
            [QUOTED_MESSAGE_ID, new Set([enrichmentKey('image', VISION_SENTINEL)])],
          ]),
        }
      );

      expect(formatted).toContain(VISION_SENTINEL);
    });
  });

  describe('reference timestamp zone', () => {
    // `formatPromptTimestamp` is stubbed to a fixed string file-wide (see the
    // vi.mock block above), so its rendered output carries no zone at all.
    // These assert the zone where it CROSSES that mocked seam — the weaker
    // form, and the only one available while the formatter is stubbed.
    const ZONED_TIMESTAMP = '2026-01-15T02:00:00.000Z';

    const zonedRef = (): ReferencedMessage => ({
      referenceNumber: 1,
      discordMessageId: 'msg-zone',
      discordUserId: 'discord-zone',
      authorUsername: 'testuser',
      authorDisplayName: 'Test User',
      content: 'quoted text',
      embeds: '',
      timestamp: ZONED_TIMESTAMP,
      locationContext: '',
    });

    it("threads the render context's zone into a live reference's timestamp", async () => {
      await formatter.formatReferencedMessages([zonedRef()], mockPersonality, false, undefined, {
        timezone: 'Europe/London',
      });

      expect(mockFormatPromptTimestamp).toHaveBeenCalledWith(ZONED_TIMESTAMP, 'Europe/London');
    });

    it('forwards an absent zone as undefined rather than a locally chosen default', async () => {
      // Only the formatter itself may resolve the fallback; a default applied
      // here would put this timestamp in a different zone from the rest of the
      // prompt whenever the turn's own zone is also absent.
      await formatter.formatReferencedMessages([zonedRef()], mockPersonality);

      expect(mockFormatPromptTimestamp).toHaveBeenCalledWith(ZONED_TIMESTAMP, undefined);
    });
  });

  describe('vision auth forwarding', () => {
    it('forwards the bundle to the image walk, off the own plan and with no userApiKey', async () => {
      const refWithImage: ReferencedMessage = {
        referenceNumber: 1,
        discordMessageId: 'msg-unavail',
        discordUserId: 'discord-u1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'see attached',
        embeds: '',
        timestamp: '2026-01-15T02:00:00.000Z',
        locationContext: '',
        attachments: [
          {
            url: 'https://cdn.discordapp.com/attachments/1/2/unseen.png',
            contentType: 'image/png',
            name: 'unseen.png',
            size: 1024,
          },
        ],
      };

      mockDescribeImage.mockResolvedValue('a walked description');
      const visionAuth = {
        personality: mockPersonality,
        mainProvider: undefined,
        mainApiKey: 'main-key',
        isGuestMode: false,
        userId: 'user-1',
        apiKeyResolver: {} as never,
      };

      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage],
        mockPersonality,
        false,
        undefined,
        { visionAuth }
      );

      expect(mockProcessAttachments).toHaveBeenCalledTimes(1);
      const options = mockProcessAttachments.mock.calls[0][2];
      expect(options).toEqual({
        isGuestMode: false,
        loggingContext: {},
        visionAuth: { ...visionAuth, ownPlanVision: 'blocked' },
      });
      expect(options).not.toHaveProperty('userApiKey');
      expect(formatted).toContain('a walked description');
    });

    it('renders undescribed when the image walk call itself throws', async () => {
      mockProcessAttachments.mockRejectedValueOnce(new Error('unexpected'));
      const refWithImage: ReferencedMessage = {
        referenceNumber: 1,
        discordMessageId: 'msg-throw',
        discordUserId: 'discord-u1',
        authorUsername: 'testuser',
        authorDisplayName: 'Test User',
        content: 'see attached',
        embeds: '',
        timestamp: '2026-01-15T02:00:00.000Z',
        locationContext: '',
        attachments: [
          {
            url: 'https://cdn.discordapp.com/attachments/1/2/unseen.png',
            contentType: 'image/png',
            name: 'unseen.png',
            size: 1024,
          },
        ],
      };

      const { formatted } = await formatter.formatReferencedMessages(
        [refWithImage],
        mockPersonality
      );

      expect(formatted).toContain('status="undescribed"');
    });
  });
});
