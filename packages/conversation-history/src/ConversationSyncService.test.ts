/**
 * Tests for ConversationSyncService - Opportunistic Sync with Discord
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConversationSyncService } from './ConversationSyncService.js';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { SYNC_LIMITS } from '@tzurot/common-types/constants/timing';
import { PLURALKIT_APP_ID } from '@tzurot/common-types/constants/proxyBots';
import { type ProxyMessageLookup } from '@tzurot/common-types/services/pluralKitMessageLookup';
import { unexpectedLookup } from './test/componentTestHelpers.js';

// Hoisted so several branches below — reachable only through their log line,
// since the return value is identical either way — can be asserted on.
const { mockLoggerInfo, mockLoggerDebug, mockLoggerError, mockLoggerWarn } = vi.hoisted(() => ({
  mockLoggerInfo: vi.fn(),
  mockLoggerDebug: vi.fn(),
  mockLoggerError: vi.fn(),
  mockLoggerWarn: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/logger')>();
  return {
    ...actual,
    createLogger: () => ({
      debug: mockLoggerDebug,
      info: mockLoggerInfo,
      warn: mockLoggerWarn,
      error: mockLoggerError,
    }),
  };
});

// countTextTokens now lives in @tzurot/common-types (consumed by the production
// service via the barrel), so intercept it through a partial mock rather than a
// namespace spy — the latter doesn't reliably catch a re-exported binding.
const { mockCountTextTokens } = vi.hoisted(() => ({ mockCountTextTokens: vi.fn() }));
vi.mock('@tzurot/common-types/utils/tokenCounter', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/common-types/utils/tokenCounter')>();
  return {
    ...actual,
    countTextTokens: mockCountTextTokens,
  };
});
// Create mock Prisma client
const createMockPrismaClient = () => {
  const client = {
    conversationHistory: {
      findMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    memory: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      count: vi.fn().mockResolvedValue(0),
    },
    personaPersonalityDigest: {
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
    // $transaction executes a callback with the mock client as the transaction,
    // or resolves an array of operations
    $transaction: vi.fn(async (work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]) => {
      return Array.isArray(work) ? Promise.all(work) : work(client);
    }),
  };
  return client;
};

describe('ConversationSyncService', () => {
  let service: ConversationSyncService;
  let mockPrismaClient: ReturnType<typeof createMockPrismaClient>;
  const noLookup = unexpectedLookup();

  beforeEach(() => {
    // Clear mock call history / return values between tests (matches the
    // ConversationHistoryService test; mockCountTextTokens is hoisted module-wide)
    vi.clearAllMocks();
    // Create fresh mocks for each test
    mockPrismaClient = createMockPrismaClient();
    service = new ConversationSyncService(
      mockPrismaClient as unknown as PrismaClient,
      noLookup.lookup
    );
  });

  // The judge catches a throwing lookup, so an unwanted one shows only in the count.
  afterEach(() => {
    noLookup.assertUnused();
  });

  describe('softDeleteMessages', () => {
    it('should return 0 when no message IDs provided', async () => {
      const result = await service.softDeleteMessages([]);

      expect(result).toBe(0);
      expect(mockPrismaClient.conversationHistory.findMany).not.toHaveBeenCalled();
    });

    it('should soft delete messages and propagate to memory rows', async () => {
      const messageIds = ['msg-1', 'msg-2', 'msg-3'];
      const mockMessages = messageIds.map(id => ({
        id,
        role: 'user',
        personaId: 'persona-1',
        personalityId: 'personality-1',
        createdAt: new Date(),
        discordMessageId: [`discord-${id}`],
      }));

      mockPrismaClient.conversationHistory.findMany.mockResolvedValue(mockMessages);
      mockPrismaClient.conversationHistory.updateMany.mockResolvedValue({ count: 3 });

      const result = await service.softDeleteMessages(messageIds);

      expect(result).toBe(3);
      // Soft delete stamps deletedAt; the @updatedAt bump is what propagates the
      // deletion cross-environment via db-sync (no app-level tombstone).
      expect(mockPrismaClient.conversationHistory.updateMany).toHaveBeenCalledWith({
        where: { id: { in: messageIds }, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      // Bulk propagation seam: the flattened Discord ids reach memory.updateMany.
      expect(mockPrismaClient.memory.updateMany).toHaveBeenCalledWith({
        where: {
          messageIds: { hasSome: ['discord-msg-1', 'discord-msg-2', 'discord-msg-3'] },
          visibility: 'normal',
          isLocked: false,
          AND: [{ OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: [] } }] }],
        },
        data: { visibility: 'deleted' },
      });
      // Only live rows, with what the reply-memory plan needs, oldest first.
      expect(mockPrismaClient.conversationHistory.findMany).toHaveBeenCalledWith({
        where: { id: { in: messageIds }, deletedAt: null },
        select: {
          id: true,
          role: true,
          content: true,
          channelId: true,
          personaId: true,
          personalityId: true,
          createdAt: true,
          discordMessageId: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 3, // Math.min(messageIds.length, SYNC_LIMITS.MAX_MESSAGE_BATCH)
      });
    });

    it('should return 0 when bulk soft delete fails', async () => {
      mockPrismaClient.conversationHistory.findMany.mockRejectedValue(new Error('Database error'));

      const result = await service.softDeleteMessages(['msg-1', 'msg-2']);

      expect(result).toBe(0);
    });
  });

  describe('updateMessageContent', () => {
    it('should update message content and recompute token count', async () => {
      const newContent = 'Updated content from Discord';
      const expectedTokens = 5;

      mockCountTextTokens.mockReturnValue(expectedTokens);
      mockPrismaClient.conversationHistory.update.mockResolvedValue({
        id: 'msg-123',
        content: newContent,
        tokenCount: expectedTokens,
      });

      const result = await service.updateMessageContent('msg-123', newContent);

      expect(result).toBe(true);
      expect(mockCountTextTokens).toHaveBeenCalledWith(newContent);
      expect(mockPrismaClient.conversationHistory.update).toHaveBeenCalledWith({
        where: { id: 'msg-123' },
        data: {
          content: newContent,
          tokenCount: expectedTokens,
          editedAt: expect.any(Date),
        },
      });
    });

    it('should return false when update fails', async () => {
      mockPrismaClient.conversationHistory.update.mockRejectedValue(new Error('Database error'));

      const result = await service.updateMessageContent('msg-123', 'new content');

      expect(result).toBe(false);
    });
  });

  describe('getMessagesByDiscordIds', () => {
    it('should return empty map when no IDs provided', async () => {
      const result = await service.getMessagesByDiscordIds([]);

      expect(result.size).toBe(0);
      expect(mockPrismaClient.conversationHistory.findMany).not.toHaveBeenCalled();
    });

    it('omits channel and personality filters from the query when not provided', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      await service.getMessagesByDiscordIds(['discord-1']);

      const where = mockPrismaClient.conversationHistory.findMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('channelId');
      expect(where).not.toHaveProperty('personalityId');
      expect(where.discordMessageId).toEqual({ hasSome: ['discord-1'] });
    });

    it('should return map of Discord ID to message data', async () => {
      const discordIds = ['discord-1', 'discord-2'];
      const mockMessages = [
        {
          id: 'msg-1',
          content: 'Message 1',
          discordMessageId: ['discord-1'],
          deletedAt: null,
          createdAt: new Date('2025-01-01'),
        },
        {
          id: 'msg-2',
          content: 'Message 2',
          discordMessageId: ['discord-2'],
          deletedAt: null,
          createdAt: new Date('2025-01-02'),
        },
      ];

      mockPrismaClient.conversationHistory.findMany.mockResolvedValue(mockMessages);

      const result = await service.getMessagesByDiscordIds(discordIds, 'channel-123');

      expect(result.size).toBe(2);
      expect(result.get('discord-1')?.id).toBe('msg-1');
      expect(result.get('discord-2')?.id).toBe('msg-2');
    });

    it('should handle chunked messages with multiple Discord IDs', async () => {
      const discordIds = ['discord-chunk-1', 'discord-chunk-2'];
      const mockMessages = [
        {
          id: 'msg-chunked',
          content: 'Chunked message',
          discordMessageId: ['discord-chunk-1', 'discord-chunk-2', 'discord-chunk-3'],
          deletedAt: null,
          createdAt: new Date('2025-01-01'),
        },
      ];

      mockPrismaClient.conversationHistory.findMany.mockResolvedValue(mockMessages);

      const result = await service.getMessagesByDiscordIds(discordIds);

      expect(result.size).toBe(2);
      // Both Discord IDs should map to the same message
      expect(result.get('discord-chunk-1')?.id).toBe('msg-chunked');
      expect(result.get('discord-chunk-2')?.id).toBe('msg-chunked');
    });

    it('should filter by channelId and personalityId when provided', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      await service.getMessagesByDiscordIds(['discord-1'], 'channel-123', 'personality-456');

      expect(mockPrismaClient.conversationHistory.findMany).toHaveBeenCalledWith({
        where: {
          discordMessageId: { hasSome: ['discord-1'] },
          channelId: 'channel-123',
          personalityId: 'personality-456',
        },
        select: {
          id: true,
          role: true,
          personaId: true,
          content: true,
          discordMessageId: true,
          deletedAt: true,
          createdAt: true,
        },
        orderBy: [
          { deletedAt: { sort: 'asc', nulls: 'first' } },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        // Bounded query: Math.min(1 * 2, 500) = 2
        take: 2,
      });
    });

    it('should return empty map on error', async () => {
      mockPrismaClient.conversationHistory.findMany.mockRejectedValue(new Error('Database error'));

      const result = await service.getMessagesByDiscordIds(['discord-1']);

      expect(result.size).toBe(0);
    });
  });

  describe('getMessagesInTimeWindow', () => {
    const windowRow = (n: number) => ({
      id: `msg-${n}`,
      discordMessageId: [`discord-${n}`],
      createdAt: new Date('2025-01-02'),
    });

    it('warns when the query returns more than the limit', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
        windowRow(1),
        windowRow(2),
        windowRow(3),
        windowRow(4),
      ]);

      const result = await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3
      );

      expect(result).toHaveLength(3);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'channel-123',
          personalityId: 'personality-456',
          limit: 3,
          judgedCount: 3,
        }),
        expect.stringContaining('row limit')
      );
    });

    it('does not warn when the query returns exactly the limit', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
        windowRow(1),
        windowRow(2),
        windowRow(3),
      ]);

      const result = await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3
      );

      expect(result).toHaveLength(3);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('skips the query on a null span', async () => {
      const result = await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3,
        null
      );

      expect(result).toEqual([]);
      expect(mockPrismaClient.conversationHistory.findMany).not.toHaveBeenCalled();
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('reports judgedCount and outsideSpanCount on truncation', async () => {
      const spanRow = (n: number, discordId: string) => ({
        id: `msg-${n}`,
        discordMessageId: [discordId],
        createdAt: new Date('2025-01-02'),
      });
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
        spanRow(1, '100000000000000000'),
        spanRow(2, '300000000000000000'),
        spanRow(3, '400000000000000000'),
        spanRow(4, '150000000000000000'),
      ]);

      // 4 rows, limit 3 -> kept = rows 1-3; span [1e17, 2e17] keeps only row 1
      // (judgedCount 1); rows 2 and 3 are kept but outside it (outsideSpanCount 2).
      // The first cut row (row 4, 1.5e17) is inside the span, so it stays warn.
      const result = await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3,
        { lower: 100000000000000000n, upper: 200000000000000000n }
      );

      expect(result.map(r => r.id)).toEqual(['msg-1']);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          limit: 3,
          judgedCount: 1,
          outsideSpanCount: 2,
          boundaryInSpan: true,
        }),
        expect.stringContaining('row limit')
      );
    });

    it('logs at info when the first cut row is outside the span', async () => {
      const spanRow = (n: number, discordId: string) => ({
        id: `msg-${n}`,
        discordMessageId: [discordId],
        createdAt: new Date('2025-01-02'),
      });
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
        spanRow(1, '100000000000000000'),
        spanRow(2, '300000000000000000'),
        spanRow(3, '400000000000000000'),
        spanRow(4, '500000000000000000'),
      ]);

      // Same shape as above, but the first cut row (row 4) is outside the span,
      // so the cut costs no judgment and the log is info, not warn.
      await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3,
        { lower: 100000000000000000n, upper: 200000000000000000n }
      );

      expect(mockLoggerWarn).not.toHaveBeenCalled();
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ boundaryInSpan: false }),
        expect.stringContaining('row limit')
      );
    });

    it('does not warn below the limit', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([windowRow(1), windowRow(2)]);

      await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date('2025-01-01'),
        3
      );

      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('should return messages in time window with Discord IDs', async () => {
      const since = new Date('2025-01-01');
      const mockMessages = [
        {
          id: 'msg-1',
          discordMessageId: ['discord-1'],
          createdAt: new Date('2025-01-02'),
        },
        {
          id: 'msg-2',
          discordMessageId: ['discord-2'],
          createdAt: new Date('2025-01-03'),
        },
      ];

      mockPrismaClient.conversationHistory.findMany.mockResolvedValue(mockMessages);

      const result = await service.getMessagesInTimeWindow('channel-123', 'personality-456', since);

      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('msg-1');
      expect(result[1].id).toBe('msg-2');

      expect(mockPrismaClient.conversationHistory.findMany).toHaveBeenCalledWith({
        where: {
          channelId: 'channel-123',
          personalityId: 'personality-456',
          deletedAt: null,
          createdAt: { gte: since },
          discordMessageId: { isEmpty: false },
        },
        select: {
          id: true,
          role: true,
          discordMessageId: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
        take: 201,
      });
    });

    it('should respect custom limit parameter', async () => {
      const since = new Date('2025-01-01T00:00:00Z');
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      await service.getMessagesInTimeWindow('channel-123', 'personality-456', since, 50);

      expect(mockPrismaClient.conversationHistory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 51,
        })
      );
    });

    it('should return empty array on error', async () => {
      mockPrismaClient.conversationHistory.findMany.mockRejectedValue(new Error('Database error'));

      const result = await service.getMessagesInTimeWindow(
        'channel-123',
        'personality-456',
        new Date()
      );

      expect(result).toEqual([]);
    });

    describe('with an observed snowflake span', () => {
      const since = new Date('2025-01-01T00:00:00Z');
      const inSpan = {
        id: 'msg-in',
        discordMessageId: ['100000000000000000'],
        createdAt: new Date('2025-01-02'),
      };
      const beyondSpan = {
        id: 'msg-out',
        discordMessageId: ['300000000000000000'],
        createdAt: new Date('2025-01-03'),
      };

      const belowSpan = {
        id: 'msg-below',
        discordMessageId: ['50000000000000000'],
        createdAt: new Date('2025-01-02'),
      };

      it('queries with the same where as without the span and drops rows outside it', async () => {
        mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
          belowSpan,
          inSpan,
          beyondSpan,
        ]);

        const result = await service.getMessagesInTimeWindow(
          'channel-123',
          'personality-456',
          since,
          200,
          { lower: 100000000000000000n, upper: 200000000000000000n }
        );

        const args = mockPrismaClient.conversationHistory.findMany.mock.calls[0][0];
        expect(args.where.createdAt).toEqual({ gte: since });
        expect(result.map(r => r.id)).toEqual(['msg-in']);
      });

      it('returns nothing when the span is null (no placeable observed id)', async () => {
        mockPrismaClient.conversationHistory.findMany.mockResolvedValue([inSpan, beyondSpan]);

        const result = await service.getMessagesInTimeWindow(
          'channel-123',
          'personality-456',
          since,
          200,
          null
        );

        expect(result).toEqual([]);
      });
    });
  });

  describe('runSync', () => {
    /** The delete pass's createdAt lower edge: the fixtures' oldest observed time less the lead budget. */
    const oldestLessLead = new Date(
      Date.parse('2026-06-01T00:00:00Z') - SYNC_LIMITS.SYNC_CREATED_AT_LEAD_BUDGET_MS
    );
    const observed = (id: string, content: string, iso = '2026-06-01T00:00:00Z') => ({
      id,
      content,
      createdAt: new Date(iso),
    });

    const dbRow = (id: string, discordIds: string[], content: string) => ({
      id,
      role: 'assistant',
      personaId: 'persona-1',
      discordMessageId: discordIds,
      content,
      deletedAt: null,
      createdAt: new Date('2026-06-01T00:00:00Z'),
    });

    // A member join is fetched with the channel but never stored: empty
    // content, and an id no row carries.
    it.each([
      { position: 'newest', joinId: '400000000000000000', joinIso: '2026-06-01T00:02:00Z' },
      { position: 'oldest', joinId: '50000000000000000', joinIso: '2026-05-31T23:59:00Z' },
    ])(
      'neither edits nor deletes anything for a join that is the $position observed message',
      async ({ joinId, joinIso }) => {
        const first = dbRow('row-1', ['100000000000000000'], 'hello');
        const second = dbRow('row-2', ['200000000000000000'], 'world');
        vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(
          new Map([
            ['100000000000000000', first],
            ['200000000000000000', second],
          ])
        );
        vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([first, second]);
        const deleteSpy = vi.spyOn(service, 'softDeleteMessages').mockResolvedValue(0);
        const updateSpy = vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);

        const result = await service.runSync('ch-1', 'p-1', [
          observed('100000000000000000', 'hello'),
          observed('200000000000000000', 'world', '2026-06-01T00:01:00Z'),
          observed(joinId, '', joinIso),
        ]);

        expect(result).toEqual({ updated: 0, deleted: 0 });
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
      }
    );

    it('returns zero counts for an empty snapshot without touching the DB', async () => {
      const spy = vi.spyOn(service, 'getMessagesByDiscordIds');

      const result = await service.runSync('ch-1', 'p-1', []);

      expect(result).toEqual({ updated: 0, deleted: 0 });
      expect(spy).not.toHaveBeenCalled();
    });

    it('passes the oldest observed time less the lead budget and the observed snowflake span to the window query', async () => {
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map());
      const windowSpy = vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);

      await service.runSync('ch-1', 'p-1', [
        observed('200000000000000000', 'b', '2026-06-02T00:00:00Z'),
        observed('100000000000000000', 'a', '2026-06-01T00:00:00Z'),
        observed('99999999999999999', 'c', '2026-06-03T00:00:00Z'),
      ]);

      expect(windowSpy).toHaveBeenCalledWith('ch-1', 'p-1', oldestLessLead, 200, {
        lower: 99999999999999999n,
        upper: 200000000000000000n,
      });
    });

    it('bounds the delete window just below observedBefore', async () => {
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map());
      const windowSpy = vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);

      await service.runSync(
        'ch-1',
        'p-1',
        [observed('100000000000000000', 'a', '2026-06-01T00:00:00Z')],
        '300000000000000000'
      );

      expect(windowSpy).toHaveBeenCalledWith('ch-1', 'p-1', oldestLessLead, 200, {
        lower: 100000000000000000n,
        upper: 299999999999999999n,
      });
    });

    it('falls back to the newest observed snowflake when observedBefore is not a snowflake', async () => {
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map());
      const windowSpy = vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);

      await service.runSync(
        'ch-1',
        'p-1',
        [observed('100000000000000000', 'a', '2026-06-01T00:00:00Z')],
        'abc'
      );

      expect(windowSpy).toHaveBeenCalledWith('ch-1', 'p-1', oldestLessLead, 200, {
        lower: 100000000000000000n,
        upper: 100000000000000000n,
      });
    });

    it('returns zero counts when no DB messages match', async () => {
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map());
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'hello')]);

      expect(result).toEqual({ updated: 0, deleted: 0 });
    });

    it('detects and updates an edited message', async () => {
      const row = dbRow('db-1', ['d1'], 'original content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);
      const update = vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);
      const softDelete = vi.spyOn(service, 'softDeleteMessages');

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'edited content')]);

      expect(result).toEqual({ updated: 1, deleted: 0 });
      expect(update).toHaveBeenCalledWith('db-1', 'edited content');
      expect(softDelete).not.toHaveBeenCalled();
      expect(mockPrismaClient.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(1);
      expect(mockPrismaClient.personaPersonalityDigest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { personalityId: 'p-1', sourceRowIds: { hasSome: ['db-1'] } },
        })
      );
    });

    it('does not update when content is unchanged', async () => {
      const row = dbRow('db-1', ['d1'], 'same content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'same content')]);

      expect(result).toEqual({ updated: 0, deleted: 0 });
      expect(update).not.toHaveBeenCalled();
      expect(mockPrismaClient.personaPersonalityDigest.updateMany).not.toHaveBeenCalled();
    });

    it('retains a record when at least ONE of its discord ids is still observed (some, not every)', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'same content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1', 'd2'], createdAt: row.createdAt },
      ]);
      const softDelete = vi.spyOn(service, 'softDeleteMessages');

      // Only d1 is observed; d2 has vanished. A record survives as long as
      // ANY of its ids is present — chunk-partial visibility is not deletion.
      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'same content')]);

      expect(result.deleted).toBe(0);
      expect(softDelete).not.toHaveBeenCalled();
    });

    it('skips a multi-chunk record when a chunk is missing from the observed set (no partial-collation update)', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'part one part two');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1', 'd2'], createdAt: row.createdAt },
      ]);
      const update = vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'part one edited')]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('collates multi-chunk records in DB order before comparing', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'part one part two');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(
        new Map([
          ['d1', row],
          ['d2', row],
        ])
      );
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1', 'd2'], createdAt: row.createdAt },
      ]);
      const update = vi.spyOn(service, 'updateMessageContent');

      // Chunks arrive out of order but collate to the stored content — no edit.
      const result = await service.runSync('ch-1', 'p-1', [
        observed('d2', ' part two'),
        observed('d1', 'part one'),
      ]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('skips edit when chunks are missing from the snapshot (partial fetch)', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'part one part two');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'part one EDITED')]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('soft deletes DB rows absent from the snapshot window', async () => {
      const row = dbRow('db-1', ['d1'], 'still here');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
        {
          id: 'db-2',
          role: 'assistant',
          discordMessageId: ['d-deleted'],
          createdAt: row.createdAt,
        },
      ]);
      const softDelete = vi.spyOn(service, 'softDeleteMessages').mockResolvedValue(1);

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'still here')]);

      expect(result).toEqual({ updated: 0, deleted: 1 });
      expect(softDelete).toHaveBeenCalledWith(['db-2'], []);
    });

    it('passes rows with a chunk older than the snapshot as straddling', async () => {
      const row = dbRow('db-1', ['200000000000000000'], 'still here');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(
        new Map([['200000000000000000', row]])
      );
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        {
          id: 'db-straddling',
          role: 'assistant',
          discordMessageId: ['100000000000000000', '300000000000000000'],
          createdAt: row.createdAt,
        },
        {
          id: 'db-inside',
          role: 'assistant',
          discordMessageId: ['250000000000000000'],
          createdAt: row.createdAt,
        },
        // Not a Discord id: it never counts as older than the snapshot.
        {
          id: 'db-invalid',
          role: 'assistant',
          discordMessageId: ['discord-2'],
          createdAt: row.createdAt,
        },
      ]);
      const softDelete = vi.spyOn(service, 'softDeleteMessages').mockResolvedValue(3);

      await service.runSync('ch-1', 'p-1', [observed('200000000000000000', 'still here')]);

      expect(softDelete).toHaveBeenCalledWith(
        ['db-straddling', 'db-inside', 'db-invalid'],
        ['db-straddling']
      );
    });

    it('ignores soft-deleted DB rows in the edit pass', async () => {
      const row = { ...dbRow('db-1', ['d1'], 'original'), deletedAt: new Date() };
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'edited')]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    describe('rows sharing a Discord id that are all live or all soft-deleted', () => {
      const stubLookup = (
        rows: (Omit<ReturnType<typeof dbRow>, 'deletedAt'> & { deletedAt: Date | null })[]
      ) => {
        mockPrismaClient.conversationHistory.findMany.mockImplementation(
          (args: { where: { deletedAt?: unknown } }) =>
            Promise.resolve(args.where.deletedAt === null ? [] : rows)
        );
        mockPrismaClient.conversationHistory.update.mockResolvedValue({});
        return vi.spyOn(service, 'updateMessageContent');
      };

      it('resolves a lone soft-deleted row (nothing live to defer to)', async () => {
        stubLookup([{ ...dbRow('db-old', ['d1'], 'original'), deletedAt: new Date() }]);

        const resolved = await service.getMessagesByDiscordIds(['d1']);

        expect(resolved.get('d1')?.id).toBe('db-old');
      });

      it('lets a later live row replace an earlier live one (only a deleted row yields)', async () => {
        const update = stubLookup([
          dbRow('db-first', ['d1'], 'original'),
          dbRow('db-second', ['d1'], 'original'),
        ]);

        await service.runSync('ch-1', 'p-1', [observed('d1', 'edited')]);

        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('db-second', 'edited');
      });
    });

    describe.each([
      ['live row first', ['live', 'deleted']],
      ['deleted row first', ['deleted', 'live']],
    ] as const)('a soft-deleted and a live row share a Discord id (%s)', (_label, order) => {
      it('edits the live row and never touches the deleted one', async () => {
        const rows = {
          live: { ...dbRow('db-live', ['d1'], 'original') },
          deleted: { ...dbRow('db-old', ['d1'], 'original'), deletedAt: new Date() },
        };
        mockPrismaClient.conversationHistory.findMany.mockImplementation(
          (args: { where: { deletedAt?: unknown } }) =>
            // The time-window delete pass queries `deletedAt: null`; the Discord-id lookup does not.
            Promise.resolve(args.where.deletedAt === null ? [] : order.map(key => rows[key]))
        );
        mockPrismaClient.conversationHistory.update.mockResolvedValue({});
        const update = vi.spyOn(service, 'updateMessageContent');

        const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'edited')]);

        expect(result.updated).toBe(1);
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith('db-live', 'edited');
        const orderBy = mockPrismaClient.conversationHistory.findMany.mock.calls[0][0].orderBy;
        expect(orderBy[0]).toEqual({ deletedAt: { sort: 'asc', nulls: 'first' } });
      });
    });

    it('returns zero counts when the first DB call throws (never propagates)', async () => {
      vi.spyOn(service, 'getMessagesByDiscordIds').mockRejectedValue(new Error('DB down'));

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'hello')]);

      expect(result).toEqual({ updated: 0, deleted: 0 });
    });

    it('strips bot footers from collated chunks before comparing (no false edit)', async () => {
      const row = dbRow(
        'db-1',
        ['d1', 'd2'],
        'This is the first chunk of a long response. This is the second chunk.'
      );
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(
        new Map([
          ['d1', row],
          ['d2', row],
        ])
      );
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [
        observed('d1', 'This is the first chunk of a long response. '),
        observed('d2', 'This is the second chunk.\n-# Model: [test-model](<https://example.com>)'),
      ]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('updates with footer-stripped content when an edited chunk genuinely differs', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'First chunk original. Second chunk unchanged.');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(
        new Map([
          ['d1', row],
          ['d2', row],
        ])
      );
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);

      const result = await service.runSync('ch-1', 'p-1', [
        observed('d1', 'First chunk was EDITED. '),
        observed('d2', 'Second chunk unchanged.\n-# Model: [test-model](<https://example.com>)'),
      ]);

      expect(result.updated).toBe(1);
      expect(update).toHaveBeenCalledWith(
        'db-1',
        'First chunk was EDITED. Second chunk unchanged.'
      );
    });

    it('strips multi-line footers (model + guest mode) before comparing', async () => {
      const row = dbRow('db-1', ['d1'], 'Hello world!');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [
        observed(
          'd1',
          'Hello world!\n-# Model: [meta-llama/llama-3.3-70b-instruct:free](<https://openrouter.ai/meta-llama/llama-3.3-70b-instruct:free>)\n-# 🆓 Using free model (no API key required)'
        ),
      ]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('does not overwrite non-empty DB content with empty Discord content (voice transcripts)', async () => {
      const row = dbRow('db-1', ['d1'], 'Voice transcript: Hello this is a test message');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([]);
      const update = vi.spyOn(service, 'updateMessageContent');

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', '')]);

      expect(result.updated).toBe(0);
      expect(update).not.toHaveBeenCalled();
    });

    it('logs the sync summary when work was done', async () => {
      const row = dbRow('db-1', ['d1'], 'original content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);
      vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'edited content')]);

      expect(result.updated).toBe(1);
      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ updated: 1, deleted: 0 }),
        'Opportunistic sync completed'
      );
    });

    it('logs the sync summary when the pass only deleted', async () => {
      // The summary is gated on `updated > 0 || deleted > 0`. A delete-only
      // pass is the ONLY case that exercises the second operand — an
      // edit-only pass leaves it short-circuited and unverified.
      const row = dbRow('db-1', ['d1'], 'still here');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
        {
          id: 'db-2',
          role: 'assistant',
          discordMessageId: ['d-deleted'],
          createdAt: row.createdAt,
        },
      ]);
      vi.spyOn(service, 'softDeleteMessages').mockResolvedValue(1);

      await service.runSync('ch-1', 'p-1', [observed('d1', 'still here')]);

      expect(mockLoggerInfo).toHaveBeenCalledWith(
        expect.objectContaining({ updated: 0, deleted: 1 }),
        'Opportunistic sync completed'
      );
    });

    it('stays silent when the snapshot produced no changes', async () => {
      const row = dbRow('db-1', ['d1'], 'same content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);

      await service.runSync('ch-1', 'p-1', [observed('d1', 'same content')]);

      expect(mockLoggerInfo).not.toHaveBeenCalledWith(
        expect.anything(),
        'Opportunistic sync completed'
      );
    });

    it('an observed message with no DB row is skipped, not fatal', async () => {
      // Two ids observed; only d1 has a matching DB row. Without the optional
      // chain on `dbMsg?.deletedAt`, accessing `.deletedAt` on the missing d2
      // record throws — which runSync's outer catch would swallow into a
      // zeroed result, hiding the d1 update this test pins.
      const row = dbRow('db-1', ['d1'], 'original content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);
      vi.spyOn(service, 'updateMessageContent').mockResolvedValue(true);

      const result = await service.runSync('ch-1', 'p-1', [
        observed('d1', 'edited content'),
        observed('d2', 'unrelated content'),
      ]);

      expect(result.updated).toBe(1);
    });

    it('the observed ids reach the query by value', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      await service.runSync('ch-1', 'p-1', [observed('d1', 'x'), observed('d2', 'y')]);

      const firstCallWhere = mockPrismaClient.conversationHistory.findMany.mock.calls[0][0].where;
      expect(firstCallWhere.discordMessageId.hasSome).toEqual(['d1', 'd2']);
    });

    it('the no-match case is logged, not silently zero', async () => {
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      await service.runSync('ch-1', 'p-1', [observed('d1', 'hello')]);

      expect(mockLoggerDebug).toHaveBeenCalledWith(
        expect.objectContaining({ observedCount: expect.any(Number) }),
        'No matching DB messages for sync'
      );
    });

    it('no update is issued when collation returned null', async () => {
      const row = dbRow('db-1', ['d1', 'd2'], 'part one part two');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1', 'd2'], createdAt: row.createdAt },
      ]);

      await service.runSync('ch-1', 'p-1', [observed('d1', 'part one edited')]);

      expect(mockPrismaClient.conversationHistory.update).not.toHaveBeenCalled();
      expect(mockLoggerError).not.toHaveBeenCalledWith(expect.anything(), 'Sync failed');
    });

    it('an edit whose update failed is not counted', async () => {
      const row = dbRow('db-1', ['d1'], 'original content');
      vi.spyOn(service, 'getMessagesByDiscordIds').mockResolvedValue(new Map([['d1', row]]));
      vi.spyOn(service, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-1', role: 'assistant', discordMessageId: ['d1'], createdAt: row.createdAt },
      ]);
      mockPrismaClient.conversationHistory.update.mockRejectedValue(new Error('db down'));

      const result = await service.runSync('ch-1', 'p-1', [observed('d1', 'edited content')]);

      expect(result.updated).toBe(0);
    });
  });

  describe('PluralKit reposts seen by the sync', () => {
    const T = Date.parse('2026-06-01T00:00:00Z');
    const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();
    const ORIGINAL = snowflake(T);
    const COPY = snowflake(T + 1000);
    const EARLIER = snowflake(T - 2000);
    const pluralKitPost = (id: string) => ({
      id,
      content: 'copy',
      createdAt: new Date(T),
      foreignWebhook: { applicationId: PLURALKIT_APP_ID },
    });
    const snapshot = [
      { id: EARLIER, content: 'earlier', createdAt: new Date(T - 2000) },
      pluralKitPost(COPY),
    ];

    /** A service whose window holds one row missing from the snapshot. */
    function serviceWithMissingRow(
      lookup: ProxyMessageLookup,
      role: 'user' | 'assistant'
    ): ConversationSyncService {
      const svc = new ConversationSyncService(mockPrismaClient as unknown as PrismaClient, lookup);
      vi.spyOn(svc, 'getMessagesByDiscordIds').mockResolvedValue(new Map());
      vi.spyOn(svc, 'getMessagesInTimeWindow').mockResolvedValue([
        { id: 'db-row', role, discordMessageId: [ORIGINAL], createdAt: new Date(T) },
      ]);
      return svc;
    }

    it('does not ask about a missing assistant row, though a PluralKit post follows it', async () => {
      // The candidate check runs only when the row is judged: its own-post query must answer
      // so a judged assistant row would reach the lookup and fail the afterEach hook.
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);
      const svc = serviceWithMissingRow(noLookup.lookup, 'assistant');
      const deleteSpy = vi.spyOn(svc, 'softDeleteMessages').mockResolvedValue(1);

      const result = await svc.runSync('ch-1', 'p-1', snapshot);

      expect(result).toEqual({ updated: 0, deleted: 1 });
      expect(deleteSpy).toHaveBeenCalledWith(['db-row'], []);
    });

    it('keeps a missing user row that PluralKit reposted, moved to the copy', async () => {
      const lookup = vi
        .fn<ProxyMessageLookup>()
        .mockResolvedValue({ kind: 'found', copyId: COPY, originalId: ORIGINAL });
      const svc = serviceWithMissingRow(lookup, 'user');
      const deleteSpy = vi.spyOn(svc, 'softDeleteMessages');
      mockPrismaClient.conversationHistory.findMany
        .mockResolvedValueOnce([]) // our own posts
        .mockResolvedValueOnce([{ id: 'db-row' }]) // rows to move
        .mockResolvedValueOnce([{ id: 'db-row', discordMessageId: [ORIGINAL] }]); // re-read under the lock

      const result = await svc.runSync('ch-1', 'p-1', snapshot);

      expect(result).toEqual({ updated: 0, deleted: 0 });
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(mockPrismaClient.conversationHistory.update).toHaveBeenCalledWith({
        where: { id: 'db-row' },
        data: { discordMessageId: { set: [COPY, ORIGINAL] } },
      });
    });

    it('leaves a missing user row live when its lookup is unavailable', async () => {
      const lookup = vi
        .fn<ProxyMessageLookup>()
        .mockResolvedValue({ kind: 'unavailable', rateLimited: false });
      const svc = serviceWithMissingRow(lookup, 'user');
      const deleteSpy = vi.spyOn(svc, 'softDeleteMessages');
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([]);

      const result = await svc.runSync('ch-1', 'p-1', snapshot);

      expect(result).toEqual({ updated: 0, deleted: 0 });
      expect(lookup).toHaveBeenCalledWith(COPY);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(mockPrismaClient.conversationHistory.update).not.toHaveBeenCalled();
    });
  });

  describe('edit pass and moved user rows', () => {
    const T = Date.parse('2026-06-01T00:00:00Z');
    const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();
    const ORIGINAL = snowflake(T);
    const COPY = snowflake(T + 1000);

    /** A service whose snapshot reads the given stored row under each of its ids. */
    function serviceWithRow(role: 'user' | 'assistant', discordMessageId: string[]) {
      const row = {
        id: 'db-row',
        role,
        personaId: 'persona-1',
        discordMessageId,
        content: 'old text',
        deletedAt: null,
        createdAt: new Date(T),
      };
      const svc = new ConversationSyncService(
        mockPrismaClient as unknown as PrismaClient,
        noLookup.lookup
      );
      vi.spyOn(svc, 'getMessagesByDiscordIds').mockResolvedValue(
        new Map(discordMessageId.map(id => [id, row]))
      );
      vi.spyOn(svc, 'getMessagesInTimeWindow').mockResolvedValue([]);
      return svc;
    }

    it('does not edit a moved user row, though both of its ids are observed with new text', async () => {
      const svc = serviceWithRow('user', [COPY, ORIGINAL]);
      const updateSpy = vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'new text', createdAt: new Date(T) },
        { id: COPY, content: 'new text', createdAt: new Date(T) },
      ]);

      expect(updateSpy).not.toHaveBeenCalled();
    });

    it('edits a user row whose two ids ascend, since it is two chunks and not a moved row', async () => {
      const svc = serviceWithRow('user', [ORIGINAL, COPY]);
      const updateSpy = vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'part one', createdAt: new Date(T) },
        { id: COPY, content: 'part two', createdAt: new Date(T) },
      ]);

      expect(updateSpy).toHaveBeenCalledWith('db-row', 'part onepart two');
    });

    it.each([
      ['first id is not a snowflake', ['nope', ORIGINAL], 'part twopart one'],
      ['last id is not a snowflake', [COPY, 'nope'], 'part onepart two'],
    ])('edits a user row whose %s, since it cannot be a moved row', async (_, ids, expected) => {
      const svc = serviceWithRow('user', ids);
      const updateSpy = vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'part one', createdAt: new Date(T) },
        { id: COPY, content: 'part one', createdAt: new Date(T) },
        { id: 'nope', content: 'part two', createdAt: new Date(T) },
      ]);

      expect(updateSpy).toHaveBeenCalledWith('db-row', expected);
    });

    it('clears digests only when an edit changed the wording, not for whitespace alone', async () => {
      const svc = serviceWithRow('assistant', [ORIGINAL]);
      vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'old\ntext', createdAt: new Date(T) },
      ]);
      expect(mockPrismaClient.personaPersonalityDigest.updateMany).not.toHaveBeenCalled();

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'new text', createdAt: new Date(T) },
      ]);
      expect(mockPrismaClient.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(1);
    });

    it('edits an assistant row whose ids descend, as chunks in stored order', async () => {
      const svc = serviceWithRow('assistant', [COPY, ORIGINAL]);
      const updateSpy = vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);

      await svc.runSync('ch-1', 'p-1', [
        { id: ORIGINAL, content: 'part one', createdAt: new Date(T) },
        { id: COPY, content: 'part two', createdAt: new Date(T) },
      ]);

      expect(updateSpy).toHaveBeenCalledWith('db-row', 'part twopart one');
    });
  });

  describe('a snapshot with no valid Discord id', () => {
    it('deletes nothing, since no observed id places the delete window', async () => {
      const T = Date.parse('2026-06-01T00:00:00Z');
      mockPrismaClient.conversationHistory.findMany.mockResolvedValue([
        {
          id: 'db-x',
          role: 'assistant',
          content: 'x',
          deletedAt: null,
          discordMessageId: ['100000000000000000'],
          createdAt: new Date(T),
        },
      ]);
      const deleteSpy = vi.spyOn(service, 'softDeleteMessages').mockResolvedValue(1);

      const result = await service.runSync('ch-1', 'p-1', [
        { id: 'nope', content: 'x', createdAt: new Date(T) },
      ]);

      expect(result).toEqual({ updated: 0, deleted: 0 });
      expect(deleteSpy).not.toHaveBeenCalled();
    });
  });

  describe('user edit propagation hooks', () => {
    const T = Date.parse('2026-06-01T00:00:00Z');
    const MSG_ID = ((BigInt(T) - 1420070400000n) << 22n).toString();

    function makeServiceWithHooks(role: 'user' | 'assistant', content = 'old wording') {
      const writeMemoryContent = vi.fn().mockResolvedValue(true);
      const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);
      const svc = new ConversationSyncService(
        mockPrismaClient as unknown as PrismaClient,
        noLookup.lookup,
        { writeMemoryContent, enqueueFactExtraction }
      );
      const row = {
        id: 'db-row',
        role,
        personaId: 'persona-1',
        discordMessageId: [MSG_ID],
        content,
        deletedAt: null,
        createdAt: new Date(T),
      };
      vi.spyOn(svc, 'getMessagesByDiscordIds').mockResolvedValue(new Map([[MSG_ID, row]]));
      vi.spyOn(svc, 'getMessagesInTimeWindow').mockResolvedValue([]);
      vi.spyOn(svc, 'updateMessageContent').mockResolvedValue(true);
      return { svc, writeMemoryContent, enqueueFactExtraction };
    }

    it('propagates non-whitespace user edits to linked memories via editHooks', async () => {
      mockPrismaClient.memory.findMany.mockResolvedValue([
        {
          id: 'mem-1',
          content: '{user}: old wording\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date(T),
        },
      ]);
      const { svc, writeMemoryContent, enqueueFactExtraction } = makeServiceWithHooks('user');

      const result = await svc.runSync('ch-1', 'p-1', [
        { id: MSG_ID, content: 'new wording', createdAt: new Date(T) },
      ]);

      expect(result.updated).toBe(1);
      expect(writeMemoryContent).toHaveBeenCalledWith(
        'mem-1',
        '{user}: new wording\n{assistant}: reply'
      );
      expect(enqueueFactExtraction).toHaveBeenCalledWith({
        channelId: 'ch-1',
        personalityId: 'p-1',
        sourceMemoryIds: ['mem-1'],
      });
    });

    it('skips memory edit propagation on whitespace-only user edits', async () => {
      mockPrismaClient.memory.findMany.mockResolvedValue([
        {
          id: 'mem-1',
          content: '{user}: old wording\n{assistant}: reply',
          isLocked: false,
          chunkGroupId: null,
          factsExtractedAt: new Date(T),
        },
      ]);
      const { svc, writeMemoryContent, enqueueFactExtraction } = makeServiceWithHooks('user');

      const result = await svc.runSync('ch-1', 'p-1', [
        { id: MSG_ID, content: 'old\nwording', createdAt: new Date(T) },
      ]);

      expect(result.updated).toBe(1);
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(enqueueFactExtraction).not.toHaveBeenCalled();
      expect(mockPrismaClient.$queryRaw).not.toHaveBeenCalled();
    });

    it('does not propagate assistant edits through user-edit memory hooks', async () => {
      const { svc, writeMemoryContent, enqueueFactExtraction } = makeServiceWithHooks('assistant');

      const result = await svc.runSync('ch-1', 'p-1', [
        { id: MSG_ID, content: 'new wording', createdAt: new Date(T) },
      ]);

      expect(result.updated).toBe(1);
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(enqueueFactExtraction).not.toHaveBeenCalled();
      expect(mockPrismaClient.$queryRaw).not.toHaveBeenCalled();
    });

    it('keeps runSync succeeding when propagateUserEditToMemories rejects', async () => {
      mockPrismaClient.memory.findMany.mockRejectedValueOnce(new Error('memory lookup failed'));
      const { svc, writeMemoryContent, enqueueFactExtraction } = makeServiceWithHooks('user');

      const result = await svc.runSync('ch-1', 'p-1', [
        { id: MSG_ID, content: 'new wording', createdAt: new Date(T) },
      ]);

      expect(result.updated).toBe(1);
      expect(writeMemoryContent).not.toHaveBeenCalled();
      expect(enqueueFactExtraction).not.toHaveBeenCalled();
      expect(mockLoggerError).toHaveBeenCalledWith(
        expect.objectContaining({ messageId: 'db-row', channelId: 'ch-1', personalityId: 'p-1' }),
        'Failed to propagate user edit to memories'
      );
    });
  });

  describe('applyLiveDeletes', () => {
    const T = Date.parse('2026-06-01T00:00:00Z');
    const snowflake = (ms: number) => ((BigInt(ms) - 1420070400000n) << 22n).toString();
    const ORIGINAL_1 = snowflake(T);
    const ORIGINAL_2 = snowflake(T + 500);
    const COPY = snowflake(T + 1_000);
    const OBSERVED_BEFORE = snowflake(T + 20_000);

    it('forwards channelId, deletedMessageIds, and evidence through shared prisma, lookup, settledCopies, and editHooks', async () => {
      const lookup = vi.fn<ProxyMessageLookup>().mockResolvedValue({ kind: 'not-found' });
      const writeMemoryContent = vi.fn().mockResolvedValue(true);
      const enqueueFactExtraction = vi.fn().mockResolvedValue(undefined);
      const svc = new ConversationSyncService(mockPrismaClient as unknown as PrismaClient, lookup, {
        writeMemoryContent,
        enqueueFactExtraction,
      });

      // Pass 1: deletes ORIGINAL_1 with a PluralKit webhook message on the page;
      // a surviving quoting row exercises editHooks via cutQuotesFromMemories.
      mockPrismaClient.conversationHistory.findMany
        .mockResolvedValueOnce([
          {
            id: 'row-u1',
            role: 'user',
            discordMessageId: [ORIGINAL_1],
            messageMetadata: null,
          },
        ])
        .mockResolvedValueOnce([]) // judgeMissingUserRows own-post check
        .mockResolvedValueOnce([
          {
            id: 'row-u1',
            role: 'user',
            content: 'secret quote',
            channelId: 'ch-1',
            personaId: 'persona-1',
            personalityId: 'p-1',
            createdAt: new Date(T),
            discordMessageId: [ORIGINAL_1],
          },
        ])
        .mockResolvedValueOnce([
          {
            channelId: 'ch-1',
            personalityId: 'p-1',
            personaId: 'persona-1',
            discordMessageId: ['d-quote-1'],
            messageMetadata: {
              referencedMessages: [{ discordMessageId: ORIGINAL_1, content: 'secret quote' }],
            },
          },
        ]);
      mockPrismaClient.$queryRaw.mockImplementation((strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('FROM conversation_history') && sql.includes('referencedMessages')) {
          return Promise.resolve([{ id: 'quoting-row' }]);
        }
        return Promise.resolve([]);
      });
      mockPrismaClient.memory.findMany
        .mockResolvedValueOnce([]) // pinnedChunkGroups
        .mockResolvedValueOnce([
          {
            id: 'mem-1',
            content: '{user}: reply\n\n[Referenced content: secret quote]\n{assistant}: answer',
            messageIds: ['d-quote-1'],
            isLocked: false,
            chunkGroupId: null,
            factsExtractedAt: new Date(T),
          },
        ]);
      mockPrismaClient.conversationHistory.updateMany.mockResolvedValue({ count: 1 });

      const evidence = {
        observedBefore: OBSERVED_BEFORE,
        complete: true,
        messages: [{ discordMessageId: COPY, foreignWebhook: { applicationId: PLURALKIT_APP_ID } }],
      };

      const first = await svc.applyLiveDeletes({
        channelId: 'ch-1',
        deletedMessageIds: [ORIGINAL_1],
        evidence,
      });

      expect(first).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(COPY);
      expect(writeMemoryContent).toHaveBeenCalledWith(
        'mem-1',
        '{user}: reply\n{assistant}: answer'
      );
      expect(enqueueFactExtraction).toHaveBeenCalledWith({
        channelId: 'ch-1',
        personalityId: 'p-1',
        sourceMemoryIds: ['mem-1'],
      });

      // Pass 2: another user delete referencing the same COPY reuses settledCopies
      // without re-calling lookup.
      mockPrismaClient.$queryRaw.mockResolvedValue([]);
      mockPrismaClient.conversationHistory.findMany
        .mockResolvedValueOnce([
          {
            id: 'row-u2',
            role: 'user',
            discordMessageId: [ORIGINAL_2],
            messageMetadata: null,
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            id: 'row-u2',
            role: 'user',
            content: 'second message',
            channelId: 'ch-1',
            personaId: 'persona-1',
            personalityId: 'p-1',
            createdAt: new Date(T + 500),
            discordMessageId: [ORIGINAL_2],
          },
        ]);

      const second = await svc.applyLiveDeletes({
        channelId: 'ch-1',
        deletedMessageIds: [ORIGINAL_2],
        evidence,
      });

      expect(second).toEqual({
        forgotten: 1,
        needsEvidence: [],
        deferred: [],
        unmatched: [],
      });
      expect(lookup).toHaveBeenCalledTimes(1);
    });
  });
});
