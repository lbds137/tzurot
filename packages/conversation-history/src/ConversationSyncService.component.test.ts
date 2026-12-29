/**
 * Integration Test: ConversationSyncService
 *
 * Tests conversation sync operations with REAL database (PGlite in-memory PostgreSQL).
 *
 * WHY THIS IS CRITICAL:
 * - ConversationSyncService handles Discord/DB synchronization
 * - Tests verify soft delete and sync lookups
 * - Ensures edit detection and bulk operations work correctly
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import {
  createTestPGlite,
  loadPGliteSchema,
  seedUserWithPersona,
  seededTimestamp,
  FAR_FUTURE_SEED_INDEX,
} from '@tzurot/test-utils';
import { ConversationSyncService } from './ConversationSyncService.js';
import { ConversationHistoryService } from './ConversationHistoryService.js';
import { PROXY_REPOST, SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { MessageRole } from '@tzurot/common-types/constants/message';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { fetchHistory, unexpectedLookup } from './test/componentTestHelpers.js';

describe('ConversationSyncService Integration Test', () => {
  // The judge catches a throwing lookup, so an unwanted one shows only in the count.
  const noLookup = unexpectedLookup();
  afterEach(() => {
    noLookup.assertUnused();
  });

  let prisma: PrismaClient;
  let pglite: PGlite;
  let syncService: ConversationSyncService;
  let historyService: ConversationHistoryService;

  // Test fixture IDs
  const testUserId = '00000000-0000-0000-0000-000000000001';
  const testPersonaId = '00000000-0000-0000-0000-000000000002';
  const testPersonalityId = '00000000-0000-0000-0000-000000000003';
  const testChannelId = '123456789012345678';
  const testGuildId = '987654321098765432';

  beforeAll(async () => {
    // Set up PGlite with pgvector extension (required by schema)
    pglite = createTestPGlite();

    // Load and execute the pre-generated schema from Prisma
    const schemaSql = loadPGliteSchema();
    await pglite.exec(schemaSql);

    // Create Prisma adapter for PGlite
    const adapter = new PrismaPGlite(pglite);

    // Create Prisma client with PGlite adapter
    prisma = new PrismaClient({ adapter }) as PrismaClient;

    // Seed test data. users.default_persona_id is NOT NULL, so
    // we create the user + persona pair atomically via the CTE helper.
    const now = new Date().toISOString();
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

    await prisma.$executeRawUnsafe(`
      INSERT INTO system_prompts (id, name, content, updated_at)
      VALUES ('${systemPromptId}', 'Test Prompt', 'You are a test bot.', '${now}')
    `);

    await prisma.$executeRawUnsafe(`
      INSERT INTO personalities (id, name, slug, system_prompt_id, owner_id, character_info, personality_traits, updated_at)
      VALUES ('${testPersonalityId}', 'TestBot', 'testbot', '${systemPromptId}', '${testUserId}', 'Test bot', 'Helpful', '${now}')
    `);

    // Create service instances
    syncService = new ConversationSyncService(prisma, noLookup.lookup);
    historyService = new ConversationHistoryService(prisma);
  }, 30000); // 30 second timeout for PGlite WASM initialization

  beforeEach(async () => {
    // Clear conversation history between tests. Its deletion fires the
    // sync_tombstone trigger, so clear the ledger afterwards to stay isolated.
    await prisma.$executeRawUnsafe(`DELETE FROM conversation_history`);
    await prisma.$executeRawUnsafe(`DELETE FROM sync_tombstones`);
    await prisma.$executeRawUnsafe(`DELETE FROM persona_personality_digests`);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  describe('softDeleteMessages (single row)', () => {
    it('should soft delete a single message', async () => {
      // Add a message
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Message to delete',
        guildId: testGuildId,
        discordMessageId: 'discord-123',
      });

      // Get the message ID
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const messageId = history[0].id;

      // Soft delete via the production path (the plural is the only writer).
      const result = await syncService.softDeleteMessages([messageId]);

      expect(result).toBe(1);

      // Verify message is soft deleted (deleted_at is set; the @updatedAt bump
      // is what propagates the deletion cross-env via db-sync).
      const rows = await prisma.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM conversation_history WHERE id = ${messageId}::uuid
      `;
      expect(rows[0].deleted_at).not.toBeNull();
    });

    it('no-ops (no phantom row) for a non-existent message', async () => {
      await syncService.softDeleteMessages(['00000000-0000-0000-0000-000000000099']);
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM conversation_history
        WHERE id = ${'00000000-0000-0000-0000-000000000099'}::uuid
      `;
      expect(rows).toHaveLength(0);
    });
  });

  describe('memory deletion propagation (memory-architecture Phase 0)', () => {
    it('soft-deletes linked unlocked memories and preserves locked ones', async () => {
      // Seed two memories linked to the same source message: one unlocked, one pinned
      await prisma.memory.createMany({
        data: [
          {
            id: '00000000-0000-0000-0000-00000000a001',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'linked memory (unlocked)',
            messageIds: ['discord-prop-1'],
            senders: [],
          },
          {
            id: '00000000-0000-0000-0000-00000000a002',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'linked memory (pinned)',
            messageIds: ['discord-prop-1'],
            senders: [],
            isLocked: true,
          },
          {
            id: '00000000-0000-0000-0000-00000000a003',
            personaId: testPersonaId,
            personalityId: testPersonalityId,
            content: 'unrelated memory',
            messageIds: ['discord-other'],
            senders: [],
          },
        ],
      });

      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Turn whose deletion must propagate',
        guildId: testGuildId,
        discordMessageId: 'discord-prop-1',
      });
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const row = history.find(m => m.content === 'Turn whose deletion must propagate');
      if (row === undefined) throw new Error('seed row missing');

      const result = await syncService.softDeleteMessages([row.id]);
      expect(result).toBe(1);

      const memories = await prisma.memory.findMany({
        where: {
          id: {
            in: [
              '00000000-0000-0000-0000-00000000a001',
              '00000000-0000-0000-0000-00000000a002',
              '00000000-0000-0000-0000-00000000a003',
            ],
          },
        },
        select: { id: true, visibility: true },
        orderBy: { id: 'asc' },
      });
      expect(memories.map(m => m.visibility)).toEqual(['deleted', 'normal', 'normal']);
    });

    // A turn a proxy bot reposted does not get this far: the sync judges it first.
    it('deletes a pending memory of the deleted turn', async () => {
      const pendingId = '00000000-0000-0000-0000-00000000b001';
      await prisma.pendingMemory.create({
        data: {
          id: pendingId,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text: 'queued',
          metadata: { messageIds: ['discord-prop-pending'] },
        },
      });
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Turn with a memory still queued',
        guildId: testGuildId,
        discordMessageId: 'discord-prop-pending',
      });
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const row = history.find(m => m.content === 'Turn with a memory still queued');
      if (row === undefined) throw new Error('seed row missing');

      expect(await syncService.softDeleteMessages([row.id])).toBe(1);

      expect(await prisma.pendingMemory.count({ where: { id: pendingId } })).toBe(0);
    });
  });

  describe('softDeleteMessages', () => {
    it('should bulk soft delete messages', async () => {
      // A memory linked to one of the bulk-deleted turns — the bulk path must
      // propagate exactly like the singular path (same seam, different caller).
      await prisma.memory.create({
        data: {
          id: '00000000-0000-0000-0000-00000000b001',
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: 'bulk-linked memory',
          messageIds: ['discord-2'],
          senders: [],
        },
      });

      // Add multiple messages
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Message 1',
        guildId: testGuildId,
        discordMessageId: 'discord-1',
        timestamp: seededTimestamp(0),
      });
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.Assistant,
        content: 'Message 2',
        guildId: testGuildId,
        discordMessageId: 'discord-2',
        timestamp: seededTimestamp(1),
      });

      // Get message IDs
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const messageIds = history.map(h => h.id);

      // Bulk soft delete
      const result = await syncService.softDeleteMessages(messageIds);

      expect(result).toBe(2);

      // Verify messages are soft deleted
      const deletedRows = await prisma.$queryRaw<{ deleted_at: Date | null }[]>`
        SELECT deleted_at FROM conversation_history WHERE deleted_at IS NOT NULL
      `;
      expect(deletedRows).toHaveLength(2);

      // Bulk propagation: the linked memory flipped to deleted
      const linked = await prisma.memory.findUnique({
        where: { id: '00000000-0000-0000-0000-00000000b001' },
        select: { visibility: true },
      });
      expect(linked?.visibility).toBe('deleted');
    });

    it('should return 0 for empty array', async () => {
      const result = await syncService.softDeleteMessages([]);
      expect(result).toBe(0);
    });
  });

  describe('updateMessageContent', () => {
    it('should update message content and editedAt timestamp', async () => {
      // Add a message
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Original content',
        guildId: testGuildId,
        discordMessageId: 'discord-edit',
      });

      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const messageId = history[0].id;

      // Update content
      const newContent = 'Edited content with more text';
      const result = await syncService.updateMessageContent(messageId, newContent);

      expect(result).toBe(true);

      // Verify content updated
      const rows = await prisma.$queryRaw<{ content: string; edited_at: Date | null }[]>`
        SELECT content, edited_at FROM conversation_history WHERE id = ${messageId}::uuid
      `;
      expect(rows[0].content).toBe(newContent);
      expect(rows[0].edited_at).not.toBeNull();
    });

    it('should update token count when content changes', async () => {
      // Add a message
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Short',
        guildId: testGuildId,
      });

      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const messageId = history[0].id;
      const originalTokens = history[0].tokenCount;

      // Update with longer content
      const longContent = 'This is a much longer piece of content with many more tokens';
      await syncService.updateMessageContent(messageId, longContent);

      const rows = await prisma.$queryRaw<{ token_count: number }[]>`
        SELECT token_count FROM conversation_history WHERE id = ${messageId}::uuid
      `;
      expect(rows[0].token_count).toBeGreaterThan(originalTokens!);
    });

    it('should return false for non-existent message', async () => {
      const result = await syncService.updateMessageContent(
        '00000000-0000-0000-0000-000000000099',
        'New content'
      );
      expect(result).toBe(false);
    });
  });

  describe('getMessagesByDiscordIds', () => {
    it('should return messages by Discord IDs', async () => {
      // Add messages with Discord IDs
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'First message',
        guildId: testGuildId,
        discordMessageId: 'discord-aaa',
        timestamp: seededTimestamp(0),
      });
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Second message',
        guildId: testGuildId,
        discordMessageId: 'discord-bbb',
        timestamp: seededTimestamp(1),
      });

      // Look up by Discord IDs
      const result = await syncService.getMessagesByDiscordIds(['discord-aaa', 'discord-bbb']);

      expect(result.size).toBe(2);
      expect(result.get('discord-aaa')?.content).toBe('First message');
      expect(result.get('discord-bbb')?.content).toBe('Second message');
    });

    it('should return empty map for non-existent Discord IDs', async () => {
      const result = await syncService.getMessagesByDiscordIds([
        'non-existent-1',
        'non-existent-2',
      ]);
      expect(result.size).toBe(0);
    });

    it('should return empty map for empty input', async () => {
      const result = await syncService.getMessagesByDiscordIds([]);
      expect(result.size).toBe(0);
    });

    it('should include soft-deleted messages', async () => {
      // Add a message
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Soon to be deleted',
        guildId: testGuildId,
        discordMessageId: 'discord-deleted',
      });

      // Soft delete it
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      await syncService.softDeleteMessages([history[0].id]);

      // Should still find it by Discord ID
      const result = await syncService.getMessagesByDiscordIds(['discord-deleted']);
      expect(result.size).toBe(1);
      expect(result.get('discord-deleted')?.deletedAt).not.toBeNull();
    });

    it('should filter by channelId when provided', async () => {
      // Add messages to different channels
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Channel 1 message',
        guildId: testGuildId,
        discordMessageId: 'discord-ch1',
      });
      await historyService.addMessage({
        channelId: 'other-channel',
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Channel 2 message',
        guildId: testGuildId,
        discordMessageId: 'discord-ch2',
      });

      // Look up with channel filter
      const result = await syncService.getMessagesByDiscordIds(
        ['discord-ch1', 'discord-ch2'],
        testChannelId
      );

      expect(result.size).toBe(1);
      expect(result.get('discord-ch1')?.content).toBe('Channel 1 message');
    });
  });

  describe('getMessagesInTimeWindow', () => {
    it('should return messages within time window', async () => {
      // A cutoff strictly before the first seeded message; getMessagesInTimeWindow
      // filters `createdAt >= since`, so both seeds fall inside the window. Deterministic
      // seeded timestamps replace real-clock + setTimeout (collision-free, no wall-clock flake).
      const beforeTime = new Date(seededTimestamp(0).getTime() - 1000);

      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Recent message 1',
        guildId: testGuildId,
        discordMessageId: 'discord-recent-1',
        timestamp: seededTimestamp(0),
      });
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Recent message 2',
        guildId: testGuildId,
        discordMessageId: 'discord-recent-2',
        timestamp: seededTimestamp(1),
      });

      const result = await syncService.getMessagesInTimeWindow(
        testChannelId,
        testPersonalityId,
        beforeTime
      );

      expect(result).toHaveLength(2);
      expect(result[0].discordMessageId).toContain('discord-recent-1');
      expect(result[1].discordMessageId).toContain('discord-recent-2');
    });

    it('should exclude soft-deleted messages', async () => {
      // Deterministic cutoff strictly before the seeds (createdAt >= since window).
      const beforeTime = new Date(seededTimestamp(0).getTime() - 1000);

      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Will be deleted',
        guildId: testGuildId,
        discordMessageId: 'discord-del',
        timestamp: seededTimestamp(0),
      });
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Will stay',
        guildId: testGuildId,
        discordMessageId: 'discord-stay',
        timestamp: seededTimestamp(1),
      });

      // Soft delete first message
      const history = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      const deleteMsg = history.find(h => h.content === 'Will be deleted');
      await syncService.softDeleteMessages([deleteMsg!.id]);

      // Query time window
      const result = await syncService.getMessagesInTimeWindow(
        testChannelId,
        testPersonalityId,
        beforeTime
      );

      expect(result).toHaveLength(1);
      expect(result[0].discordMessageId).toContain('discord-stay');
    });

    it('should exclude messages without Discord ID', async () => {
      // Deterministic cutoff strictly before the seeds (createdAt >= since window).
      const beforeTime = new Date(seededTimestamp(0).getTime() - 1000);

      // Add message without Discord ID
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'No Discord ID',
        guildId: testGuildId,
        // No discordMessageId
        timestamp: seededTimestamp(0),
      });

      // Add message with Discord ID
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Has Discord ID',
        guildId: testGuildId,
        discordMessageId: 'discord-has-id',
        timestamp: seededTimestamp(1),
      });

      const result = await syncService.getMessagesInTimeWindow(
        testChannelId,
        testPersonalityId,
        beforeTime
      );

      expect(result).toHaveLength(1);
      expect(result[0].discordMessageId).toContain('discord-has-id');
    });

    it('should respect limit parameter', async () => {
      // Deterministic cutoff strictly before the seeds (createdAt >= since window).
      const beforeTime = new Date(seededTimestamp(0).getTime() - 1000);

      // Add multiple messages
      for (let i = 0; i < 5; i++) {
        await historyService.addMessage({
          channelId: testChannelId,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          role: MessageRole.User,
          content: `Message ${i}`,
          guildId: testGuildId,
          discordMessageId: `discord-limit-${i}`,
          timestamp: seededTimestamp(i),
        });
      }

      const result = await syncService.getMessagesInTimeWindow(
        testChannelId,
        testPersonalityId,
        beforeTime,
        3
      );

      expect(result).toHaveLength(3);
    });

    it('should return empty array for future time window', async () => {
      // Add a message
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'Old message',
        guildId: testGuildId,
        discordMessageId: 'discord-old',
        timestamp: seededTimestamp(0),
      });

      // Deterministic future cutoff, well after the seed (createdAt >= since → empty).
      const futureTime = seededTimestamp(FAR_FUTURE_SEED_INDEX);

      const result = await syncService.getMessagesInTimeWindow(
        testChannelId,
        testPersonalityId,
        futureTime
      );

      expect(result).toHaveLength(0);
    });
  });

  describe('runSync edits and the recaps built from the edited rows', () => {
    const postedAt = seededTimestamp(0);
    const FIRST_ID = '1200000000000000001';
    const SECOND_ID = '1200000000000000002';

    /** One stored row plus a finished recap that used it. */
    async function seedRowWithRecap(content: string, discordIds: string[]): Promise<string> {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.Assistant,
        content,
        guildId: testGuildId,
        discordMessageId: discordIds,
        timestamp: postedAt,
      });
      const [row] = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      await prisma.personaPersonalityDigest.create({
        data: {
          id: '00000000-0000-0000-0000-00000000d001',
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          digestText: 'recap',
          digestStatus: 'done',
          sourceRowIds: [row.id],
        },
      });
      return row.id;
    }

    const sync = (contents: [string, string][]) =>
      syncService.runSync(
        testChannelId,
        testPersonalityId,
        contents.map(([id, content]) => ({ id, content, createdAt: postedAt }))
      );

    const recapText = async (): Promise<string | null> => {
      const [recap] = await prisma.personaPersonalityDigest.findMany({ take: 1 });
      return recap.digestText;
    };

    it('clears the recap that used a row the sync found edited', async () => {
      await seedRowWithRecap('old wording', [FIRST_ID]);

      const result = await sync([[FIRST_ID, 'new wording']]);

      expect(result.updated).toBe(1);
      expect(await recapText()).toBeNull();
    });

    it('leaves the recap alone when the sync finds no difference', async () => {
      await seedRowWithRecap('old wording', [FIRST_ID]);

      const result = await sync([[FIRST_ID, 'old wording']]);

      expect(result.updated).toBe(0);
      expect(await recapText()).toBe('recap');
    });

    it('updates a row that differs only in whitespace and leaves its recap alone', async () => {
      const rowId = await seedRowWithRecap('part one\npart two', [FIRST_ID, SECOND_ID]);

      const result = await sync([
        [FIRST_ID, 'part one'],
        [SECOND_ID, 'part two'],
      ]);

      expect(result.updated).toBe(1);
      const stored = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: rowId } });
      expect(stored.content).not.toBe('part one\npart two');
      expect(await recapText()).toBe('recap');
    });
  });

  describe('runSync delete window (snapshot span)', () => {
    /** A synthetic Discord snowflake whose embedded timestamp is `at` (Discord epoch 2015-01-01T00:00:00Z; worker/process/sequence bits zero). */
    const DISCORD_EPOCH_MS = 1420070400000n;
    const snowflakeAt = (at: Date): string =>
      ((BigInt(at.getTime()) - DISCORD_EPOCH_MS) << 22n).toString();
    const plusMs = (at: Date, ms: number): Date => new Date(at.getTime() + ms);

    const seedRow = async (
      content: string,
      timestamp: Date,
      discordId: string | string[],
      role: MessageRole = MessageRole.User
    ): Promise<void> => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role,
        content,
        guildId: testGuildId,
        discordMessageId: discordId,
        timestamp,
      });
    };

    /** An observed message whose content equals the stored row content (no edit). */
    const observedFor = (id: string, content: string, createdAt: Date) => ({
      id,
      content,
      createdAt,
    });

    /** deleted_at state keyed by each row's first Discord id. */
    const deletedAtByDiscordId = async (): Promise<Map<string, Date | null>> => {
      const rows = await prisma.conversationHistory.findMany({
        where: { channelId: testChannelId },
        select: { discordMessageId: true, deletedAt: true },
        take: 100,
      });
      return new Map(rows.map(r => [r.discordMessageId[0], r.deletedAt]));
    };

    const sync = (observed: ReturnType<typeof observedFor>[], observedBefore?: string) =>
      new ConversationSyncService(prisma, noLookup.lookup).runSync(
        testChannelId,
        testPersonalityId,
        observed,
        observedBefore
      );

    it('soft-deletes a message deleted strictly inside the snapshot span', async () => {
      const [t0, t1, t2] = [seededTimestamp(0), seededTimestamp(20), seededTimestamp(40)];
      const [a, b, c] = [snowflakeAt(t0), snowflakeAt(t1), snowflakeAt(t2)];
      await seedRow('A', t0, a);
      await seedRow('B', t1, b);
      await seedRow('C', t2, c);

      const result = await sync([observedFor(a, 'A', t0), observedFor(c, 'C', t2)]);

      expect(result.deleted).toBe(1);
      const state = await deletedAtByDiscordId();
      expect(state.get(b)).not.toBeNull();
      expect(state.get(a)).toBeNull();
      expect(state.get(c)).toBeNull();
    });

    it('defers a missing user message while its copy may lie past the snapshot, and forgets it after', async () => {
      const t0 = seededTimestamp(0);
      const tDeleted = seededTimestamp(20);
      const [a, deleted] = [snowflakeAt(t0), snowflakeAt(tDeleted)];
      const boundAt = (ms: number): string => snowflakeAt(plusMs(tDeleted, ms));
      await seedRow('A', t0, a);
      await seedRow('D', tDeleted, deleted);
      const observed = [observedFor(a, 'A', t0)];

      // The anchor is exclusive: at the window's exact end the snapshot stops just short of it.
      const short = await sync(observed, boundAt(PROXY_REPOST.REPOST_WINDOW_MS));
      expect(short.deleted).toBe(0);
      expect((await deletedAtByDiscordId()).get(deleted)).toBeNull();

      const past = await sync(observed, boundAt(PROXY_REPOST.REPOST_WINDOW_MS + 1));
      expect(past.deleted).toBe(1);
      expect((await deletedAtByDiscordId()).get(deleted)).not.toBeNull();
    });

    it('a before-bounded snapshot (triggered reroll) leaves the trigger and reply rows live', async () => {
      const [t0, t1, t3] = [seededTimestamp(0), seededTimestamp(1), seededTimestamp(3)];
      const [a, b, trigger] = [snowflakeAt(t0), snowflakeAt(t1), snowflakeAt(t3)];
      // The reply row is stamped just after the trigger but posts ~10s later.
      const reply = snowflakeAt(plusMs(t3, 10_000));
      await seedRow('A', t0, a);
      await seedRow('B', t1, b);
      await seedRow('T', t3, trigger);
      await seedRow('R', plusMs(t3, 1), reply, MessageRole.Assistant);

      // The trigger is the fetch anchor and is absent from the snapshot.
      const result = await sync([observedFor(a, 'A', t0), observedFor(b, 'B', t1)], trigger);

      expect(result.deleted).toBe(0);
      const state = await deletedAtByDiscordId();
      expect(state.get(trigger)).toBeNull();
      expect(state.get(reply)).toBeNull();
    });

    it('a reply stamped before its own post survives a snapshot that ends before the post', async () => {
      const [t0, t3] = [seededTimestamp(0), seededTimestamp(3)];
      const [m1, x] = [snowflakeAt(t0), snowflakeAt(t3)];
      const reply = snowflakeAt(plusMs(t0, 10_000));
      await seedRow('M1', t0, m1);
      await seedRow('R1', plusMs(t0, 1), reply, MessageRole.Assistant);
      await seedRow('X', t3, x);

      const result = await sync([observedFor(m1, 'M1', t0), observedFor(x, 'X', t3)]);

      expect(result.deleted).toBe(0);
      expect((await deletedAtByDiscordId()).get(reply)).toBeNull();
    });

    it('soft-deletes a deleted row whose createdAt trails its own post', async () => {
      const [t0, t1, t2] = [seededTimestamp(0), seededTimestamp(20), seededTimestamp(40)];
      const [a, b, c] = [snowflakeAt(t0), snowflakeAt(t1), snowflakeAt(t2)];
      await seedRow('A', t0, a);
      await seedRow('B', plusMs(t2, 500), b);
      await seedRow('C', t2, c);

      const result = await sync([observedFor(a, 'A', t0), observedFor(c, 'C', t2)]);

      expect(result.deleted).toBe(1);
      expect((await deletedAtByDiscordId()).get(b)).not.toBeNull();
    });

    it('a row posted just before the snapshot oldest survives although its createdAt trails its post', async () => {
      const ts = [0, 1, 2].map(seededTimestamp);
      const [x, b, c] = ts.map(snowflakeAt);
      // X is posted before the snapshot's oldest message B (snowflake strictly
      // below it) but its createdAt lands after B's, so the createdAt prefilter
      // passes it; only the snowflake lower edge keeps it out of judgment.
      await seedRow('X', plusMs(ts[1], 500), x);
      await seedRow('B', ts[1], b);
      await seedRow('C', ts[2], c);

      const result = await sync([observedFor(b, 'B', ts[1]), observedFor(c, 'C', ts[2])]);

      expect(result.deleted).toBe(0);
      expect((await deletedAtByDiscordId()).get(x)).toBeNull();
    });

    it('soft-deletes a deleted row stamped before the snapshot oldest when its snowflake is inside the span', async () => {
      const [tsX, tsY, tsTrigger] = [20, 40, 41].map(seededTimestamp);
      const [x, y, trigger] = [tsX, tsY, tsTrigger].map(snowflakeAt);
      // R was stamped 10 s before its own post: its createdAt trails the
      // snapshot's oldest (X) while its snowflake lies strictly between X and Y.
      const r = snowflakeAt(plusMs(tsX, 1000));
      await seedRow('X', tsX, x);
      await seedRow('R', plusMs(tsX, -10_000), r);
      await seedRow('Y', tsY, y);

      const result = await sync([observedFor(x, 'X', tsX), observedFor(y, 'Y', tsY)], trigger);

      expect(result.deleted).toBe(1);
      const state = await deletedAtByDiscordId();
      expect(state.get(r)).not.toBeNull();
      expect(state.get(x)).toBeNull();
      expect(state.get(y)).toBeNull();
    });

    it('a lead-budget straddler with a deleted in-span chunk is soft-deleted and its live twin survives', async () => {
      const [tsX, tsY, tsTrigger] = [20, 22, 23].map(seededTimestamp);
      const [x, y, trigger] = [tsX, tsY, tsTrigger].map(snowflakeAt);
      // S and L are two-chunk replies stamped 10 s before the snapshot oldest
      // (inside the lead budget). Each has one chunk below X and one strictly
      // between X and Y; only L's in-span chunk is in the snapshot.
      const sBelow = snowflakeAt(plusMs(tsX, -5_000));
      const sIn = snowflakeAt(plusMs(tsX, 1000));
      const lBelow = snowflakeAt(plusMs(tsX, -6_000));
      const lIn = snowflakeAt(plusMs(tsX, 1500));
      await seedRow('X', tsX, x);
      await seedRow('S', plusMs(tsX, -10_000), [sBelow, sIn], MessageRole.Assistant);
      // createdAt seeds the row id, so L gets its own ms within the same band.
      await seedRow('L', plusMs(tsX, -9_000), [lBelow, lIn], MessageRole.Assistant);
      await seedRow('Y', tsY, y);

      const result = await sync(
        [
          observedFor(x, 'X', tsX),
          observedFor(lIn, 'L', plusMs(tsX, 1500)),
          observedFor(y, 'Y', tsY),
        ],
        trigger
      );

      expect(result.deleted).toBe(1);
      const state = await deletedAtByDiscordId();
      expect(state.get(sBelow)).not.toBeNull();
      expect(state.get(lBelow)).toBeNull();
      expect(state.get(x)).toBeNull();
      expect(state.get(y)).toBeNull();
    });

    it('a deleted row stamped beyond the lead budget before the snapshot oldest is left unjudged', async () => {
      const [tsX, tsY, tsTrigger] = [20, 40, 41].map(seededTimestamp);
      const [x, y, trigger] = [tsX, tsY, tsTrigger].map(snowflakeAt);
      // R's snowflake lies strictly between X and Y, but its createdAt trails the
      // snapshot's oldest by more than the prefilter's lead budget.
      const r = snowflakeAt(plusMs(tsX, 1000));
      await seedRow('X', tsX, x);
      await seedRow('R', plusMs(tsX, -(SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS + 1_000)), r);
      await seedRow('Y', tsY, y);

      const result = await sync([observedFor(x, 'X', tsX), observedFor(y, 'Y', tsY)], trigger);

      expect(result.deleted).toBe(0);
      const state = await deletedAtByDiscordId();
      expect(state.get(r)).toBeNull();
      expect(state.get(x)).toBeNull();
      expect(state.get(y)).toBeNull();
    });

    it('soft-deletes a message deleted between the snapshot newest and the anchor', async () => {
      const ts = [0, 1, 20, 40].map(seededTimestamp);
      const [a, b, d, trigger] = ts.map(snowflakeAt);
      await seedRow('A', ts[0], a);
      await seedRow('B', ts[1], b);
      await seedRow('D', ts[2], d);
      await seedRow('T', ts[3], trigger);

      // D sits after the snapshot's newest message (B) but before the anchor T,
      // which is absent from the snapshot.
      const result = await sync([observedFor(a, 'A', ts[0]), observedFor(b, 'B', ts[1])], trigger);

      expect(result.deleted).toBe(1);
      const state = await deletedAtByDiscordId();
      expect(state.get(d)).not.toBeNull();
      expect(state.get(a)).toBeNull();
      expect(state.get(b)).toBeNull();
      expect(state.get(trigger)).toBeNull();
    });

    it('without an anchor, a message deleted after the snapshot newest is judged by a later snapshot that spans it', async () => {
      const ts = [0, 1, 20, 40].map(seededTimestamp);
      const [a, b, d, e] = ts.map(snowflakeAt);
      await seedRow('A', ts[0], a);
      await seedRow('B', ts[1], b);
      await seedRow('D', ts[2], d);
      await seedRow('E', ts[3], e);

      const first = await sync([observedFor(a, 'A', ts[0]), observedFor(b, 'B', ts[1])]);
      expect(first.deleted).toBe(0);
      const afterFirst = await deletedAtByDiscordId();
      expect(afterFirst.get(d)).toBeNull();
      expect(afterFirst.get(e)).toBeNull();

      const second = await sync([
        observedFor(a, 'A', ts[0]),
        observedFor(b, 'B', ts[1]),
        observedFor(e, 'E', ts[3]),
      ]);
      expect(second.deleted).toBe(1);
      const afterSecond = await deletedAtByDiscordId();
      expect(afterSecond.get(d)).not.toBeNull();
      expect(afterSecond.get(e)).toBeNull();
    });

    it('a multi-chunk row with a chunk above the anchor survives an anchored sync', async () => {
      const ts = [0, 1, 2, 3].map(seededTimestamp);
      const x = snowflakeAt(ts[0]);
      const rFirst = snowflakeAt(ts[1]);
      // Models a rerolled reply whose extra chunk is newer than the window; the
      // in-span chunk is absent from the snapshot.
      const rLate = snowflakeAt(plusMs(ts[3], 20_000));
      const y = snowflakeAt(ts[2]);
      const trigger = snowflakeAt(ts[3]);
      await seedRow('X', ts[0], x);
      await seedRow('R', ts[1], [rFirst, rLate], MessageRole.Assistant);
      await seedRow('Y', ts[2], y);
      await seedRow('T', ts[3], trigger);

      const result = await sync([observedFor(x, 'X', ts[0]), observedFor(y, 'Y', ts[2])], trigger);

      expect(result.deleted).toBe(0);
      expect((await deletedAtByDiscordId()).get(rFirst)).toBeNull();
    });

    it('a multi-chunk row with a chunk above the newest observed survives an unanchored sync', async () => {
      const ts = [0, 1, 2].map(seededTimestamp);
      const x = snowflakeAt(ts[0]);
      const rFirst = snowflakeAt(ts[1]);
      // A later chunk newer than the snapshot newest; the in-span chunk is absent.
      const rLate = snowflakeAt(plusMs(ts[2], 20_000));
      const y = snowflakeAt(ts[2]);
      await seedRow('X', ts[0], x);
      await seedRow('R', ts[1], [rFirst, rLate], MessageRole.Assistant);
      await seedRow('Y', ts[2], y);

      const result = await sync([observedFor(x, 'X', ts[0]), observedFor(y, 'Y', ts[2])]);

      expect(result.deleted).toBe(0);
      expect((await deletedAtByDiscordId()).get(rFirst)).toBeNull();
    });

    it('a single-chunk row inside the span and absent from the snapshot is soft-deleted (straddle positive control)', async () => {
      const ts = [0, 1, 2, 3].map(seededTimestamp);
      const x = snowflakeAt(ts[0]);
      const r = snowflakeAt(ts[1]);
      const y = snowflakeAt(ts[2]);
      const trigger = snowflakeAt(ts[3]);
      await seedRow('X', ts[0], x);
      await seedRow('R', ts[1], r, MessageRole.Assistant);
      await seedRow('Y', ts[2], y);
      await seedRow('T', ts[3], trigger);

      const result = await sync([observedFor(x, 'X', ts[0]), observedFor(y, 'Y', ts[2])], trigger);

      expect(result.deleted).toBe(1);
      expect((await deletedAtByDiscordId()).get(r)).not.toBeNull();
    });

    it('a live row newer than the snapshot newest survives a no-anchor (weigh-in) sync', async () => {
      const ts = [0, 1, 2].map(seededTimestamp);
      const [a, b, l] = ts.map(snowflakeAt);
      await seedRow('A', ts[0], a);
      await seedRow('B', ts[1], b);
      // L is live on Discord but newer than the snapshot's newest message.
      await seedRow('L', ts[2], l);

      const result = await sync([observedFor(a, 'A', ts[0]), observedFor(b, 'B', ts[1])]);

      expect(result.deleted).toBe(0);
      const state = await deletedAtByDiscordId();
      expect(state.get(l)).toBeNull();
      expect(state.get(a)).toBeNull();
      expect(state.get(b)).toBeNull();
    });
  });

  describe('runSync user edit propagation to memories and facts', () => {
    const postedAt = seededTimestamp(0);
    const FIRST_ID = '1300000000000000001';
    const SECOND_ID = '1300000000000000002';
    const MEM_ID = '00000000-0000-0000-0000-00000000e001';
    const PENDING_ID = '00000000-0000-0000-0000-00000000e002';
    const FACT_ID = '00000000-0000-0000-0000-00000000e003';

    beforeEach(async () => {
      await prisma.memoryFact.deleteMany();
      await prisma.pendingMemory.deleteMany();
      await prisma.memory.deleteMany();
    });

    function makeSyncedService() {
      const enqueued: { channelId: string; personalityId: string; sourceMemoryIds: string[] }[] =
        [];
      const service = new ConversationSyncService(prisma, noLookup.lookup, {
        writeMemoryContent: async (memoryId, content) => {
          await prisma.memory.update({
            where: { id: memoryId },
            data: { content, factsExtractedAt: null },
          });
          return true;
        },
        enqueueFactExtraction: async params => {
          enqueued.push(params);
        },
      });
      return { service, enqueued };
    }

    it('propagates a non-whitespace user edit to pending memories, long-term memories, facts, and re-extraction', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'My dog is named Max',
        guildId: testGuildId,
        discordMessageId: FIRST_ID,
        timestamp: postedAt,
      });
      await prisma.pendingMemory.create({
        data: {
          id: PENDING_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text: '{user}: My dog is named Max\n{assistant}: Nice name!',
          metadata: { messageIds: [FIRST_ID] },
        },
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: My dog is named Max\n{assistant}: Nice name!',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: FACT_ID,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          statement: 'User has a dog named Max',
          sourceMemoryIds: [MEM_ID],
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'My cat is named Miso', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(1);
      const pending = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_ID } });
      expect(pending.text).toBe('{user}: My cat is named Miso\n{assistant}: Nice name!');
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe('{user}: My cat is named Miso\n{assistant}: Nice name!');
      expect(mem.factsExtractedAt).toBeNull();
      const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ID } });
      expect(fact.visibility).toBe('deleted');
      expect(enqueued).toEqual([
        {
          channelId: testChannelId,
          personalityId: testPersonalityId,
          sourceMemoryIds: [MEM_ID],
        },
      ]);
    });

    it('skips memory rewrite, fact retirement, and re-extraction on whitespace-only user edits', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'part one\npart two',
        guildId: testGuildId,
        discordMessageId: [FIRST_ID, SECOND_ID],
        timestamp: postedAt,
      });
      await prisma.pendingMemory.create({
        data: {
          id: PENDING_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          text: '{user}: part one\npart two\n{assistant}: reply',
          metadata: { messageIds: [FIRST_ID] },
        },
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: part one\npart two\n{assistant}: reply',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: FACT_ID,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          statement: 'User mentioned part one and two',
          sourceMemoryIds: [MEM_ID],
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'part one', createdAt: postedAt },
        { id: SECOND_ID, content: 'part two', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(1);
      const pending = await prisma.pendingMemory.findUniqueOrThrow({ where: { id: PENDING_ID } });
      expect(pending.text).toBe('{user}: part one\npart two\n{assistant}: reply');
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe('{user}: part one\npart two\n{assistant}: reply');
      expect(mem.factsExtractedAt).not.toBeNull();
      const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ID } });
      expect(fact.visibility).toBe('normal');
      expect(enqueued).toEqual([]);
    });

    it('does not propagate or retire facts when an assistant message is edited', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.Assistant,
        content: 'Old assistant reply',
        guildId: testGuildId,
        discordMessageId: FIRST_ID,
        timestamp: postedAt,
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: hi\n{assistant}: Old assistant reply',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: FACT_ID,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          statement: 'Fact from exchange',
          sourceMemoryIds: [MEM_ID],
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'New assistant reply', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(1);
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe('{user}: hi\n{assistant}: Old assistant reply');
      expect(mem.factsExtractedAt).not.toBeNull();
      const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ID } });
      expect(fact.visibility).toBe('normal');
      expect(enqueued).toEqual([]);
    });

    it('preserves an attachment-description tail when a user edits their caption', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'look at this',
        guildId: testGuildId,
        discordMessageId: FIRST_ID,
        timestamp: postedAt,
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: look at this\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'look at my cat', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(1);
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe(
        '{user}: look at my cat\n\n[Image: cat.jpg]\nA cat\n{assistant}: Cute!'
      );
      expect(enqueued).toEqual([
        {
          channelId: testChannelId,
          personalityId: testPersonalityId,
          sourceMemoryIds: [MEM_ID],
        },
      ]);
    });

    it('leaves a hand-edited memory untouched and keeps its facts normal on compare-and-swap mismatch', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'original discord message',
        guildId: testGuildId,
        discordMessageId: FIRST_ID,
        timestamp: postedAt,
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: user hand-edited this memory\n{assistant}: reply',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });
      await prisma.memoryFact.create({
        data: {
          id: FACT_ID,
          personalityId: testPersonalityId,
          personaId: testPersonaId,
          statement: 'Fact from hand-edited memory',
          sourceMemoryIds: [MEM_ID],
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'edited discord message', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(1);
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe('{user}: user hand-edited this memory\n{assistant}: reply');
      expect(mem.factsExtractedAt).not.toBeNull();
      const fact = await prisma.memoryFact.findUniqueOrThrow({ where: { id: FACT_ID } });
      expect(fact.visibility).toBe('normal');
      expect(enqueued).toEqual([]);
    });

    it('leaves a soft-deleted user row untouched and skips memory propagation during runSync', async () => {
      await historyService.addMessage({
        channelId: testChannelId,
        personalityId: testPersonalityId,
        personaId: testPersonaId,
        role: MessageRole.User,
        content: 'forgotten message',
        guildId: testGuildId,
        discordMessageId: FIRST_ID,
        timestamp: postedAt,
      });
      const [row] = await fetchHistory(prisma, { channelId: testChannelId, cap: 10 });
      await prisma.conversationHistory.update({
        where: { id: row.id },
        data: { deletedAt: new Date() },
      });
      await prisma.memory.create({
        data: {
          id: MEM_ID,
          personaId: testPersonaId,
          personalityId: testPersonalityId,
          content: '{user}: forgotten message\n{assistant}: reply',
          messageIds: [FIRST_ID],
          senders: [],
          factsExtractedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });

      const { service, enqueued } = makeSyncedService();
      const result = await service.runSync(testChannelId, testPersonalityId, [
        { id: FIRST_ID, content: 'edited after forget', createdAt: postedAt },
      ]);

      expect(result.updated).toBe(0);
      const stored = await prisma.conversationHistory.findUniqueOrThrow({ where: { id: row.id } });
      expect(stored.content).toBe('forgotten message');
      const mem = await prisma.memory.findUniqueOrThrow({ where: { id: MEM_ID } });
      expect(mem.content).toBe('{user}: forgotten message\n{assistant}: reply');
      expect(enqueued).toEqual([]);
    });
  });
});
