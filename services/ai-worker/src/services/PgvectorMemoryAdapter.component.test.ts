/**
 * Component Test: PgvectorMemoryAdapter
 *
 * Tests pgvector operations with REAL database (PGlite in-memory PostgreSQL with pgvector).
 *
 * WHY THIS IS CRITICAL:
 * - PgvectorMemoryAdapter is the core of long-term memory storage
 * - Vector similarity search is complex and easy to break with SQL changes
 * - These tests catch issues that unit tests with mocked Prisma would miss
 * - Ensures INSERT with vectors and similarity search actually work
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';
import { PgvectorMemoryAdapter } from './PgvectorMemoryAdapter.js';
import { type MemoryMetadata } from './PgvectorTypes.js';
import type { IEmbeddingService } from '@tzurot/embeddings';

/**
 * Create a deterministic mock embedding service for testing.
 * Returns consistent 384-dimensional embeddings based on text content.
 * Similar texts produce similar embeddings for testing similarity search.
 */
function createDeterministicEmbeddingService(): IEmbeddingService {
  return {
    initialize: async () => true,
    getEmbedding: async (text: string) => {
      // Create deterministic embedding based on text content
      // Use simple hash-based approach for test consistency
      const embedding = new Float32Array(384);
      for (let i = 0; i < 384; i++) {
        // Generate value based on text characters and position
        const charSum = text.split('').reduce((sum, char, idx) => {
          return sum + char.charCodeAt(0) * ((idx % 10) + 1);
        }, 0);
        embedding[i] = Math.sin((charSum + i) * 0.01) * 0.5 + 0.5;
      }
      // Normalize to unit vector for cosine similarity
      const magnitude = Math.sqrt(embedding.reduce((sum, val) => sum + val * val, 0));
      for (let i = 0; i < 384; i++) {
        embedding[i] /= magnitude;
      }
      return embedding;
    },
    getDimensions: () => 384,
    isServiceReady: () => true,
    shutdown: async () => undefined,
  };
}

