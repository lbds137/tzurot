/**
 * Tests for LongTermMemoryService
 *
 * Tests long-term memory storage with pgvector integration,
 * pending memory fallback, and error handling.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ExtractionTrigger } from './extraction/ExtractionTrigger.js';
import { LongTermMemoryService } from './LongTermMemoryService.js';
import type { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { ConversationContext } from './ConversationalRAGTypes.js';
import { deterministicMemoryUuid } from '@tzurot/common-types/constants/memory';
import { splitTextByTokens } from '@tzurot/common-types/utils/textChunker';
import { plannedMemoryIds } from './memoryRowIds.js';

// A pass-through spy, so one test can make the derivation fail.
vi.mock('./memoryRowIds.js', async () => {
  const actual = await vi.importActual<typeof import('./memoryRowIds.js')>('./memoryRowIds.js');
  return {
    memoryRowId: actual.memoryRowId,
    plannedMemoryIds: vi.fn(actual.plannedMemoryIds),
  };
});

// Mock Prisma client (injected via constructor)
const mockPendingMemoryCreate = vi.fn();
const mockPendingMemoryDelete = vi.fn();
const mockPendingMemoryUpdate = vi.fn();
const mockPersonaFindUnique = vi.fn();
// The deleted-turn guard's read; the default resolves no rows (no history row is not a deletion).
const mockQueryRaw = vi.fn();

const mockPrismaClient = {
  persona: {
    findUnique: mockPersonaFindUnique,
  },
  pendingMemory: {
    create: mockPendingMemoryCreate,
    deleteMany: mockPendingMemoryDelete,
    updateMany: mockPendingMemoryUpdate,
  },
  $queryRaw: mockQueryRaw,
} as unknown as PrismaClient;

// Mock dependencies
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

describe('LongTermMemoryService', () => {
  let service: LongTermMemoryService;
  let mockMemoryManager: PgvectorMemoryAdapter;

  const testPersonality: LoadedPersonality = {
    id: 'personality-1',
    slug: 'test-bot',
    ownerId: 'owner-uuid-test',
    name: 'TestBot',
    systemPrompt: 'You are a test bot',
    characterInfo: 'Test character',
    personalityTraits: 'Helpful',
    displayName: 'Test Bot',
    model: 'gpt-4',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 2000,
    contextWindowTokens: 8000,
    voiceEnabled: false,
  };

  const baseContext: ConversationContext = {
    userId: 'user-1',
    channelId: 'channel-1',
    serverId: 'server-1',
  };

  beforeEach(() => {
    // Create mock memory manager
    mockMemoryManager = {
      addMemory: vi.fn().mockResolvedValue(['mem-1']),
    } as unknown as PgvectorMemoryAdapter;

    // Reset all mocks
    vi.clearAllMocks();
    mockPersonaFindUnique.mockReset();
    mockPersonaFindUnique.mockResolvedValue({ id: 'persona-1' });
    mockPendingMemoryCreate.mockResolvedValue({ id: 'pending-1' });
    mockPendingMemoryDelete.mockResolvedValue({ count: 1 });
    mockPendingMemoryUpdate.mockResolvedValue(undefined);
    mockQueryRaw.mockResolvedValue([]);

    service = new LongTermMemoryService(mockPrismaClient, mockMemoryManager);
  });

  describe('constructor', () => {
    it('should accept memory manager', () => {
      const serviceWithManager = new LongTermMemoryService(mockPrismaClient, mockMemoryManager);
      expect(serviceWithManager).toBeInstanceOf(LongTermMemoryService);
    });

    it('should work without memory manager', () => {
      const serviceWithoutManager = new LongTermMemoryService(mockPrismaClient);
      expect(serviceWithoutManager).toBeInstanceOf(LongTermMemoryService);
    });
  });

  describe('storeInteraction', () => {
    it('should return early when memory manager is undefined', async () => {
      const serviceWithoutManager = new LongTermMemoryService(mockPrismaClient);

      await serviceWithoutManager.storeInteraction({
        personality: testPersonality,
        userMessage: 'User message',
        aiResponse: 'AI response',
        context: baseContext,
        personaId: 'persona-1',
      });

      // Should not create pending memory or attempt storage
      expect(mockPendingMemoryCreate).not.toHaveBeenCalled();
    });

    it('hands the pending row id to the memory insert', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({ text: '{user}: Hello\n{assistant}: Hi there!' }),
        { pendingMemoryId: 'pending-1' }
      );
    });

    it('should successfully store interaction to vector database', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: baseContext,
        personaId: 'persona-1',
      });

      // Should create pending memory
      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          personaId: 'persona-1',
          personalityId: 'personality-1',
          text: '{user}: Hello\n{assistant}: Hi there!',
          attempts: 0,
        }),
      });

      // Should store to vector database
      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        {
          text: '{user}: Hello\n{assistant}: Hi there!',
          metadata: expect.objectContaining({
            personaId: 'persona-1',
            personalityId: 'personality-1',
            summaryType: 'conversation',
          }),
        },
        { pendingMemoryId: 'pending-1' }
      );

      // Should delete pending memory on success
      expect(mockPendingMemoryDelete).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
      });
    });

    it('should use personal canonScope when no sessionId', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            canonScope: 'personal',
          }),
        }),
      });
    });

    it('should use session canonScope when sessionId present', async () => {
      const contextWithSession = {
        ...baseContext,
        sessionId: 'session-1',
      };

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: contextWithSession,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            canonScope: 'session',
            sessionId: 'session-1',
          }),
        }),
      });
    });

    it('should use dm contextType when no channelId', async () => {
      const dmContext: ConversationContext = {
        userId: 'user-1',
      };

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: dmContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            contextType: 'dm',
          }),
        }),
      });
    });

    it('should use channel contextType when channelId present', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            contextType: 'channel',
            channelId: 'channel-1',
          }),
        }),
      });
    });

    it('should include serverId and guildId in metadata', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            serverId: 'server-1',
            guildId: 'server-1',
          }),
        }),
      });
    });

    it('should format interaction text with user/assistant tokens', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'What is the weather?',
        aiResponse: 'It is sunny today.',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          text: '{user}: What is the weather?\n{assistant}: It is sunny today.',
        }),
      });
    });

    describe('returned ids', () => {
      const opts = {
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      };

      it('returns the written memory ids and no pending id after a successful store', async () => {
        mockMemoryManager.addMemory = vi.fn().mockResolvedValue(['chunk-a', 'chunk-b']);

        await expect(service.storeInteraction(opts)).resolves.toEqual({
          memoryIds: ['chunk-a', 'chunk-b'],
          pendingIds: [],
        });
        expect(mockPendingMemoryDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } });
      });

      it('returns the surviving pending id and the planned memory id when the vector store fails', async () => {
        mockMemoryManager.addMemory = vi.fn().mockRejectedValue(new Error('down'));

        await expect(service.storeInteraction(opts)).resolves.toEqual({
          memoryIds: [
            deterministicMemoryUuid(
              'persona-1',
              'personality-1',
              '{user}: Message\n{assistant}: Response'
            ),
          ],
          pendingIds: ['pending-1'],
        });
      });

      it('reports every chunk id of an oversized text that failed to store', async () => {
        mockMemoryManager.addMemory = vi.fn().mockRejectedValue(new Error('down'));
        const userMessage = 'a long sentence about nothing in particular. '.repeat(2000);
        const text = `{user}: ${userMessage}\n{assistant}: Response`;
        const { chunks } = splitTextByTokens(text);
        expect(chunks.length).toBeGreaterThan(1);

        const result = await service.storeInteraction({ ...opts, userMessage });

        expect(result?.memoryIds).toEqual(
          chunks.map((chunk, i) =>
            deterministicMemoryUuid('persona-1', 'personality-1', `${chunk}::chunk::${i}`)
          )
        );
      });

      it('still reports the pending id when the planned ids cannot be derived', async () => {
        mockMemoryManager.addMemory = vi.fn().mockRejectedValue(new Error('down'));
        vi.mocked(plannedMemoryIds).mockImplementationOnce(() => {
          throw new Error('tokenizer');
        });

        await expect(service.storeInteraction(opts)).resolves.toEqual({
          memoryIds: [],
          pendingIds: ['pending-1'],
        });
      });

      it('keeps the written ids when a later step fails', async () => {
        mockPendingMemoryDelete.mockRejectedValue(new Error('db down'));

        await expect(service.storeInteraction(opts)).resolves.toEqual({
          memoryIds: ['mem-1'],
          pendingIds: ['pending-1'],
        });
      });

      it('returns null when storage is disabled', async () => {
        await expect(
          new LongTermMemoryService(mockPrismaClient).storeInteraction(opts)
        ).resolves.toBeNull();
      });

      it('returns null when the pending row cannot even be created', async () => {
        mockPendingMemoryCreate.mockRejectedValue(new Error('db down'));

        await expect(service.storeInteraction(opts)).resolves.toBeNull();
      });
    });

    it('should update pending memory on vector storage failure', async () => {
      const storageError = new Error('Vector storage failed');
      mockMemoryManager.addMemory = vi.fn().mockRejectedValue(storageError);

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      // Should create pending memory
      expect(mockPendingMemoryCreate).toHaveBeenCalled();

      // Should NOT delete pending memory
      expect(mockPendingMemoryDelete).not.toHaveBeenCalled();

      // Should update pending memory with error
      expect(mockPendingMemoryUpdate).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: {
          attempts: { increment: 1 },
          lastAttemptAt: expect.any(Date),
          error: 'Vector storage failed',
        },
      });
    });

    it('should handle non-Error objects in failure', async () => {
      mockMemoryManager.addMemory = vi.fn().mockRejectedValue('String error');

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryUpdate).toHaveBeenCalledWith({
        where: { id: 'pending-1' },
        data: expect.objectContaining({
          error: 'String error',
        }),
      });
    });

    it('should not throw when vector storage fails', async () => {
      mockMemoryManager.addMemory = vi.fn().mockRejectedValue(new Error('Storage failed'));

      // Should not throw
      await expect(
        service.storeInteraction({
          personality: testPersonality,
          userMessage: 'Message',
          aiResponse: 'Response',
          context: baseContext,
          personaId: 'persona-1',
        })
      ).resolves.not.toThrow();
    });

    it('should handle pending memory update failure gracefully', async () => {
      mockMemoryManager.addMemory = vi.fn().mockRejectedValue(new Error('Storage failed'));
      mockPendingMemoryUpdate.mockRejectedValue(new Error('Update failed'));

      // Should not throw even when both storage and update fail
      await expect(
        service.storeInteraction({
          personality: testPersonality,
          userMessage: 'Message',
          aiResponse: 'Response',
          context: baseContext,
          personaId: 'persona-1',
        })
      ).resolves.not.toThrow();
    });

    it('should include timestamp in metadata', async () => {
      const beforeTime = Date.now();

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: baseContext,
        personaId: 'persona-1',
      });

      const afterTime = Date.now();

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            createdAt: expect.any(Number),
          }),
        }),
      });

      // Verify timestamp is reasonable
      const callArgs = mockPendingMemoryCreate.mock.calls[0][0];
      const createdAt = callArgs.data.metadata.createdAt;
      expect(createdAt).toBeGreaterThanOrEqual(beforeTime);
      expect(createdAt).toBeLessThanOrEqual(afterTime);
    });

    it('should handle empty sessionId as missing', async () => {
      const contextWithEmptySession = {
        ...baseContext,
        sessionId: '',
      };

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: contextWithEmptySession,
        personaId: 'persona-1',
      });

      // Empty sessionId should be treated as personal, not session
      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            canonScope: 'personal',
          }),
        }),
      });
    });

    it('should handle empty channelId as DM', async () => {
      const contextWithEmptyChannel = {
        ...baseContext,
        channelId: '',
      };

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Message',
        aiResponse: 'Response',
        context: contextWithEmptyChannel,
        personaId: 'persona-1',
      });

      expect(mockPendingMemoryCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            contextType: 'dm',
          }),
        }),
      });
    });
  });

  describe('source-turn linkage (memory-architecture Phase 0)', () => {
    it('stamps the triggering message id into metadata.messageIds', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: { ...baseContext, triggerMessageId: '810000000000000042' },
        personaId: 'persona-1',
      });

      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ messageIds: ['810000000000000042'] }),
        }),
        { pendingMemoryId: 'pending-1' }
      );
    });

    it('stamps an empty linkage when no trigger id is available', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ messageIds: [] }),
        }),
        { pendingMemoryId: 'pending-1' }
      );
    });
  });

  describe('extraction trigger tail', () => {
    it('records the episode after a successful store (fire-and-forget)', async () => {
      const recordEpisode = vi.fn().mockResolvedValue(undefined);
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      await withTrigger.storeInteraction({
        personality: testPersonality,
        userMessage: 'hello',
        aiResponse: 'hi there',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(recordEpisode).toHaveBeenCalledTimes(1);
      expect(recordEpisode).toHaveBeenCalledWith('channel-1', 'personality-1', expect.any(String));
    });

    it('does NOT record when vector storage failed', async () => {
      const recordEpisode = vi.fn();
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      vi.mocked(mockMemoryManager.addMemory).mockRejectedValue(new Error('pgvector down'));
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      await withTrigger.storeInteraction({
        personality: testPersonality,
        userMessage: 'hello',
        aiResponse: 'hi',
        context: baseContext,
        personaId: 'persona-1',
      });

      expect(recordEpisode).not.toHaveBeenCalled();
    });

    it('a rejecting trigger never fails the store call', async () => {
      const recordEpisode = vi.fn().mockRejectedValue(new Error('redis down'));
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      await expect(
        withTrigger.storeInteraction({
          personality: testPersonality,
          userMessage: 'hello',
          aiResponse: 'hi',
          context: baseContext,
          personaId: 'persona-1',
        })
      ).resolves.toEqual({ memoryIds: ['mem-1'], pendingIds: [] });
    });
  });

  describe('deleted-turn guard', () => {
    const DELETED_ROW = { id: 'row-1', deleted_at: new Date('2026-01-02T00:00:00Z') };
    const turnContext: ConversationContext = {
      ...baseContext,
      triggerMessageId: '810000000000000042',
    };
    const storeOptions = {
      personality: testPersonality,
      userMessage: 'Hello',
      aiResponse: 'Hi there!',
      context: turnContext,
      personaId: 'persona-1',
    };

    it('stores nothing for a deleted turn: pending row deleted by id, no episode', async () => {
      mockQueryRaw.mockResolvedValue([DELETED_ROW]);
      // deletePendings reads { count } from deleteMany, as Prisma returns it.
      mockPendingMemoryDelete.mockResolvedValueOnce({ count: 1 });
      const recordEpisode = vi.fn().mockResolvedValue(undefined);
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      const result = await withTrigger.storeInteraction(storeOptions);

      expect(mockMemoryManager.addMemory).not.toHaveBeenCalled();
      expect(mockPendingMemoryDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } });
      expect(recordEpisode).not.toHaveBeenCalled();
      expect(result).toBeNull();
    });

    it('asks the guard with the persona, personality and trigger id', async () => {
      await service.storeInteraction(storeOptions);

      expect(mockQueryRaw).toHaveBeenCalledTimes(1);
      const [, ...values] = mockQueryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
      expect(values).toEqual(['persona-1', 'personality-1', ['810000000000000042']]);
    });

    it('stores nothing and keeps the pending row when the guard rejects', async () => {
      mockQueryRaw.mockRejectedValue(new Error('connection lost'));

      const result = await service.storeInteraction(storeOptions);

      expect(mockMemoryManager.addMemory).not.toHaveBeenCalled();
      expect(mockPendingMemoryDelete).not.toHaveBeenCalled();
      expect(mockPendingMemoryUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'pending-1' } })
      );
      expect(result).toEqual(expect.objectContaining({ pendingIds: ['pending-1'] }));
    });

    it('stores a live turn as before', async () => {
      mockQueryRaw.mockResolvedValue([{ id: 'row-1', deleted_at: null }]);

      await service.storeInteraction(storeOptions);

      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(expect.anything(), {
        pendingMemoryId: 'pending-1',
      });
    });

    it('runs the guard after the pending row is created and before the insert', async () => {
      await service.storeInteraction(storeOptions);

      const created = mockPendingMemoryCreate.mock.invocationCallOrder[0] ?? Number.NaN;
      const guarded = mockQueryRaw.mock.invocationCallOrder[0] ?? Number.NaN;
      const inserted = vi.mocked(mockMemoryManager.addMemory).mock.invocationCallOrder[0] ?? NaN;
      expect(created).toBeLessThan(guarded);
      expect(guarded).toBeLessThan(inserted);
    });
  });

  describe('thinkingContent metadata handling', () => {
    it('includes thinkingContent in metadata when non-empty', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'User message',
        aiResponse: 'AI response',
        context: baseContext,
        personaId: 'persona-1',
        thinkingContent: 'Internal reasoning trace',
      });

      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        {
          text: '{user}: User message\n{assistant}: AI response',
          metadata: expect.objectContaining({
            thinkingContent: 'Internal reasoning trace',
          }),
        },
        { pendingMemoryId: 'pending-1' }
      );
    });

    it('omits thinkingContent when empty or whitespace-only', async () => {
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'User message',
        aiResponse: 'AI response',
        context: baseContext,
        personaId: 'persona-1',
        thinkingContent: '   \n\t  ',
      });

      const callArg = vi.mocked(mockMemoryManager.addMemory).mock.calls[0]?.[0];
      expect(callArg?.metadata).not.toHaveProperty('thinkingContent');
    });
  });

  describe('deleted-persona guard', () => {
    const storeOptions = {
      personality: testPersonality,
      userMessage: 'Hello',
      aiResponse: 'Hi there!',
      context: baseContext,
      personaId: 'persona-1',
    };

    it('skips pending row, addMemory, and episode tail when persona is missing before store', async () => {
      mockPersonaFindUnique.mockResolvedValue(null);
      const recordEpisode = vi.fn().mockResolvedValue(undefined);
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      const result = await withTrigger.storeInteraction(storeOptions);

      expect(result).toBeNull();
      expect(mockPersonaFindUnique).toHaveBeenCalledWith({
        where: { id: 'persona-1' },
        select: { id: true },
      });
      expect(mockPendingMemoryCreate).not.toHaveBeenCalled();
      expect(mockMemoryManager.addMemory).not.toHaveBeenCalled();
      expect(recordEpisode).not.toHaveBeenCalled();
    });

    it('drops the pending row without updateMany when persona disappears between create and addMemory failure', async () => {
      mockPersonaFindUnique.mockResolvedValueOnce({ id: 'persona-1' }).mockResolvedValueOnce(null);
      vi.mocked(mockMemoryManager.addMemory).mockRejectedValueOnce(new Error('FK violation'));

      const result = await service.storeInteraction(storeOptions);

      expect(result).toBeNull();
      expect(mockPendingMemoryDelete).toHaveBeenCalledWith({ where: { id: 'pending-1' } });
      expect(mockPendingMemoryUpdate).not.toHaveBeenCalled();
    });

    it('falls back to recordPendingFailure when persona lookup throws transiently during catch', async () => {
      mockPersonaFindUnique
        .mockResolvedValueOnce({ id: 'persona-1' })
        .mockRejectedValueOnce(new Error('transient db outage'));
      vi.mocked(mockMemoryManager.addMemory).mockRejectedValueOnce(new Error('storage failed'));

      const result = await service.storeInteraction(storeOptions);

      expect(mockPendingMemoryDelete).not.toHaveBeenCalled();
      expect(mockPendingMemoryUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'pending-1' },
          data: expect.objectContaining({ error: 'storage failed' }),
        })
      );
      expect(result).toEqual(expect.objectContaining({ pendingIds: ['pending-1'] }));
    });

    it('returns memoryIds and skips episode tail when pending row was concurrently deleted before post-store cleanup', async () => {
      mockPendingMemoryDelete.mockResolvedValueOnce({ count: 0 });
      const recordEpisode = vi.fn().mockResolvedValue(undefined);
      const trigger = { recordEpisode } as unknown as ExtractionTrigger;
      const withTrigger = new LongTermMemoryService(mockPrismaClient, mockMemoryManager, trigger);

      const result = await withTrigger.storeInteraction(storeOptions);

      expect(result).toEqual({ memoryIds: ['mem-1'], pendingIds: [] });
      expect(recordEpisode).not.toHaveBeenCalled();
    });
  });
});
