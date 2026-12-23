/**
 * Service Test: ConversationRetentionService
 *
 * Tests conversation cleanup and retention with REAL database (PGlite in-memory PostgreSQL).
 * Service tests verify the "plumbing" - database interactions and queries.
 *
 * Key behaviors tested:
 * - Clearing history for a channel + personality
 * - Persona-scoped history clearing
 * - Batch deletion with cursor-based pagination
 * - Old history cleanup
 * - Soft-deleted message cleanup
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { ConversationRetentionService } from './ConversationRetentionService.js';
import { deletePendingMemoriesForMessages } from './memoryDeletionPropagation.js';
import { createTestPGlite, loadPGliteSchema, seedUserWithPersona } from '@tzurot/test-utils';

// Suppress logger noise — the service's createLogger comes from common-types
// (the old '../utils/logger.js' mock was a no-op: nothing imports that path).
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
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
describe('ConversationRetentionService', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;
  let service: ConversationRetentionService;

  // Test fixture IDs (deterministic for reproducibility)
  const testUserId = '00000000-0000-0000-0000-000000000001';
  const testPersonalityId = '00000000-0000-0000-0000-000000000002';
  const testPersonaId = '00000000-0000-0000-0000-000000000003';
  const testChannelId = '123456789012345678';

  beforeAll(async () => {
    // Set up PGlite (in-memory Postgres via WASM) with pgvector extension
    pglite = createTestPGlite();

    // Load and execute the pre-generated schema
    const schemaSql = loadPGliteSchema();
    await pglite.exec(schemaSql);

    // Create Prisma adapter for PGlite
    const adapter = new PrismaPGlite(pglite);

    // Create Prisma client with PGlite adapter
    prisma = new PrismaClient({ adapter }) as PrismaClient;

    // Create service instance
    service = new ConversationRetentionService(prisma);
  }, 30000);

  beforeEach(async () => {
    // Clear tables between tests. Because of the Restrict FK on
    // users.default_persona_id we delete users FIRST — the Cascade on
    // persona.owner_id removes personas in the same statement.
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

    // Create test personality (requires slug, ownerId, characterInfo, personalityTraits)
    await prisma.personality.create({
      data: {
        id: testPersonalityId,
        name: 'TestPersonality',
        slug: 'test-personality',
        ownerId: testUserId,
        characterInfo: 'A test personality for integration testing',
        personalityTraits: 'Helpful and deterministic',
      },
    });

    // Create fresh service instance
    service = new ConversationRetentionService(prisma);

    // Reset message counter for unique IDs
    messageCounter = 0;
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  // Counter to ensure unique IDs across multiple calls
  let messageCounter = 0;

  // Helper to create conversation history entries
  async function createTestMessages(
    count: number,
    options: {
      channelId?: string;
      personalityId?: string;
      personaId?: string;
      createdAt?: Date;
      deletedAt?: Date | null;
      discordMessageId?: string[];
    } = {}
  ): Promise<string[]> {
    const ids: string[] = [];
    const {
      channelId = testChannelId,
      personalityId = testPersonalityId,
      personaId = testPersonaId,
      createdAt = new Date(),
      deletedAt = null,
      discordMessageId = [],
    } = options;

    for (let i = 0; i < count; i++) {
      const id = `00000000-0000-0000-0001-${String(messageCounter++).padStart(12, '0')}`;
      await prisma.conversationHistory.create({
        data: {
          id,
          channelId,
          personalityId,
          personaId,
          role: 'user',
          content: `Test message ${i}`,
          createdAt,
          deletedAt,
          discordMessageId,
        },
      });
      ids.push(id);
    }
    return ids;
  }

  describe('clearHistory', () => {
    it('should delete all messages for a channel+personality', async () => {
      // Arrange: Create test messages
      await createTestMessages(5);

      // Act: Clear history
      const count = await service.clearHistory(testChannelId, testPersonalityId);

      // Assert: All messages deleted
      expect(count).toBe(5);

      // Verify messages are gone
      const remainingMessages = await prisma.conversationHistory.count({
        where: { channelId: testChannelId, personalityId: testPersonalityId },
      });
      expect(remainingMessages).toBe(0);
    });

    it('should only delete messages for specific persona when personaId provided', async () => {
      // Arrange: Create messages for two different personas
      const otherPersonaId = '00000000-0000-0000-0000-000000000099';
      await prisma.persona.create({
        data: {
          id: otherPersonaId,
          name: 'OtherPersona',
          content: 'Other persona content',
          ownerId: testUserId,
        },
      });

      await createTestMessages(3, { personaId: testPersonaId });
      await createTestMessages(2, { personaId: otherPersonaId });

      // Act: Clear history only for testPersonaId
      const count = await service.clearHistory(testChannelId, testPersonalityId, testPersonaId);

      // Assert: Only testPersonaId messages deleted
      expect(count).toBe(3);

      // Verify other persona's messages still exist
      const remainingMessages = await prisma.conversationHistory.count({
        where: { channelId: testChannelId, personaId: otherPersonaId },
      });
      expect(remainingMessages).toBe(2);
    });

    it('should return 0 when no messages to delete', async () => {
      const count = await service.clearHistory(testChannelId, testPersonalityId);
      expect(count).toBe(0);
    });

    /**
     * R8, deletion means deletion: purging the conversation must also retire the
     * memories derived from those turns. Without this, `/history purge` erases
     * the transcript but leaves its memories retrievable, and RAG pulls them
     * straight back into the next prompt — the character still "remembers" a
     * conversation the user just deleted.
     */
    it('soft-deletes memories derived from the purged turns, sparing locked ones', async () => {
      const discordId = '900000000000000501';
      await prisma.conversationHistory.create({
        data: {
          id: '00000000-0000-0000-0002-000000000001',
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: 'user',
          content: 'Something the user later purged',
          discordMessageId: [discordId],
        },
      });
      await prisma.memory.createMany({
        data: [
          {
            id: '00000000-0000-0000-0003-000000000001',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'derived from the purged turn',
            senders: ['tester'],
            messageIds: [discordId],
          },
          {
            id: '00000000-0000-0000-0003-000000000002',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'derived from the purged turn but PINNED',
            senders: ['tester'],
            messageIds: [discordId],
            isLocked: true,
          },
          {
            id: '00000000-0000-0000-0003-000000000003',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'unrelated to the purged turn',
            senders: ['tester'],
            messageIds: ['900000000000000999'],
          },
        ],
      });

      await service.clearHistory(testChannelId, testPersonalityId);

      const byId = new Map(
        (await prisma.memory.findMany({ select: { id: true, visibility: true } })).map(m => [
          m.id,
          m.visibility,
        ])
      );
      expect(byId.get('00000000-0000-0000-0003-000000000001')).toBe('deleted');
      // A pin is explicit curation that outranks source deletion.
      expect(byId.get('00000000-0000-0000-0003-000000000002')).toBe('normal');
      // Propagation is keyed on the deleted turns, not "every memory nearby".
      expect(byId.get('00000000-0000-0000-0003-000000000003')).toBe('normal');
    });

    it('deletes the pending memories of the purged turns and no others', async () => {
      const discordId = '900000000000000701';
      await prisma.pendingMemory.deleteMany();
      await createTestMessages(1, { discordMessageId: [discordId] });
      await prisma.pendingMemory.createMany({
        data: [
          {
            id: '00000000-0000-0000-0006-000000000001',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            text: 'overlapping',
            metadata: { messageIds: [discordId] },
          },
          {
            id: '00000000-0000-0000-0006-000000000002',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            text: 'unrelated',
            metadata: { messageIds: ['900000000000000999'] },
          },
        ],
      });

      await service.clearHistory(testChannelId, testPersonalityId);

      const left = await prisma.pendingMemory.findMany({ select: { text: true }, take: 100 });
      expect(left.map(row => row.text)).toEqual(['unrelated']);
    });

    it('still soft-deletes the memory when the pending delete fails', async () => {
      const discordId = '900000000000000702';
      const memoryId = '00000000-0000-0000-0007-000000000001';
      await prisma.pendingMemory.deleteMany();
      await createTestMessages(1, { discordMessageId: [discordId] });
      await prisma.memory.create({
        data: {
          id: memoryId,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: 'derived from the purged turn',
          senders: ['tester'],
          messageIds: [discordId],
        },
      });
      await prisma.pendingMemory.create({
        data: {
          id: '00000000-0000-0000-0007-000000000002',
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text: 'queued',
          metadata: { messageIds: [discordId] },
        },
      });
      await pglite.exec(`
        CREATE FUNCTION refuse_pending_delete() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER refuse_pending_delete BEFORE DELETE ON pending_memories
          FOR EACH ROW EXECUTE FUNCTION refuse_pending_delete();
      `);

      try {
        await service.clearHistory(testChannelId, testPersonalityId);
      } finally {
        await pglite.exec(`
          DROP TRIGGER refuse_pending_delete ON pending_memories;
          DROP FUNCTION refuse_pending_delete();
        `);
      }

      // The row surviving proves the delete really failed.
      expect(await prisma.pendingMemory.count()).toBe(1);
      const memory = await prisma.memory.findUnique({
        where: { id: memoryId },
        select: { visibility: true },
      });
      expect(memory?.visibility).toBe('deleted');
    });
  });

  describe('pending memory scope of a history purge', () => {
    const sharedDiscordId = '900000000000000703';
    const otherPersonalityId = '00000000-0000-0000-0008-000000000001';
    const otherPersonaId = '00000000-0000-0000-0008-000000000002';

    beforeEach(async () => {
      await prisma.pendingMemory.deleteMany();
      await prisma.personality.create({
        data: {
          id: otherPersonalityId,
          name: 'OtherPersonality',
          slug: 'other-personality',
          ownerId: testUserId,
          characterInfo: 'A second character',
          personalityTraits: 'Quiet',
        },
      });
      await prisma.persona.create({
        data: { id: otherPersonaId, name: 'Other', content: 'Other', ownerId: testUserId },
      });
      // One turn that addressed both characters, plus a second persona's row.
      await createTestMessages(1, { discordMessageId: [sharedDiscordId] });
      await prisma.pendingMemory.createMany({
        data: [
          ['00000000-0000-0000-0008-000000000011', testPersonaId, testPersonalityId, 'a'],
          ['00000000-0000-0000-0008-000000000012', testPersonaId, otherPersonalityId, 'b'],
          ['00000000-0000-0000-0008-000000000013', otherPersonaId, testPersonalityId, 'a2'],
        ].map(([id, personaId, personalityId, text]) => ({
          id,
          personaId,
          personalityId,
          text,
          metadata: { messageIds: [sharedDiscordId] },
        })),
      });
    });

    async function waiting(): Promise<string[]> {
      const rows = await prisma.pendingMemory.findMany({ select: { text: true }, take: 100 });
      return rows.map(row => row.text).sort();
    }

    it('keeps the other character waiting and takes every persona when none is given', async () => {
      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await waiting()).toEqual(['b']);
    });

    it('keeps the other persona waiting when a persona is given', async () => {
      await service.clearHistory(testChannelId, testPersonalityId, testPersonaId);

      expect(await waiting()).toEqual(['a2', 'b']);
    });

    it('takes every character of the message without a scope', async () => {
      await deletePendingMemoriesForMessages(prisma, [sharedDiscordId]);

      expect(await waiting()).toEqual([]);
    });

    let memoryCounter = 0;

    /** A stored memory of the shared message; `content` names it. */
    async function remember(
      content: string,
      data: {
        personaId?: string;
        personalityId?: string;
        isLocked?: boolean;
        chunkGroupId?: string;
        chunkIndex?: number;
        totalChunks?: number;
      } = {}
    ): Promise<void> {
      await prisma.memory.create({
        data: {
          id: `00000000-0000-0000-0009-${String(memoryCounter++).padStart(12, '0')}`,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content,
          senders: ['tester'],
          messageIds: [sharedDiscordId],
          ...data,
        },
      });
    }

    async function stillRemembered(): Promise<string[]> {
      const rows = await prisma.memory.findMany({
        where: { visibility: 'normal' },
        select: { content: true },
        take: 100,
      });
      return rows.map(row => row.content).sort();
    }

    it('keeps the other character’s memory of the same message', async () => {
      await remember('purged');
      await remember('other character', { personalityId: otherPersonalityId });

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await stillRemembered()).toEqual(['other character']);
    });

    it('keeps another persona’s memory when a persona is given', async () => {
      await remember('purged');
      await remember('other persona', { personaId: otherPersonaId });

      await service.clearHistory(testChannelId, testPersonalityId, testPersonaId);

      expect(await stillRemembered()).toEqual(['other persona']);
    });

    it('keeps every chunk of a group with one pinned chunk', async () => {
      const chunkGroupId = '00000000-0000-0000-0008-000000000021';
      const chunk = { chunkGroupId, totalChunks: 2 };
      await remember('pinned chunk', { ...chunk, chunkIndex: 0, isLocked: true });
      await remember('sibling chunk', { ...chunk, chunkIndex: 1 });
      await remember('unchunked');

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await stillRemembered()).toEqual(['pinned chunk', 'sibling chunk']);
    });
  });

  describe('memories of turns without a trigger message', () => {
    const otherPersonalityId = '00000000-0000-0000-000a-000000000001';
    const otherPersonaId = '00000000-0000-0000-000a-000000000002';
    const otherChannelId = '223456789012345678';
    const foreignDiscordId = '900000000000000999';
    /** The reply's history row, a memory stored after it, and one from before it. */
    const REPLY_AT = new Date('2025-01-01T12:00:00Z');
    const STORED_AT = new Date('2025-01-01T12:00:05Z');
    const BEFORE_REPLY = new Date('2025-01-01T11:59:00Z');

    let rowCounter = 0;

    function nextId(): string {
      return `00000000-0000-0000-000b-${String(rowCounter++).padStart(12, '0')}`;
    }

    beforeEach(async () => {
      await prisma.pendingMemory.deleteMany();
      await prisma.personality.create({
        data: {
          id: otherPersonalityId,
          name: 'OtherPersonality',
          slug: 'other-personality',
          ownerId: testUserId,
          characterInfo: 'A second character',
          personalityTraits: 'Quiet',
        },
      });
      await prisma.persona.create({
        data: { id: otherPersonaId, name: 'Other', content: 'Other', ownerId: testUserId },
      });
    });

    /** A weigh-in's reply row: no user row, and no message id on its memory. */
    async function reply(
      data: { personaId?: string; deletedAt?: Date } = {},
      createdAt: Date = REPLY_AT
    ): Promise<void> {
      await prisma.conversationHistory.create({
        data: {
          id: nextId(),
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: 'assistant',
          content: 'A weigh-in reply',
          discordMessageId: ['900000000000000801'],
          createdAt,
          ...data,
        },
      });
    }

    /** A stored weigh-in memory; `content` names it. Returns its id. */
    async function weighIn(
      content: string,
      data: {
        personaId?: string;
        personalityId?: string;
        channelId?: string | null;
        createdAt?: Date;
        messageIds?: string[];
        isSummarized?: boolean;
        visibility?: string;
        type?: string;
        isLocked?: boolean;
        chunkGroupId?: string;
        chunkIndex?: number;
        totalChunks?: number;
      } = {}
    ): Promise<string> {
      const id = nextId();
      await prisma.memory.create({
        data: {
          id,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          channelId: testChannelId,
          content,
          senders: ['tester'],
          messageIds: [],
          createdAt: STORED_AT,
          ...data,
        },
      });
      return id;
    }

    /** A waiting weigh-in memory; `text` names it. */
    async function waitingTurn(
      text: string,
      data: {
        personaId?: string;
        personalityId?: string;
        createdAt?: Date;
        metadata?: { channelId: string; messageIds?: string[] };
      } = {}
    ): Promise<void> {
      await prisma.pendingMemory.create({
        data: {
          id: nextId(),
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text,
          metadata: { channelId: testChannelId, messageIds: [] },
          createdAt: STORED_AT,
          ...data,
        },
      });
    }

    async function remembered(): Promise<string[]> {
      const rows = await prisma.memory.findMany({
        where: { visibility: 'normal' },
        select: { content: true },
        take: 100,
      });
      return rows.map(row => row.content).sort();
    }

    async function stillWaiting(): Promise<string[]> {
      const rows = await prisma.pendingMemory.findMany({ select: { text: true }, take: 100 });
      return rows.map(row => row.text).sort();
    }

    async function factOf(memoryId: string): Promise<string> {
      const id = nextId();
      await prisma.memoryFact.create({
        data: {
          id,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          statement: 'A fact',
          sourceMemoryIds: [memoryId],
        },
      });
      return id;
    }

    async function factVisibility(id: string): Promise<string | undefined> {
      const fact = await prisma.memoryFact.findUnique({
        where: { id },
        select: { visibility: true },
      });
      return fact?.visibility;
    }

    it('retires the memory of a weigh-in and the fact made from it', async () => {
      await reply();
      const swept = await factOf(await weighIn('weigh-in'));
      const kept = await factOf(await weighIn('imported', { isSummarized: true }));

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual(['imported']);
      expect(await factVisibility(swept)).toBe('deleted');
      expect(await factVisibility(kept)).toBe('normal');
    });

    it('keeps a pinned memory and every chunk of a group with one pinned chunk', async () => {
      const pinnedGroup = { chunkGroupId: '00000000-0000-0000-000a-000000000011', totalChunks: 3 };
      const freeGroup = { chunkGroupId: '00000000-0000-0000-000a-000000000012', totalChunks: 2 };
      await reply();
      await weighIn('control');
      await weighIn('pinned', { isLocked: true });
      await weighIn('chunk pinned', { ...pinnedGroup, chunkIndex: 0, isLocked: true });
      await weighIn('chunk sibling 1', { ...pinnedGroup, chunkIndex: 1 });
      await weighIn('chunk sibling 2', { ...pinnedGroup, chunkIndex: 2 });
      await weighIn('control chunk 0', { ...freeGroup, chunkIndex: 0 });
      await weighIn('control chunk 1', { ...freeGroup, chunkIndex: 1 });

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual([
        'chunk pinned',
        'chunk sibling 1',
        'chunk sibling 2',
        'pinned',
      ]);
    });

    it('keeps every memory that is outside the purge in one property', async () => {
      await reply();
      await weighIn('control');
      await weighIn('other channel', { channelId: otherChannelId });
      await weighIn('other character', { personalityId: otherPersonalityId });
      await weighIn('other persona', { personaId: otherPersonaId });
      await weighIn('imported', { isSummarized: true });
      await weighIn('older than the history', { createdAt: BEFORE_REPLY });
      await weighIn('knowledge', { type: 'knowledge' });
      await weighIn('foreign message id', { messageIds: [foreignDiscordId] });

      await service.clearHistory(testChannelId, testPersonalityId, testPersonaId);

      expect(await remembered()).toEqual([
        'foreign message id',
        'imported',
        'knowledge',
        'older than the history',
        'other channel',
        'other character',
        'other persona',
      ]);
    });

    it.each([
      ['no persona', undefined],
      ['an empty-string persona', ''],
    ])('takes every persona with %s', async (_label, personaId) => {
      await reply();
      await reply({ personaId: otherPersonaId });
      await weighIn('first persona');
      await weighIn('second persona', { personaId: otherPersonaId });
      await waitingTurn('first persona waiting');
      await waitingTurn('second persona waiting', { personaId: otherPersonaId });

      await service.clearHistory(testChannelId, testPersonalityId, personaId);

      expect(await remembered()).toEqual([]);
      expect(await stillWaiting()).toEqual([]);
    });

    it('opens the window at a soft-deleted history row', async () => {
      await reply({ deletedAt: new Date() });
      await weighIn('weigh-in');

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual([]);
    });

    it('deletes the waiting weigh-ins of the scope and no others', async () => {
      await reply();
      await waitingTurn('empty message ids');
      await waitingTurn('no message ids key', { metadata: { channelId: testChannelId } });
      await waitingTurn('other channel', {
        metadata: { channelId: otherChannelId, messageIds: [] },
      });
      await waitingTurn('other character', { personalityId: otherPersonalityId });
      await waitingTurn('other persona', { personaId: otherPersonaId });
      await waitingTurn('older than the history', { createdAt: BEFORE_REPLY });

      await service.clearHistory(testChannelId, testPersonalityId, testPersonaId);

      expect(await stillWaiting()).toEqual([
        'older than the history',
        'other channel',
        'other character',
        'other persona',
      ]);
    });

    it('keeps a waiting turn that names a message no purged row has', async () => {
      await reply();
      await waitingTurn('control');
      await waitingTurn('foreign message id', {
        metadata: { channelId: testChannelId, messageIds: [foreignDiscordId] },
      });

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await stillWaiting()).toEqual(['foreign message id']);
    });

    it('touches nothing when the scope has no history rows', async () => {
      await weighIn('weigh-in');
      await waitingTurn('waiting');

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual(['weigh-in']);
      expect(await stillWaiting()).toEqual(['waiting']);

      // The same rows do go once a history row opens the window.
      await reply();
      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual([]);
      expect(await stillWaiting()).toEqual([]);
    });

    it('retires on a repeat the facts of an interrupted purge, with no history left', async () => {
      const fact = await factOf(await weighIn('already forgotten', { visibility: 'deleted' }));
      expect(await factVisibility(fact)).toBe('normal');

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await factVisibility(fact)).toBe('deleted');
    });

    it('keeps a row shaped as the conversation importer writes it', async () => {
      await reply();
      await weighIn('control');
      await weighIn('imported', { channelId: null, isSummarized: false, type: 'memory' });

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual(['imported']);
    });

    it('forgets a memory stamped by a clock running ahead', async () => {
      await reply();
      await weighIn('stamped ahead', { createdAt: new Date(Date.now() + 5 * 60_000) });

      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual([]);
    });

    it('rejects with everything left in place when the memory update fails', async () => {
      await reply();
      await weighIn('weigh-in');
      await waitingTurn('waiting');
      await pglite.exec(`
        CREATE FUNCTION refuse_memory_update() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
        CREATE TRIGGER refuse_memory_update BEFORE UPDATE ON memories
          FOR EACH ROW EXECUTE FUNCTION refuse_memory_update();
      `);

      try {
        await expect(service.clearHistory(testChannelId, testPersonalityId)).rejects.toThrow(
          'refused'
        );
      } finally {
        await pglite.exec(`
          DROP TRIGGER refuse_memory_update ON memories;
          DROP FUNCTION refuse_memory_update();
        `);
      }

      expect(await prisma.conversationHistory.count()).toBe(1);
      expect(await remembered()).toEqual(['weigh-in']);
      // The pending delete ran first in the same transaction, and was rolled back.
      expect(await stillWaiting()).toEqual(['waiting']);
    });

    it('keeps a weigh-in memory when its history row merely ages out', async () => {
      await reply();
      await weighIn('weigh-in');

      expect(await service.cleanupOldHistory(30)).toBe(1);
      expect(await remembered()).toEqual(['weigh-in']);

      // The same memory does go when the user purges.
      await reply();
      await service.clearHistory(testChannelId, testPersonalityId);

      expect(await remembered()).toEqual([]);
    });
  });

  describe('cleanupOldHistory', () => {
    it('should delete messages older than specified days', async () => {
      // Arrange: Create old and new messages
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 100); // 100 days ago

      await createTestMessages(3, { createdAt: oldDate });
      await createTestMessages(2, { createdAt: new Date() }); // Recent

      // Act: Cleanup messages older than 30 days
      const count = await service.cleanupOldHistory(30);

      // Assert: Only old messages deleted
      expect(count).toBe(3);

      // Verify recent messages still exist
      const remainingMessages = await prisma.conversationHistory.count();
      expect(remainingMessages).toBe(2);
    });

    /**
     * The counterpart to the clearHistory propagation test, and the reason the
     * propagation is wired per-caller rather than into the batch deleter: LTM is
     * MEANT to outlive the 30-day conversation window. Propagating here would
     * quietly delete every memory whose source turn simply got old — the exact
     * opposite of what long-term memory is for. The trigger is a user asking for
     * deletion, never the clock.
     */
    it('does NOT retire memories when conversation rows merely age out', async () => {
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 100);
      const discordId = '900000000000000601';
      await prisma.conversationHistory.create({
        data: {
          id: '00000000-0000-0000-0004-000000000001',
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: 'user',
          content: 'An old turn that ages out on schedule',
          discordMessageId: [discordId],
          createdAt: oldDate,
        },
      });
      await prisma.memory.create({
        data: {
          id: '00000000-0000-0000-0005-000000000001',
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: 'long-term memory of an aged-out turn',
          senders: ['tester'],
          messageIds: [discordId],
        },
      });

      const count = await service.cleanupOldHistory(30);

      expect(count).toBe(1);
      const memory = await prisma.memory.findUnique({
        where: { id: '00000000-0000-0000-0005-000000000001' },
        select: { visibility: true },
      });
      expect(memory?.visibility).toBe('normal');
    });

    it('should not delete messages within retention period', async () => {
      // Arrange: Create messages from 10 days ago
      const recentDate = new Date();
      recentDate.setDate(recentDate.getDate() - 10);
      await createTestMessages(5, { createdAt: recentDate });

      // Act: Cleanup messages older than 30 days
      const count = await service.cleanupOldHistory(30);

      // Assert: No messages deleted
      expect(count).toBe(0);

      const remainingMessages = await prisma.conversationHistory.count();
      expect(remainingMessages).toBe(5);
    });
  });

  describe('cleanupSoftDeletedMessages', () => {
    it('should hard delete soft-deleted messages older than specified days', async () => {
      // Arrange: Create soft-deleted messages with old deletedAt
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 100);

      await createTestMessages(4, { deletedAt: oldDate });
      await createTestMessages(2, { deletedAt: null }); // Not soft-deleted

      // Act: Cleanup soft-deleted messages older than 30 days
      const count = await service.cleanupSoftDeletedMessages(30);

      // Assert: Old soft-deleted messages hard deleted
      expect(count).toBe(4);

      // Verify non-soft-deleted messages still exist
      const remainingMessages = await prisma.conversationHistory.count();
      expect(remainingMessages).toBe(2);
    });

    it('should not delete recently soft-deleted messages', async () => {
      // Arrange: Create recently soft-deleted messages
      const recentDate = new Date();
      recentDate.setDate(recentDate.getDate() - 5);

      await createTestMessages(3, { deletedAt: recentDate });

      // Act: Cleanup soft-deleted messages older than 30 days
      const count = await service.cleanupSoftDeletedMessages(30);

      // Assert: No messages deleted
      expect(count).toBe(0);

      const remainingMessages = await prisma.conversationHistory.count();
      expect(remainingMessages).toBe(3);
    });
  });

  describe('batch processing', () => {
    it('should handle large batch deletions with cursor-based pagination', async () => {
      // Arrange: Create more messages than batch size (RETENTION_BATCH_SIZE is 1000)
      // We'll use a smaller number for test speed but verify the count
      const messageCount = 25;
      await createTestMessages(messageCount);

      // Act: Clear all history
      const count = await service.clearHistory(testChannelId, testPersonalityId);

      // Assert: All messages deleted
      expect(count).toBe(messageCount);
    });
  });

  describe('mid-sweep failure (per-batch atomicity contract)', () => {
    /**
     * Wraps a real PrismaClient so the Nth `$transaction` call rejects.
     * All other members (including model delegates) pass through untouched,
     * so committed batches hit the real PGlite database.
     */
    function failNthTransaction(client: PrismaClient, failOn: number): PrismaClient {
      let calls = 0;
      return new Proxy(client, {
        get(target, prop, receiver): unknown {
          if (prop === '$transaction') {
            return (...args: unknown[]): Promise<unknown> => {
              calls += 1;
              if (calls === failOn) {
                return Promise.reject(new Error('simulated mid-sweep failure'));
              }
              return (target.$transaction as (...a: unknown[]) => Promise<unknown>).apply(
                target,
                args
              );
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as PrismaClient;
    }

    it('a batch-2 failure preserves batch 1 (deletes committed) and leaves the rest untouched', async () => {
      // The contract under test: atomicity is PER BATCH. A sweep that dies on
      // batch 2 must leave batch 1 fully committed (its rows deleted) while the
      // unswept remainder is untouched and a later retry can drain it. Unit
      // tests can't verify this: it's transaction-commit behavior, which needs a
      // real database. (Hard deletes are recorded for db-sync by the AFTER
      // DELETE sync_tombstone trigger; that propagation is covered by the
      // DatabaseSyncService sync tests, not here.)
      const BATCH = SYNC_LIMITS.RETENTION_BATCH_SIZE;
      const REMAINDER = 100;
      const oldDate = new Date();
      oldDate.setDate(oldDate.getDate() - 40);

      // Bulk-seed BATCH + REMAINDER rows older than the 30-day cutoff.
      // (createMany, not the per-row helper — 1100 sequential creates is slow.)
      await prisma.conversationHistory.createMany({
        data: Array.from({ length: BATCH + REMAINDER }, (_, i) => ({
          id: `00000000-0000-0000-0002-${String(i).padStart(12, '0')}`,
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: 'user',
          content: `Old message ${i}`,
          createdAt: oldDate,
        })),
      });

      const failingService = new ConversationRetentionService(failNthTransaction(prisma, 2));

      // The sweep dies on batch 2; the service rethrows.
      await expect(failingService.cleanupOldHistory(30)).rejects.toThrow(
        'simulated mid-sweep failure'
      );

      // Batch 1 (BATCH rows, ascending id order) committed: those rows are gone.
      // The REMAINDER rows survive untouched.
      const remaining = await prisma.conversationHistory.count();
      expect(remaining).toBe(REMAINDER);

      // Batch order is `id: 'asc'`, so the first un-swept row (id == BATCH) is
      // the boundary survivor — batch 1 (ids 0..BATCH-1) was deleted, the rest
      // remains for the retry to drain.
      const firstSurvivor = `00000000-0000-0000-0002-${String(BATCH).padStart(12, '0')}`;
      expect(await prisma.conversationHistory.count({ where: { id: firstSurvivor } })).toBe(1);

      // A retry with a healthy client drains the remainder — the partial
      // sweep is recoverable by construction.
      const retried = await service.cleanupOldHistory(30);
      expect(retried).toBe(REMAINDER);
      expect(await prisma.conversationHistory.count()).toBe(0);
    });
  });
});
