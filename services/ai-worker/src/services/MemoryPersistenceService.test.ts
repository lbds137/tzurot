/**
 * Tests for MemoryPersistenceService
 *
 * Unit tests for memory storage, deferred storage, and content embedding building.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MemoryPersistenceService } from './MemoryPersistenceService.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { LongTermMemoryService } from './LongTermMemoryService.js';
import type { MemoryRetriever } from './MemoryRetriever.js';
import type { ConversationContext } from './ConversationalRAGTypes.js';

describe('MemoryPersistenceService', () => {
  let service: MemoryPersistenceService;
  let mockLongTermMemory: LongTermMemoryService;
  let mockMemoryRetriever: MemoryRetriever;

  const createMockPersonality = (overrides = {}): LoadedPersonality => ({
    id: 'personality-123',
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

    mockLongTermMemory = {
      storeInteraction: vi.fn().mockResolvedValue(undefined),
    } as unknown as LongTermMemoryService;

    mockMemoryRetriever = {
      resolvePersonaForMemory: vi.fn().mockResolvedValue({ personaId: 'persona-uuid-123' }),
    } as unknown as MemoryRetriever;

    service = new MemoryPersistenceService(mockLongTermMemory, mockMemoryRetriever);
  });

  describe('buildContentForEmbedding', () => {
    it('should return content as-is when no referenced content', () => {
      const result = service.buildContentForEmbedding('Main content', undefined);

      expect(result).toBe('Main content');
    });

    it('should return content as-is when referenced content is empty', () => {
      const result = service.buildContentForEmbedding('Main content', '');

      expect(result).toBe('Main content');
    });

    it('should append referenced content when present', () => {
      const result = service.buildContentForEmbedding(
        'User question',
        'Previously mentioned: important context'
      );

      expect(result).toBe(
        'User question\n\n[Referenced content: Previously mentioned: important context]'
      );
    });

    it('should handle multiline referenced content', () => {
      const referencedContent = 'Line 1\nLine 2\nLine 3';
      const result = service.buildContentForEmbedding('Question', referencedContent);

      expect(result).toContain('[Referenced content: Line 1\nLine 2\nLine 3]');
    });

    it('should wrap forwarded content and preserve trailing referenced content', () => {
      expect(service.buildContentForEmbedding('Forwarded note', undefined, true)).toBe(
        '[Forwarded content: Forwarded note]'
      );
      expect(service.buildContentForEmbedding('Forwarded note', 'Quoted text', true)).toBe(
        '[Forwarded content: Forwarded note]\n\n[Referenced content: Quoted text]'
      );
      expect(service.buildContentForEmbedding('Normal note', undefined, false)).toBe('Normal note');
      expect(service.buildContentForEmbedding('', undefined, true)).toBe('');
    });
  });

  describe('storeInteraction', () => {
    it('should resolve persona and store interaction', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.storeInteraction({
        personality,
        context,
        contentForStorage: 'User said hello',
        responseContent: 'Bot response',
        referencedMessagesTextForStorage: undefined,
      });

      expect(mockMemoryRetriever.resolvePersonaForMemory).toHaveBeenCalledWith(
        'user-123',
        'personality-123'
      );
      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'User said hello',
          aiResponse: 'Bot response',
          context,
          personaId: 'persona-uuid-123',
          thinkingContent: undefined,
        })
      );
    });

    it('should forward thinkingContent to longTermMemory.storeInteraction', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.storeInteraction({
        personality,
        context,
        contentForStorage: 'User said hello',
        responseContent: 'Bot response',
        referencedMessagesTextForStorage: undefined,
        thinkingContent: 'Step 1: consider greeting',
      });

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'User said hello',
          aiResponse: 'Bot response',
          context,
          personaId: 'persona-uuid-123',
          thinkingContent: 'Step 1: consider greeting',
        })
      );
    });

    it('should include referenced content in embedding', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();

      await service.storeInteraction({
        personality,
        context,
        contentForStorage: 'User question',
        responseContent: 'Bot answer',
        referencedMessagesTextForStorage: 'Referenced: prior message',
      });

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'User question\n\n[Referenced content: Referenced: prior message]',
          aiResponse: 'Bot answer',
          context,
          personaId: 'persona-uuid-123',
          thinkingContent: undefined,
        })
      );
    });

    it('should skip storage when no persona found', async () => {
      vi.mocked(mockMemoryRetriever.resolvePersonaForMemory).mockResolvedValue(null);

      const personality = createMockPersonality();
      const context = createMockContext();

      await service.storeInteraction({
        personality,
        context,
        contentForStorage: 'User content',
        responseContent: 'Response',
        referencedMessagesTextForStorage: undefined,
      });

      expect(mockLongTermMemory.storeInteraction).not.toHaveBeenCalled();
    });

    it('should wrap userMessage as forwarded content when context.isForwarded is true', async () => {
      const personality = createMockPersonality();
      const context = createMockContext({ isForwarded: true });

      await service.storeInteraction({
        personality,
        context,
        contentForStorage: 'Book club at 2pm',
        responseContent: 'Got it!',
        referencedMessagesTextForStorage: 'Prior ref',
      });

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          userMessage: '[Forwarded content: Book club at 2pm]\n\n[Referenced content: Prior ref]',
        })
      );
    });
  });

  describe('buildDeferredMemoryData', () => {
    it('should build deferred data with persona resolved', async () => {
      const context = createMockContext();

      const result = await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-123',
        contentForStorage: 'User content',
        responseContent: 'Response content',
        referencedMessagesTextForStorage: undefined,
      });

      expect(result).toEqual({
        contentForEmbedding: 'User content',
        responseContent: 'Response content',
        personaId: 'persona-uuid-123',
      });
    });

    it('should include thinkingContent when provided', async () => {
      const context = createMockContext();

      const result = await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-123',
        contentForStorage: 'User content',
        responseContent: 'Response content',
        referencedMessagesTextForStorage: undefined,
        thinkingContent: 'Deferred reasoning trace',
      });

      expect(result).toEqual({
        contentForEmbedding: 'User content',
        responseContent: 'Response content',
        personaId: 'persona-uuid-123',
        thinkingContent: 'Deferred reasoning trace',
      });
    });

    it('should omit thinkingContent when trace is empty or whitespace-only', async () => {
      const context = createMockContext();

      for (const thinkingContent of ['', '   \n\t  ']) {
        const result = await service.buildDeferredMemoryData({
          context,
          personalityId: 'personality-123',
          contentForStorage: 'User content',
          responseContent: 'Response content',
          referencedMessagesTextForStorage: undefined,
          thinkingContent,
        });

        expect(result).toEqual({
          contentForEmbedding: 'User content',
          responseContent: 'Response content',
          personaId: 'persona-uuid-123',
        });
        expect(result).not.toHaveProperty('thinkingContent');
      }
    });

    it('should include referenced content in embedding', async () => {
      const context = createMockContext();

      const result = await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-123',
        contentForStorage: 'Question',
        responseContent: 'Answer',
        referencedMessagesTextForStorage: 'Referenced text',
      });

      expect(result?.contentForEmbedding).toBe('Question\n\n[Referenced content: Referenced text]');
    });

    it('should wrap contentForEmbedding as forwarded content when context.isForwarded is true', async () => {
      const context = createMockContext({ isForwarded: true });

      const result = await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-123',
        contentForStorage: 'Book club at 2pm',
        responseContent: 'Got it!',
        referencedMessagesTextForStorage: undefined,
      });

      expect(result?.contentForEmbedding).toBe('[Forwarded content: Book club at 2pm]');
    });

    it('should return null when no persona found', async () => {
      vi.mocked(mockMemoryRetriever.resolvePersonaForMemory).mockResolvedValue(null);

      const context = createMockContext();

      const result = await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-123',
        contentForStorage: 'Content',
        responseContent: 'Response',
        referencedMessagesTextForStorage: undefined,
      });

      expect(result).toBeNull();
    });

    it('should call resolvePersonaForMemory with correct arguments', async () => {
      const context = createMockContext({ userId: 'user-456' });

      await service.buildDeferredMemoryData({
        context,
        personalityId: 'personality-789',
        contentForStorage: 'Content',
        responseContent: 'Response',
        referencedMessagesTextForStorage: undefined,
      });

      expect(mockMemoryRetriever.resolvePersonaForMemory).toHaveBeenCalledWith(
        'user-456',
        'personality-789'
      );
    });
  });

  describe('storeDeferredMemory', () => {
    it('should store memory using deferred data', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const deferredData = {
        contentForEmbedding: 'Embedded content',
        responseContent: 'Response',
        personaId: 'persona-uuid-999',
      };

      await service.storeDeferredMemory(personality, context, deferredData);

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'Embedded content',
          aiResponse: 'Response',
          context,
          personaId: 'persona-uuid-999',
          thinkingContent: undefined,
        })
      );
    });

    it('should forward thinkingContent from deferred data', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const deferredData = {
        contentForEmbedding: 'Embedded content',
        responseContent: 'Response',
        personaId: 'persona-uuid-999',
        thinkingContent: 'Deferred trace text',
      };

      await service.storeDeferredMemory(personality, context, deferredData);

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'Embedded content',
          aiResponse: 'Response',
          context,
          personaId: 'persona-uuid-999',
          thinkingContent: 'Deferred trace text',
        })
      );
    });

    it('should use personaId from deferred data, not resolve again', async () => {
      const personality = createMockPersonality();
      const context = createMockContext();
      const deferredData = {
        contentForEmbedding: 'Content',
        responseContent: 'Response',
        personaId: 'already-resolved-persona',
      };

      await service.storeDeferredMemory(personality, context, deferredData);

      // Should not call resolvePersonaForMemory since we have the ID
      expect(mockMemoryRetriever.resolvePersonaForMemory).not.toHaveBeenCalled();
      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality,
          userMessage: 'Content',
          aiResponse: 'Response',
          context,
          personaId: 'already-resolved-persona',
          thinkingContent: undefined,
        })
      );
    });

    it('should work with different personality and context combinations', async () => {
      const personality = createMockPersonality({ id: 'different-personality' });
      const context = createMockContext({
        userId: 'different-user',
        channelId: 'different-channel',
      });
      const deferredData = {
        contentForEmbedding: 'Deferred content',
        responseContent: 'Deferred response',
        personaId: 'deferred-persona',
      };

      await service.storeDeferredMemory(personality, context, deferredData);

      expect(mockLongTermMemory.storeInteraction).toHaveBeenCalledWith(
        expect.objectContaining({
          personality: expect.objectContaining({ id: 'different-personality' }),
          userMessage: 'Deferred content',
          aiResponse: 'Deferred response',
          context: expect.objectContaining({ userId: 'different-user' }),
          personaId: 'deferred-persona',
          thinkingContent: undefined,
        })
      );
    });
  });
});