describe('PgvectorMemoryAdapter Component Test', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let adapter: PgvectorMemoryAdapter;
  let embeddingService: IEmbeddingService;

  // Test fixture IDs
  const testUserId = '00000000-0000-0000-0000-000000000001';
  const testPersonaId = '00000000-0000-0000-0000-000000000002';
  const testPersonalityId = '00000000-0000-0000-0000-000000000003';

  beforeAll(async () => {
    // Set up PGlite with pgvector extension
    pglite = createTestPGlite();

    // Load the complete schema from the shared schema file
    // This ensures integration tests stay in sync with migrations
    await pglite.exec(loadPGliteSchema());

    // Create Prisma adapter for PGlite
    const pgliteAdapter = new PrismaPGlite(pglite);
    prisma = new PrismaClient({ adapter: pgliteAdapter }) as PrismaClient;

    // Seed test data. User + default persona must be created
    // atomically via the CTE helper (users.default_persona_id is NOT NULL).
    const systemPromptId = '00000000-0000-0000-0000-000000000004';

    await seedUserWithPersona(prisma, {
      userId: testUserId,
      personaId: testPersonaId,
      discordId: '111111111111111111',
      username: 'testuser',
      personaName: 'Test Persona',
      personaPreferredName: 'Tester',
      personaContent: 'A test persona',
    });

    await prisma.$executeRaw`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES (${systemPromptId}::uuid, 'Test Prompt', 'You are a test bot.', NOW())
    `;

    await prisma.$executeRaw`
      INSERT INTO personalities (id, name, display_name, slug, system_prompt_id, character_info, personality_traits, owner_id, updated_at)
      VALUES (${testPersonalityId}::uuid, 'TestBot', 'Test Bot', 'testbot', ${systemPromptId}::uuid, 'Test character', 'Helpful', ${testUserId}::uuid, NOW())
    `;

    // Create embedding service and adapter
    embeddingService = createDeterministicEmbeddingService();
    adapter = new PgvectorMemoryAdapter(prisma, embeddingService);
  }, 60000); // 60 second timeout for PGlite + pgvector WASM initialization

  beforeEach(async () => {
    // Clear memories between tests
    await prisma.$executeRawUnsafe('DELETE FROM memories');
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  describe('addMemory', () => {
    it('should store a memory with vector embedding', async () => {
      const metadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      await adapter.addMemory({
        text: '{user}: Hello, how are you?\n{assistant}: I am doing well, thank you!',
        metadata,
      });

      // Verify memory was stored
      const result = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) as count FROM memories
        WHERE persona_id = ${testPersonaId}::uuid
      `;
      expect(Number(result[0].count)).toBe(1);
    });

    it('should store memory with channel context', async () => {
      const metadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
        channelId: '123456789012345678',
        guildId: '987654321098765432',
      };

      await adapter.addMemory({
        text: '{user}: What is the weather like?\n{assistant}: It looks sunny today!',
        metadata,
      });

      // Verify channel_id was stored
      const result = await prisma.$queryRaw<{ channel_id: string }[]>`
        SELECT channel_id FROM memories
        WHERE persona_id = ${testPersonaId}::uuid
      `;
      expect(result[0].channel_id).toBe('123456789012345678');
    });

    it('should handle duplicate memory storage (idempotent via ON CONFLICT)', async () => {
      const metadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      const text = '{user}: Duplicate test\n{assistant}: Response';

      // Store same memory twice
      await adapter.addMemory({ text, metadata });
      await adapter.addMemory({ text, metadata });

      // Should only have 1 record (ON CONFLICT DO NOTHING)
      const result = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) as count FROM memories
        WHERE persona_id = ${testPersonaId}::uuid
      `;
      expect(Number(result[0].count)).toBe(1);
    });
  });

  describe('queryMemories', () => {
    it('should return empty array for empty database', async () => {
      const results = await adapter.queryMemories('test query', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
      });

      expect(results).toEqual([]);
    });

    it('should find semantically similar memories', async () => {
      // Store memories with different content
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      await adapter.addMemory({
        text: '{user}: I love programming in TypeScript\n{assistant}: TypeScript is great for type safety!',
        metadata: baseMetadata,
      });

      await adapter.addMemory({
        text: '{user}: What is your favorite food?\n{assistant}: I enjoy virtual pizza!',
        metadata: baseMetadata,
      });

      await adapter.addMemory({
        text: '{user}: Tell me about coding\n{assistant}: Coding is writing instructions for computers.',
        metadata: baseMetadata,
      });

      // Query for programming-related content
      // Use low scoreThreshold since our deterministic embeddings aren't semantically meaningful
      // Disable sibling expansion to simplify the test
      const results = await adapter.queryMemories('programming and coding', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.1, // Allow broader matches for test embeddings
        includeSiblings: false, // Skip sibling expansion for simpler test
      });

      // Should return results (with deterministic embeddings)
      expect(results.length).toBeGreaterThan(0);
      expect(results.length).toBeLessThanOrEqual(3);
    });

    it('excludes soft-deleted memories from retrieval (visibility filter)', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      await adapter.addMemory({
        text: '{user}: remember the dragon heist\n{assistant}: The dragon heist was legendary!',
        metadata: baseMetadata,
      });
      await adapter.addMemory({
        text: '{user}: remember the tavern brawl\n{assistant}: That tavern brawl got wild.',
        metadata: baseMetadata,
      });

      // Soft-delete one memory the way every deletion path in the app does.
      await prisma.$executeRaw`
        UPDATE memories SET visibility = 'deleted'
        WHERE content LIKE '%dragon heist%'
      `;

      const results = await adapter.queryMemories('remember the dragon heist tavern', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.1,
        includeSiblings: false,
      });

      expect(results.length).toBeGreaterThan(0);
      for (const doc of results) {
        expect(doc.pageContent).not.toContain('dragon heist');
      }
    });

    it('excludes soft-deleted sibling chunks from expansion', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      // Force chunking with a long text (chunker splits over the token limit),
      // then soft-delete one chunk and verify expansion skips it.
      const longText = `{user}: chronicle of the long voyage\n{assistant}: ${'The ship sailed onward through storm and calm. '.repeat(1600)}`;
      await adapter.addMemory({ text: longText, metadata: baseMetadata });

      const chunkRows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM memories WHERE chunk_group_id IS NOT NULL ORDER BY chunk_index ASC
      `;
      // Hard assertion: the fixture (~75k chars vs the 7500-token chunk limit)
      // must actually chunk. If a threshold change ever stops it chunking,
      // fail loudly rather than silently skip the sibling-exclusion path.
      expect(chunkRows.length).toBeGreaterThan(1);

      await prisma.$executeRaw`
        UPDATE memories SET visibility = 'deleted' WHERE id = ${chunkRows[0].id}::uuid
      `;

      const results = await adapter.queryMemories('chronicle of the long voyage', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.05,
        includeSiblings: true,
      });

      const returnedIds = results.map(r => r.metadata?.id);
      expect(returnedIds).not.toContain(chunkRows[0].id);
    });

    it('should filter by personaId', async () => {
      // Create a second persona using parameterized query
      const otherPersonaId = '00000000-0000-0000-0000-000000000099';
      await prisma.$executeRaw`
        INSERT INTO personas (id, name, content, preferred_name, owner_id, updated_at)
        VALUES (${otherPersonaId}::uuid, 'Other Persona', 'Another persona', 'Other', ${testUserId}::uuid, NOW())
        ON CONFLICT (id) DO NOTHING
      `;

      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      // Store memory for test persona
      await adapter.addMemory({
        text: '{user}: Memory for test persona\n{assistant}: Acknowledged',
        metadata: baseMetadata,
      });

      // Store memory for other persona
      await adapter.addMemory({
        text: '{user}: Memory for other persona\n{assistant}: Acknowledged',
        metadata: { ...baseMetadata, personaId: otherPersonaId },
      });

      // Verify memories were stored
      const memoryCount = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT COUNT(*) as count FROM memories
      `;
      expect(Number(memoryCount[0].count)).toBe(2);

      // Query for test persona only
      // Use low scoreThreshold since our deterministic embeddings aren't semantically meaningful
      // Disable sibling expansion to simplify the test
      const results = await adapter.queryMemories('Memory persona', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.1, // Allow broader matches for test embeddings
        includeSiblings: false, // Skip sibling expansion for simpler test
      });

      // Should only return memories for test persona
      expect(results.length).toBe(1);
      expect(results[0].metadata?.personaId).toBe(testPersonaId);
    });

    it('should respect limit parameter', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      // Store 5 memories
      for (let i = 0; i < 5; i++) {
        await adapter.addMemory({
          text: `{user}: Test message number ${i}\n{assistant}: Response ${i}`,
          metadata: { ...baseMetadata, createdAt: Date.now() + i },
        });
      }

      // Query with limit 2
      // Use low scoreThreshold since our deterministic embeddings aren't semantically meaningful
      const results = await adapter.queryMemories('test message', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 2,
        scoreThreshold: 0.1, // Allow broader matches for test embeddings
        includeSiblings: false, // Skip sibling expansion for simpler test
      });

      expect(results.length).toBeLessThanOrEqual(2);
    });

    it('should return empty array for empty query', async () => {
      const results = await adapter.queryMemories('', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
      });

      expect(results).toEqual([]);
    });
  });

  describe('queryMemoriesWithChannelScoping', () => {
    it('should prioritize channel-scoped memories in waterfall query', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      const targetChannel = '123456789012345678';
      const otherChannel = '234567890123456789';

      // Store memory in target channel
      await adapter.addMemory({
        text: '{user}: Important discussion in target channel\n{assistant}: Noted',
        metadata: { ...baseMetadata, channelId: targetChannel },
      });

      // Store memory in other channel
      await adapter.addMemory({
        text: '{user}: Discussion in other channel\n{assistant}: Noted',
        metadata: { ...baseMetadata, channelId: otherChannel },
      });

      // Store memory with no channel (global)
      await adapter.addMemory({
        text: '{user}: Global discussion about important topics\n{assistant}: Noted',
        metadata: baseMetadata,
      });

      // Query with channel scoping
      // Use low scoreThreshold since our deterministic embeddings aren't semantically meaningful
      // Disable sibling expansion to simplify the test
      const results = await adapter.queryMemoriesWithChannelScoping('discussion', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        channelIds: [targetChannel],
        limit: 10,
        scoreThreshold: 0.1, // Allow broader matches for test embeddings
        includeSiblings: false, // Skip sibling expansion for simpler test
      });

      // Should return results
      expect(results.length).toBeGreaterThan(0);

      // First result should be from target channel (if any channel results exist)
      const channelResults = results.filter(r => r.metadata?.channelId === targetChannel);
      if (channelResults.length > 0) {
        // Channel results should appear first due to waterfall pattern
        const firstChannelIndex = results.findIndex(r => r.metadata?.channelId === targetChannel);
        expect(firstChannelIndex).toBeLessThanOrEqual(results.length / 2);
      }
    });

    it('should fall back to global query when no channelIds provided', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      await adapter.addMemory({
        text: '{user}: Some content\n{assistant}: Response',
        metadata: baseMetadata,
      });

      // Query without channel scoping
      // Use low scoreThreshold since our deterministic embeddings aren't semantically meaningful
      // Disable sibling expansion to simplify the test
      const results = await adapter.queryMemoriesWithChannelScoping('Some content', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.1, // Allow broader matches for test embeddings
        includeSiblings: false, // Skip sibling expansion for simpler test
      });

      expect(results.length).toBe(1);
    });
  });

  describe('retrieval stamp', () => {
    interface RetrievalStampRow {
      last_retrieved_at: Date | null;
      retrieval_count: number | bigint | string;
      updated_at: Date;
    }

    async function readStampRow(): Promise<RetrievalStampRow> {
      const rows = await prisma.$queryRaw<RetrievalStampRow[]>`
        SELECT last_retrieved_at, retrieval_count, updated_at FROM memories
        WHERE persona_id = ${testPersonaId}::uuid
      `;
      return rows[0];
    }

    // The stamp write is fire-and-forget, so the count doesn't land
    // synchronously with the awaited queryMemories call — poll for it
    // rather than asserting immediately after.
    async function waitForStampedRow(): Promise<RetrievalStampRow> {
      for (let attempt = 0; attempt < 200; attempt++) {
        const row = await readStampRow();
        if (Number(row.retrieval_count) === 1) {
          return row;
        }
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      throw new Error('Retrieval stamp never landed within the poll window');
    }

    it('MEM-ARCH-028: a retrieval stamps last_retrieved_at and retrieval_count without moving updated_at', async () => {
      const baseMetadata: MemoryMetadata = {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        createdAt: Date.now(),
        canonScope: 'personal',
        summaryType: 'conversation',
      };

      await adapter.addMemory({
        text: '{user}: hi\n{assistant}: hello',
        metadata: baseMetadata,
      });

      const before = await readStampRow();
      expect(Number(before.retrieval_count)).toBe(0);
      expect(before.last_retrieved_at).toBeNull();

      const results = await adapter.queryMemories('hi hello', {
        personaId: testPersonaId,
        personalityId: testPersonalityId,
        limit: 10,
        scoreThreshold: 0.1,
        includeSiblings: false,
      });
      expect(results.length).toBeGreaterThanOrEqual(1);

      const after = await waitForStampedRow();
      expect(Number(after.retrieval_count)).toBe(1);
      expect(after.last_retrieved_at).not.toBeNull();
      expect(after.updated_at.getTime()).toBe(before.updated_at.getTime());
    });
  });

  describe('addMemory guarded by a pending row', () => {
    const metadata = (): MemoryMetadata => ({
      personaId: testPersonaId,
      personalityId: testPersonalityId,
      createdAt: Date.now(),
      canonScope: 'personal',
    });
    const shortText = '{user}: Remember this.\n{assistant}: Noted.';
    const longText = 'The ship sailed onward through storm and calm. '.repeat(1600);

    const seedPendingRow = async (): Promise<string> => {
      const id = randomUUID();
      await prisma.pendingMemory.create({
        data: {
          id,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text: shortText,
          metadata: {},
        },
      });
      return id;
    };
    const storedCount = (): Promise<number> => prisma.memory.count();

    it('stores nothing when the pending row is gone', async () => {
      await adapter.addMemory(
        { text: shortText, metadata: metadata() },
        { pendingMemoryId: randomUUID() }
      );

      expect(await storedCount()).toBe(0);
    });

    it('stores no chunk when the pending row is gone', async () => {
      const ids = await adapter.addMemory(
        { text: longText, metadata: metadata() },
        { pendingMemoryId: randomUUID() }
      );

      expect(ids.length).toBeGreaterThan(1);
      expect(await storedCount()).toBe(0);
    });

    it('stores while the pending row exists, single and chunked', async () => {
      const pendingMemoryId = await seedPendingRow();

      await adapter.addMemory({ text: shortText, metadata: metadata() }, { pendingMemoryId });
      expect(await storedCount()).toBe(1);

      const chunkIds = await adapter.addMemory(
        { text: longText, metadata: metadata() },
        { pendingMemoryId }
      );
      expect(chunkIds.length).toBeGreaterThan(1);
      expect(await storedCount()).toBe(1 + chunkIds.length);
    });

    it('stores without a pending id', async () => {
      await adapter.addMemory({ text: shortText, metadata: metadata() });

      expect(await storedCount()).toBe(1);
    });

    it('round-trips the nullable columns as null', async () => {
      const [id] = await adapter.addMemory({ text: shortText, metadata: metadata() });

      const row = await prisma.memory.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({
        sessionId: null,
        summaryType: null,
        channelId: null,
        guildId: null,
        chunkGroupId: null,
        chunkIndex: null,
        totalChunks: null,
        thinkingContent: null,
      });
    });

    it('round-trips the nullable columns with values', async () => {
      const values = {
        sessionId: 'session-1',
        summaryType: 'conversation',
        channelId: '222222222222222222',
        guildId: '333333333333333333',
        chunkGroupId: randomUUID(),
        chunkIndex: 1,
        totalChunks: 3,
        thinkingContent: 'A reasoning trace',
      };

      const [id] = await adapter.addMemory(
        { text: shortText, metadata: { ...metadata(), ...values } },
        { pendingMemoryId: await seedPendingRow() }
      );

      const row = await prisma.memory.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject(values);
    });

    it('stores the import columns at their defaults', async () => {
      const [id] = await adapter.addMemory({ text: shortText, metadata: metadata() });

      const row = await prisma.memory.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({
        sourceSystem: 'tzurot-v3',
        isSummarized: false,
        legacyShapesUserId: null,
      });
    });
  });

  describe('healthCheck', () => {
    it('should return true when database is connected', async () => {
      const healthy = await adapter.healthCheck();
      expect(healthy).toBe(true);
    });
  });
});
