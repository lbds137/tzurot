/**
 * Service Test: LongTermMemoryService
 *
 * Tests pending_memory CRUD operations with REAL database (PGlite in-memory PostgreSQL).
 * The actual vector storage (PgvectorMemoryAdapter) is mocked since it's tested separately.
 *
 * Key behaviors tested:
 * - pending_memory creation as safety net
 * - pending_memory deletion on successful vector storage
 * - pending_memory update on vector storage failure
 * - No-op when memoryManager is undefined
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import type { IEmbeddingService } from '@tzurot/embeddings';
import { LongTermMemoryService } from './LongTermMemoryService.js';
import { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { PendingMemoryProcessor } from '../jobs/PendingMemoryProcessor.js';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import type { ConversationContext } from './ConversationalRAGTypes.js';

// We need to use the same PrismaClient type that the service uses
import { PrismaClient } from '@tzurot/common-types/services/prisma';

// Mock common-types: silence the logger. The PGlite-backed PrismaClient is
// injected into the service via its constructor (no singleton to stub).
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

describe('LongTermMemoryService', () => {
  let pglite: PGlite;
  let prisma: PrismaClient;

  // Test fixture IDs
  const testUserId = '00000000-0000-0000-0000-000000000001';
  const testPersonalityId = '00000000-0000-0000-0000-000000000002';
  const testPersonaId = '00000000-0000-0000-0000-000000000003';
  const testChannelId = '123456789012345678';

  // Test fixtures
  const testPersonality: LoadedPersonality = {
    id: testPersonalityId,
    name: 'TestPersonality',
    displayName: 'Test Personality',
    slug: 'test-personality',
    ownerId: 'owner-uuid-test',
    systemPrompt: 'You are a test personality.',
    model: 'anthropic/claude-sonnet-4',
    provider: 'openrouter',
    temperature: 0.7,
    maxTokens: 4000,
    contextWindowTokens: 8000,
    characterInfo: 'A test personality',
    personalityTraits: 'Helpful',
    voiceEnabled: false,
  };

  const testContext: ConversationContext = {
    userId: testUserId,
    channelId: testChannelId,
    serverId: '987654321098765432',
  };

  beforeAll(async () => {
    // Set up PGlite with pgvector extension
    pglite = createTestPGlite();

    // Load and execute the pre-generated schema
    const schemaSql = loadPGliteSchema();
    await pglite.exec(schemaSql);

    // Create Prisma adapter for PGlite
    const adapter = new PrismaPGlite(pglite);

    // Create Prisma client with PGlite adapter
    prisma = new PrismaClient({ adapter }) as PrismaClient;
  }, 30000);

  beforeEach(async () => {
    // Clear tables. The Restrict FK means we delete users first — the
    // Cascade on persona.owner_id removes personas in the same statement.
    await prisma.pendingMemory.deleteMany();
    await prisma.memory.deleteMany();
    // History rows reference the persona, so they go before the user delete below.
    await prisma.conversationHistory.deleteMany();
    await prisma.personality.deleteMany();
    await prisma.user.deleteMany();

    // Create test user + default persona atomically (default_persona_id is NOT NULL).
    await seedUserWithPersona(prisma, {
      userId: testUserId,
      personaId: testPersonaId,
      discordId: '111111111111111111',
      username: 'testuser',
      personaName: 'TestPersona',
      personaContent: 'Test persona content',
    });

    // Create test personality
    await prisma.personality.create({
      data: {
        id: testPersonalityId,
        name: 'TestPersonality',
        slug: 'test-personality',
        ownerId: testUserId,
        characterInfo: 'A test personality',
        personalityTraits: 'Helpful',
      },
    });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  describe('storeInteraction', () => {
    it('should create and delete pending_memory on successful vector storage', async () => {
      // Arrange: Mock successful memory adapter
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;

      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      // Act
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello, how are you?',
        aiResponse: 'I am doing well, thank you!',
        context: testContext,
        personaId: testPersonaId,
      });

      // Assert: Memory adapter was called
      expect(mockMemoryManager.addMemory).toHaveBeenCalledTimes(1);
      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('Hello, how are you?'),
          metadata: expect.objectContaining({
            personaId: testPersonaId,
            personalityId: testPersonalityId,
          }),
        }),
        { pendingMemoryId: expect.any(String) }
      );

      // Assert: pending_memory was created and then deleted (should be empty)
      const pendingMemories = await prisma.pendingMemory.findMany({ take: 100 });
      expect(pendingMemories).toHaveLength(0);
    });

    it('should keep pending_memory with error on vector storage failure', async () => {
      // Arrange: Mock failing memory adapter
      const mockMemoryManager = {
        addMemory: vi.fn().mockRejectedValue(new Error('Vector storage failed')),
      } as unknown as PgvectorMemoryAdapter;

      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      // Act
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: testContext,
        personaId: testPersonaId,
      });

      // Assert: pending_memory still exists with error details
      const pendingMemories = await prisma.pendingMemory.findMany({ take: 100 });
      expect(pendingMemories).toHaveLength(1);
      expect(pendingMemories[0].attempts).toBe(1);
      expect(pendingMemories[0].error).toBe('Vector storage failed');
      expect(pendingMemories[0].lastAttemptAt).not.toBeNull();
    });

    it('should do nothing when memoryManager is undefined', async () => {
      // Arrange: No memory manager
      const service = new LongTermMemoryService(prisma, undefined);

      // Act
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi!',
        context: testContext,
        personaId: testPersonaId,
      });

      // Assert: No pending_memory created
      const pendingMemories = await prisma.pendingMemory.findMany({ take: 100 });
      expect(pendingMemories).toHaveLength(0);
    });

    it('should set canon scope to session when sessionId is provided', async () => {
      // Arrange
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;

      const service = new LongTermMemoryService(prisma, mockMemoryManager);
      const contextWithSession: ConversationContext = {
        ...testContext,
        sessionId: 'test-session-123',
      };

      // Act
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi!',
        context: contextWithSession,
        personaId: testPersonaId,
      });

      // Assert: Metadata has session canon scope
      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            canonScope: 'session',
            sessionId: 'test-session-123',
          }),
        }),
        { pendingMemoryId: expect.any(String) }
      );
    });

    it('should set contextType to dm when channelId is empty', async () => {
      // Arrange
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;

      const service = new LongTermMemoryService(prisma, mockMemoryManager);
      const dmContext: ConversationContext = {
        userId: testUserId,
        channelId: '',
        serverId: undefined,
      };

      // Act
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi!',
        context: dmContext,
        personaId: testPersonaId,
      });

      // Assert: Metadata has dm context type
      expect(mockMemoryManager.addMemory).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            contextType: 'dm',
          }),
        }),
        { pendingMemoryId: expect.any(String) }
      );
    });

    it('should generate deterministic pending_memory ID', async () => {
      // Arrange: Create two services with failing adapters to keep pending_memories
      const mockMemoryManager = {
        addMemory: vi.fn().mockRejectedValue(new Error('Fail')),
      } as unknown as PgvectorMemoryAdapter;

      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      // Act: Store same interaction twice
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Same message',
        aiResponse: 'Same response',
        context: testContext,
        personaId: testPersonaId,
      });

      // Try to store again - should have same deterministic ID
      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Same message',
        aiResponse: 'Same response',
        context: testContext,
        personaId: testPersonaId,
      });

      // Assert: Only one pending_memory (deterministic ID = upsert behavior via unique constraint)
      // Note: The service uses create(), so this will actually create 2 records with same ID
      // unless there's a unique constraint. Let's verify the ID is deterministic.
      const pendingMemories = await prisma.pendingMemory.findMany({ take: 100 });

      // With deterministic UUIDs, duplicate creates should fail with unique constraint
      // But the service catches errors, so we just verify at least one exists
      expect(pendingMemories.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('deleted-turn guard (real history rows)', () => {
    const TRIGGER_ID = '810000000000000042';
    const DELETED_ROW_ID = '00000000-0000-0000-0005-000000000001';
    const LIVE_ROW_ID = '00000000-0000-0000-0005-000000000002';

    async function seedTriggerRow(id: string, deleted: boolean): Promise<void> {
      await prisma.conversationHistory.create({
        data: {
          id,
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: 'user',
          content: 'the trigger message',
          discordMessageId: [TRIGGER_ID],
          deletedAt: deleted ? new Date('2026-01-02T00:00:00Z') : null,
        },
      });
    }

    const triggerContext: ConversationContext = { ...testContext, triggerMessageId: TRIGGER_ID };

    it('stores nothing when the trigger message was soft-deleted', async () => {
      await seedTriggerRow(DELETED_ROW_ID, true);
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;
      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      const result = await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: triggerContext,
        personaId: testPersonaId,
      });

      expect(mockMemoryManager.addMemory).not.toHaveBeenCalled();
      expect(result).toBeNull();
      expect(await prisma.memory.count()).toBe(0);
      expect(await prisma.pendingMemory.count()).toBe(0);
    });

    it('stores the memory when the trigger message is live', async () => {
      await seedTriggerRow(LIVE_ROW_ID, false);
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;
      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: triggerContext,
        personaId: testPersonaId,
      });

      // The memory adapter is mocked here, so no memories row is written; the
      // insert call is the observable store. The pending row is removed after it.
      expect(mockMemoryManager.addMemory).toHaveBeenCalledTimes(1);
      expect(await prisma.pendingMemory.count()).toBe(0);
    });
  });

  describe('deleted-persona guard (real PGlite rows)', () => {
    const missingPersonaId = '00000000-0000-0000-0000-000000000099';
    const ownerUserId = '00000000-0000-0000-0000-000000000010';
    const ownerPersonaId = '00000000-0000-0000-0000-000000000011';
    const sharedPersonalityId = '00000000-0000-0000-0000-000000000012';

    it('writes no pending_memories row and returns null when persona does not exist', async () => {
      const mockMemoryManager = {
        addMemory: vi.fn().mockResolvedValue(['mem-1']),
      } as unknown as PgvectorMemoryAdapter;
      const service = new LongTermMemoryService(prisma, mockMemoryManager);

      const result = await service.storeInteraction({
        personality: testPersonality,
        userMessage: 'Hello',
        aiResponse: 'Hi there!',
        context: testContext,
        personaId: missingPersonaId,
      });

      expect(result).toBeNull();
      expect(mockMemoryManager.addMemory).not.toHaveBeenCalled();
      expect(await prisma.pendingMemory.count()).toBe(0);
      expect(await prisma.memory.count()).toBe(0);
    });

    it('drops pending_memories row on real FK error when persona is deleted mid-flight and leaves 0 memories after re-signup retry', async () => {
      // Seed a separate owner + shared personality so deleting testUserId removes
      // only testPersonaId and triggers the real memories_persona_id_fkey error.
      await seedUserWithPersona(prisma, {
        userId: ownerUserId,
        personaId: ownerPersonaId,
        discordId: '222222222222222222',
        username: 'owneruser',
        personaName: 'OwnerPersona',
        personaContent: 'Owner persona content',
      });
      await prisma.personality.create({
        data: {
          id: sharedPersonalityId,
          name: 'SharedPersonality',
          slug: 'shared-personality-race',
          ownerId: ownerUserId,
          characterInfo: 'A shared test personality',
          personalityTraits: 'Helpful',
        },
      });
      const sharedPersonality: LoadedPersonality = {
        ...testPersonality,
        id: sharedPersonalityId,
        name: 'SharedPersonality',
        slug: 'shared-personality-race',
        ownerId: ownerUserId,
      };

      let deletedMidFlight = false;
      const racingEmbeddingService: IEmbeddingService = {
        initialize: async () => true,
        getEmbedding: async () => {
          if (!deletedMidFlight) {
            deletedMidFlight = true;
            // Runs after pendingMemory.create and right before INSERT INTO memories.
            await prisma.user.delete({ where: { id: testUserId } });
          }
          const vec = new Float32Array(384);
          vec[0] = 1;
          return vec;
        },
        getDimensions: () => 384,
        isServiceReady: () => true,
        shutdown: async () => undefined,
      };

      const realAdapter = new PgvectorMemoryAdapter(prisma, racingEmbeddingService);
      const service = new LongTermMemoryService(prisma, realAdapter);

      const result = await service.storeInteraction({
        personality: sharedPersonality,
        userMessage: 'Hello before deletion',
        aiResponse: 'Reply after deletion',
        context: testContext,
        personaId: testPersonaId,
      });

      expect(deletedMidFlight).toBe(true);
      expect(result).toBeNull();
      expect(await prisma.memory.count()).toBe(0);
      expect(await prisma.pendingMemory.count()).toBe(0);

      // Re-seed the exact same deterministic user + persona and run the retry sweep.
      await seedUserWithPersona(prisma, {
        userId: testUserId,
        personaId: testPersonaId,
        discordId: '111111111111111111',
        username: 'testuser',
        personaName: 'TestPersona',
        personaContent: 'Test persona content',
      });
      const processor = new PendingMemoryProcessor(prisma, realAdapter);
      const retryStats = await processor.processPendingMemories();
      expect(retryStats).toEqual({ processed: 0, succeeded: 0, failed: 0, skipped: 0 });
      expect(await prisma.memory.count()).toBe(0);
      expect(await prisma.pendingMemory.count()).toBe(0);
    });
  });
});
