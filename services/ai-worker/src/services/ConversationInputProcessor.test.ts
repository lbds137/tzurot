/**
 * Tests for ConversationInputProcessor
 *
 * Unit tests for input normalization, attachment processing, and search query building.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConversationInputProcessor } from './ConversationInputProcessor.js';
import { AIProvider } from '@tzurot/common-types/constants/ai';
import { AttachmentType } from '@tzurot/common-types/constants/media';
import { type MessageContent } from '@tzurot/common-types/types/ai';
import { type ReferencedMessage } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { ConversationContext } from './ConversationalRAGTypes.js';
import type { PromptBuilder } from './PromptBuilder.js';
import type { ReferencedMessageFormatter } from './ReferencedMessageFormatter.js';
import type { ProcessedAttachment } from './MultimodalProcessor.js';
import { enrichmentKey } from './prompt/QuoteFormatter.js';

// Use vi.hoisted() to create mocks that persist across test resets
const { mockProcessAttachments, mockExtractRecentHistoryWindow } = vi.hoisted(() => ({
  mockProcessAttachments: vi.fn(),
  mockExtractRecentHistoryWindow: vi.fn(),
}));

vi.mock('./MultimodalProcessor.js', () => ({
  processAttachments: mockProcessAttachments,
  deriveApiKeySource: (isGuestMode: boolean, userApiKey: string | undefined): 'user' | 'system' =>
    !isGuestMode && userApiKey !== undefined ? 'user' : 'system',
}));

vi.mock('./RAGUtils.js', () => ({
  extractRecentHistoryWindow: mockExtractRecentHistoryWindow,
}));

describe('ConversationInputProcessor', () => {
  let processor: ConversationInputProcessor;
  let mockPromptBuilder: PromptBuilder;
  let mockReferencedMessageFormatter: ReferencedMessageFormatter;

  const createMockPersonality = (overrides = {}): LoadedPersonality => ({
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
    ...overrides,
  });

  const createMockContext = (overrides = {}): ConversationContext => ({
    userId: 'user-123',
    channelId: 'channel-123',
    serverId: 'guild-123',
    conversationHistory: [],
    rawConversationHistory: [],
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();

    mockPromptBuilder = {
      formatUserMessage: vi.fn().mockReturnValue('formatted user message'),
      buildSearchQuery: vi.fn().mockReturnValue('search query'),
    } as unknown as PromptBuilder;

    mockReferencedMessageFormatter = {
      formatReferencedMessages: vi.fn().mockResolvedValue({
        formatted: '<references>formatted</references>',
        searchText: 'reference text for search',
        storageText: 'reference text for storage',
        durable: [{ discordMessageId: 'ref-1', content: 'SENTINEL_DURABLE_REFERENCE' }],
      }),
    } as unknown as ReferencedMessageFormatter;

    mockProcessAttachments.mockResolvedValue([]);
    mockExtractRecentHistoryWindow.mockReturnValue('recent history window');

    processor = new ConversationInputProcessor(mockPromptBuilder, mockReferencedMessageFormatter);
  });

  describe('resolveUserName', () => {
    it('should return userName when available', () => {
      const context = createMockContext({ userName: 'Alice' });

      const result = processor.resolveUserName(context);

      expect(result).toBe('Alice');
    });

    it('should fall back to activePersonaName when userName is empty', () => {
      const context = createMockContext({
        userName: '',
        activePersonaName: 'AlicePersona',
      });

      const result = processor.resolveUserName(context);

      expect(result).toBe('AlicePersona');
    });

    it('should fall back to activePersonaName when userName is undefined', () => {
      const context = createMockContext({
        activePersonaName: 'AlicePersona',
      });

      const result = processor.resolveUserName(context);

      expect(result).toBe('AlicePersona');
    });

    it('should return "User" when both userName and activePersonaName are empty', () => {
      const context = createMockContext({
        userName: '',
        activePersonaName: '',
      });

      const result = processor.resolveUserName(context);

      expect(result).toBe('User');
    });

    it('should return "User" when both are undefined', () => {
      const context = createMockContext({});

      const result = processor.resolveUserName(context);

      expect(result).toBe('User');
    });
  });

  describe('processInputs', () => {
    const mockMessage: MessageContent = 'Hello, how are you?';
    const mockPersonality = createMockPersonality();

    it('should use preprocessed attachments when available', async () => {
      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'A cute cat',
          originalUrl: 'http://example.com/cat.jpg',
          metadata: { url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' },
        },
      ];
      const context = createMockContext({ preprocessedAttachments });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result.processedAttachments).toEqual(preprocessedAttachments);
      expect(mockProcessAttachments).not.toHaveBeenCalled();
    });

    it('should process attachments inline as fallback', async () => {
      const attachments = [{ url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' }];
      const processedResult: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'Processed cat',
          originalUrl: 'http://example.com/cat.jpg',
          metadata: { url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' },
        },
      ];
      mockProcessAttachments.mockResolvedValue(processedResult);

      const context = createMockContext({ attachments });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'user-api-key',
      });

      expect(result.processedAttachments).toEqual(processedResult);
      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        mockPersonality,
        expect.objectContaining({
          isGuestMode: false,
          userApiKey: 'user-api-key',
          loggingContext: expect.objectContaining({ apiKeySource: 'user' }),
        })
      );
    });

    it('threads resolved visionAuth (key/provider/model) into the inline-fallback vision call', async () => {
      const attachments = [{ url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' }];
      mockProcessAttachments.mockResolvedValue([]);
      const context = createMockContext({ attachments });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'main-model-key', // main key — must NOT be used for vision
        visionAuth: {
          userApiKey: 'vision-provider-key',
          visionProvider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
        },
      });

      // Inline fallback must use the resolved vision key/provider/model, not the main key.
      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        mockPersonality,
        expect.objectContaining({
          userApiKey: 'vision-provider-key',
          visionProvider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
        })
      );
    });

    it('threads the vision key provenance + routing opt-out into the inline-fallback vision call', async () => {
      const attachments = [{ url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' }];
      mockProcessAttachments.mockResolvedValue([]);
      const context = createMockContext({ attachments });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'main-model-key',
        visionAuth: {
          userApiKey: 'vision-provider-key',
          visionProvider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
          source: 'user',
          providerRoutingOptOut: true,
        },
      });

      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        mockPersonality,
        expect.objectContaining({ keyProvenance: 'user', providerRoutingOptOut: true })
      );
    });

    it('passes no provenance or opt-out to the inline-fallback call when visionAuth carries none', async () => {
      const attachments = [{ url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' }];
      mockProcessAttachments.mockResolvedValue([]);
      const context = createMockContext({ attachments });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'main-model-key',
      });

      const options = mockProcessAttachments.mock.calls[0]?.[2] as Record<string, unknown>;
      expect(options.keyProvenance).toBeUndefined();
      expect(options.providerRoutingOptOut).toBeUndefined();
    });

    it('threads resolved visionAuth into formatReferencedMessages', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'main-model-key',
        visionAuth: {
          userApiKey: 'vision-provider-key',
          visionProvider: AIProvider.OpenRouter,
          model: 'google/gemma-4-31b-it',
        },
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({
          userApiKey: 'vision-provider-key',
          visionProvider: AIProvider.OpenRouter,
          visionModel: 'google/gemma-4-31b-it',
        })
      );
    });

    it('should format user message via PromptBuilder', async () => {
      const context = createMockContext();

      await processor.processInputs(mockPersonality, mockMessage, context, {
        isGuestMode: false,
        realMessagesEnabled: false,
      });

      expect(mockPromptBuilder.formatUserMessage).toHaveBeenCalledWith(mockMessage, context);
    });

    it('passes references through unfiltered — dedup flags, it does not drop', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const rawHistory = [{ id: 'msg1' }]; // collides with the reference's discordMessageId above
      const context = createMockContext({
        referencedMessages,
        rawConversationHistory: rawHistory,
      });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        isGuestMode: false,
        realMessagesEnabled: false,
      });

      // The fixture collides the reference's `discordMessageId` with a history
      // entry's `id` — the one shape the removed second filter keyed on. It is
      // reachable in production (an extended-context row's `id` IS its Discord
      // message id), but only on rows that also carry that same id in
      // `discordMessageId`, so `referenceEnricher` has already FLAGGED such a
      // reference by the time it gets here — and the removed filter exempted
      // anything flagged. Dedup flags rather than drops, so the reference must
      // survive to be rendered as a stub and persisted onto the trigger row.
      // Reintroducing that filter turns this test red.
      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalled();
      const [passedRefs] = (
        mockReferencedMessageFormatter.formatReferencedMessages as unknown as {
          mock: { calls: unknown[][] };
        }
      ).mock.calls[0];
      expect(passedRefs).toEqual(referencedMessages);
    });

    it('should format referenced messages when present', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: true,
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        true,
        undefined,
        {
          userApiKey: undefined,
          sttDispatch: undefined,
          visionProvider: undefined,
          visionModel: undefined,
          allPersonalityNames: new Set(['Test Bot']),
          // Nothing to subtract: the reference is not deduplicated, so the
          // chat log has no copy of it to defer to.
          carriedByChatLog: new Map(),
          realMessagesEnabled: false,
          storageScope: { channelId: 'channel-123', isDm: false },
        }
      );
      expect(result.referencedMessagesDescriptions).toBe('<references>formatted</references>');
    });

    it("forwards the context's requestId so the formatter's warnings are correlated", async () => {
      // Pure correlation, but it crosses a mocked seam: the formatter's
      // enrichment-drop warnings identify the request that paid for the lost
      // vision/transcription work, and dropping this hop makes them anonymous
      // without changing a single rendered byte.
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages, requestId: 'req-input-5' });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({ requestId: 'req-input-5' })
      );
    });

    it("forwards the context's userTimezone so a quote renders in the turn's zone", async () => {
      // The only hop that carries the user's zone onto the live reference
      // path. It crosses a mocked seam and changes no byte this test can see
      // downstream, so the argument is the assertion.
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages, userTimezone: 'Europe/London' });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({ timezone: 'Europe/London' })
      );
    });

    it('forwards an absent userTimezone as undefined, never a locally chosen default', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      const renderContext = vi.mocked(mockReferencedMessageFormatter.formatReferencedMessages).mock
        .calls[0][4];
      expect(renderContext).toHaveProperty('timezone', undefined);
    });

    it("forwards the formatter's durable references verbatim", async () => {
      // The hop between building a reference and writing it down. A test that
      // only checked the prompt XML would pass with this dropped, and the
      // enrichment would silently stop being persisted — which is exactly how
      // the predecessor spent weeks writing nothing.
      const context = createMockContext({
        referencedMessages: [
          {
            referenceNumber: 1,
            discordMessageId: 'msg1',
            discordUserId: 'user1',
            authorUsername: 'user1',
            authorDisplayName: 'User One',
            content: 'Referenced content',
            embeds: '',
            timestamp: '2025-01-01T00:00:00Z',
            locationContext: '<location/>',
          },
        ],
      });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result.durableReferences).toEqual([
        { discordMessageId: 'ref-1', content: 'SENTINEL_DURABLE_REFERENCE' },
      ]);
    });

    it('should not format references when none present', async () => {
      const context = createMockContext({ referencedMessages: [] });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).not.toHaveBeenCalled();
      expect(result.referencedMessagesDescriptions).toBeUndefined();
      expect(result.durableReferences).toEqual([]);
    });

    it('should extract text from references for memory search', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result.referencedMessagesDescriptions).toBe('<references>formatted</references>');
      expect(result.referencedMessagesTextForSearch).toBe('reference text for search');
    });

    it('keeps another channel quote in the search query but not in the memory storage text', async () => {
      (
        mockReferencedMessageFormatter.formatReferencedMessages as ReturnType<typeof vi.fn>
      ).mockResolvedValueOnce({
        formatted: '<references>formatted</references>',
        searchText: 'same channel quote\n\nother channel quote',
        storageText: 'same channel quote',
        durable: [],
      });
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'same channel quote',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ referencedMessages });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result.referencedMessagesTextForSearch).toBe(
        'same channel quote\n\nother channel quote'
      );
      expect(result.referencedMessagesTextForStorage).toBe('same channel quote');
      // The storage scope is this turn's channel, the same one the reference
      // write uses (createMockContext: a guild channel, so not a DM).
      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({
          storageScope: { channelId: 'channel-123', isDm: false },
        })
      );
    });

    it('contributes NOTHING to search when the reference yields empty searchText (stub-only reply)', async () => {
      // A reply to the bot's own message dedups to a content-less stub: the
      // prompt still carries the quote block, but the search query must not —
      // this pinned a real bug where tag-stripping the formatted block fed
      // instruction boilerplate into every reply-shaped embedding query.
      (
        mockReferencedMessageFormatter.formatReferencedMessages as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        formatted: '<references>stub only</references>',
        searchText: '',
        storageText: '',
      });
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: '',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
          isDeduplicated: true,
        },
      ];
      const context = createMockContext({ referencedMessages });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result.referencedMessagesDescriptions).toBe('<references>stub only</references>');
      expect(result.referencedMessagesTextForSearch).toBeUndefined();
      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenCalledWith(
        'formatted user message',
        expect.any(Array),
        undefined,
        undefined
      );
    });

    it('should extract recent history window for context-aware search', async () => {
      const rawHistory = [{ id: 'msg1', content: 'previous' }];
      const context = createMockContext({ rawConversationHistory: rawHistory });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        isGuestMode: false,
        realMessagesEnabled: false,
      });

      expect(mockExtractRecentHistoryWindow).toHaveBeenCalledWith(rawHistory);
    });

    it('should build search query with all components', async () => {
      const preprocessedAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'A cat',
          originalUrl: 'http://example.com/cat.jpg',
          metadata: { url: 'http://example.com/cat.jpg', contentType: 'image/jpeg' },
        },
      ];
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({
        preprocessedAttachments,
        referencedMessages,
        rawConversationHistory: [{ id: 'history1' }],
      });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenCalledWith(
        'formatted user message',
        preprocessedAttachments,
        'reference text for search',
        'recent history window'
      );
      expect(result.searchQuery).toBe('search query');
    });

    it('should pass preprocessed reference attachments to formatter', async () => {
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const preprocessedReferenceAttachments: ProcessedAttachment[] = [
        {
          type: AttachmentType.Image,
          description: 'Reference image',
          originalUrl: 'http://example.com/ref.jpg',
          metadata: { url: 'http://example.com/ref.jpg', contentType: 'image/jpeg' },
        },
      ];
      const context = createMockContext({
        referencedMessages,
        preprocessedReferenceAttachments,
      });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
        userApiKey: 'api-key',
      });

      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        preprocessedReferenceAttachments,
        {
          userApiKey: 'api-key',
          sttDispatch: undefined,
          visionProvider: undefined,
          visionModel: undefined,
          allPersonalityNames: new Set(['Test Bot']),
          carriedByChatLog: new Map(),
          realMessagesEnabled: false,
          storageScope: { channelId: 'channel-123', isDm: false },
        }
      );
    });

    describe('carriedByChatLog (what the chat log already renders for a deduped quote)', () => {
      const IMAGE_DESCRIPTION = 'SENTINEL_HISTORY_VISION: a tabby asleep on a keyboard';

      function dedupedRef(): ReferencedMessage {
        return {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'look at my cat',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '',
          isDeduplicated: true,
        };
      }

      /** The map as the formatter received it. */
      function carriedArg(): Map<string, ReadonlySet<string>> | undefined {
        const call = (
          mockReferencedMessageFormatter.formatReferencedMessages as ReturnType<typeof vi.fn>
        ).mock.calls[0] as [
          unknown,
          unknown,
          unknown,
          unknown,
          { carriedByChatLog?: Map<string, ReadonlySet<string>> },
        ];
        return call[4].carriedByChatLog;
      }

      it('reports the image description history renders for the quoted message', async () => {
        const context = createMockContext({
          referencedMessages: [dedupedRef()],
          rawConversationHistory: [
            {
              id: 'db-row-uuid-1',
              discordMessageId: ['msg1'],
              role: 'user',
              content: 'look at my cat',
              messageMetadata: {
                imageDescriptions: [{ filename: 'cat.png', description: IMAGE_DESCRIPTION }],
              },
            },
          ],
        });

        await processor.processInputs(mockPersonality, mockMessage, context, {
          realMessagesEnabled: false,
          isGuestMode: true,
        });

        expect(carriedArg()?.get('msg1')).toEqual(
          new Set([enrichmentKey('image', IMAGE_DESCRIPTION)])
        );
      });

      it('reports nothing for a deduped quote whose message is not in history', async () => {
        // The time-window dedup path: flagged duplicate, no matching entry. No
        // map entry means no subtraction — the safe default, since there is no
        // chat-log copy to defer to.
        const context = createMockContext({
          referencedMessages: [dedupedRef()],
          rawConversationHistory: [
            {
              id: 'db-row-uuid-2',
              discordMessageId: ['some-other-message'],
              role: 'user',
              content: 'unrelated',
            },
          ],
        });

        await processor.processInputs(mockPersonality, mockMessage, context, {
          realMessagesEnabled: false,
          isGuestMode: true,
        });

        expect(carriedArg()?.has('msg1')).toBe(false);
      });

      it('reports an EMPTY set for a matched entry that renders no enrichment', async () => {
        // Distinct from the miss above: the entry exists and carries nothing, so
        // the quote keeps its media (an empty set subtracts nothing).
        const context = createMockContext({
          referencedMessages: [dedupedRef()],
          rawConversationHistory: [
            {
              id: 'db-row-uuid-1',
              discordMessageId: ['msg1'],
              role: 'user',
              content: 'look at my cat',
            },
          ],
        });

        await processor.processInputs(mockPersonality, mockMessage, context, {
          realMessagesEnabled: false,
          isGuestMode: true,
        });

        expect(carriedArg()?.get('msg1')).toEqual(new Set());
      });
    });

    it('should return complete ProcessedInputs structure', async () => {
      const context = createMockContext();

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      expect(result).toHaveProperty('processedAttachments');
      expect(result).toHaveProperty('userMessage');
      expect(result).toHaveProperty('searchQuery');
      expect(result.userMessage).toBe('formatted user message');
      expect(result.searchQuery).toBe('search query');
    });

    it('withholds main userApiKey and passes visionUnavailable: true when visionAuth is unavailable', async () => {
      const attachments = [
        {
          url: 'https://cdn.discordapp.com/attachments/1/2/photo.png',
          name: 'photo.png',
          contentType: 'image/png',
          size: 1024,
        },
      ];
      const referencedMessages: ReferencedMessage[] = [
        {
          referenceNumber: 1,
          discordMessageId: 'msg1',
          discordUserId: 'user1',
          authorUsername: 'user1',
          authorDisplayName: 'User One',
          content: 'Referenced content',
          embeds: '',
          timestamp: '2025-01-01T00:00:00Z',
          locationContext: '<location/>',
        },
      ];
      const context = createMockContext({ attachments, referencedMessages });

      await processor.processInputs(mockPersonality, mockMessage, context, {
        isGuestMode: false,
        userApiKey: 'main-z.ai-key',
        visionAuth: { unavailable: true },
        realMessagesEnabled: false,
      });

      expect(mockProcessAttachments).toHaveBeenCalledWith(
        attachments,
        mockPersonality,
        expect.objectContaining({
          userApiKey: undefined,
          visionProvider: undefined,
          model: undefined,
          visionUnavailable: true,
        })
      );
      expect(mockReferencedMessageFormatter.formatReferencedMessages).toHaveBeenCalledWith(
        referencedMessages,
        mockPersonality,
        false,
        undefined,
        expect.objectContaining({
          userApiKey: undefined,
          visionProvider: undefined,
          visionModel: undefined,
          visionUnavailable: true,
        })
      );
    });
  });

  describe('query-fold gate (conditional recent-history fold)', () => {
    const mockMessage: MessageContent = 'Hello, how are you?';
    const mockPersonality = createMockPersonality();

    it('folds the recent history window when the unfolded query is content-poor', async () => {
      // Unfolded query "poke" (1 content word) → below the gate threshold → fold.
      (mockPromptBuilder.buildSearchQuery as ReturnType<typeof vi.fn>)
        .mockReturnValueOnce('poke')
        .mockReturnValueOnce('recent history window\n\npoke');
      const context = createMockContext({ rawConversationHistory: [{ id: 'history1' }] });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      // The window is extracted from the raw history and crosses the builder seam.
      expect(mockExtractRecentHistoryWindow).toHaveBeenCalledWith(context.rawConversationHistory);
      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenNthCalledWith(
        1,
        'formatted user message',
        [],
        undefined,
        undefined
      );
      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenNthCalledWith(
        2,
        'formatted user message',
        [],
        undefined,
        'recent history window'
      );
      expect(result.searchQuery).toBe('recent history window\n\npoke');
    });

    it('embeds the query bare when the unfolded query is content-rich', async () => {
      const richQuery =
        'the echo was a technical bug in the message pipeline, not an intentional repeat of your reply';
      (mockPromptBuilder.buildSearchQuery as ReturnType<typeof vi.fn>).mockReturnValueOnce(
        richQuery
      );
      const context = createMockContext({ rawConversationHistory: [{ id: 'history1' }] });

      const result = await processor.processInputs(mockPersonality, mockMessage, context, {
        realMessagesEnabled: false,
        isGuestMode: false,
      });

      // No fold: the window is never extracted, the builder is called exactly once
      // with no window, and the bare query ships as-is.
      expect(mockExtractRecentHistoryWindow).not.toHaveBeenCalled();
      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenCalledTimes(1);
      expect(mockPromptBuilder.buildSearchQuery).toHaveBeenCalledWith(
        'formatted user message',
        [],
        undefined,
        undefined
      );
      expect(result.searchQuery).toBe(richQuery);
    });
  });
});
