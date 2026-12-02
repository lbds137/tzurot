/**
 * Unit Tests for PgvectorSiblingExpander
 *
 * Tests sibling chunk retrieval and expansion.
 * Uses mock prisma directly instead of constructing full adapter instances.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchChunkSiblingsBatched, expandWithSiblings } from './PgvectorSiblingExpander.js';
import type { PgvectorMemoryDocument } from './PgvectorTypes.js';

const { mockLogger } = vi.hoisted(() => ({
  mockLogger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

vi.mock('../utils/promptPlaceholders.js', () => ({
  replacePromptPlaceholders: (content: string) => content,
}));

describe('PgvectorSiblingExpander', () => {
  let mockPrisma: { $queryRaw: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma = {
      $queryRaw: vi.fn(),
    };
  });

  describe('fetchChunkSiblingsBatched', () => {
    it('fetches all chunks across multiple groups ordered by group, then chunkIndex within a group', async () => {
      const row = (id: string, groupId: string, chunkIndex: number, content: string) => ({
        id,
        content,
        persona_id: 'persona-123',
        personality_id: 'personality-456',
        chunk_group_id: groupId,
        chunk_index: chunkIndex,
        total_chunks: 2,
        session_id: null,
        canon_scope: 'personal',
        summary_type: null,
        channel_id: null,
        guild_id: null,
        message_ids: null,
        senders: null,
        created_at: new Date(),
        distance: 0,
        persona_name: 'Test Persona',
        owner_username: 'testuser',
        personality_name: 'Test Personality',
      });

      // Rows arrive in the SQL's deterministic order: chunk_group_id ASC, then
      // chunk_index ASC within each group.
      mockPrisma.$queryRaw.mockResolvedValue([
        row('mem-1', 'group-abc', 0, 'Chunk 1 content'),
        row('mem-2', 'group-abc', 1, 'Chunk 2 content'),
        row('mem-3', 'group-def', 0, 'Chunk 3 content'),
        row('mem-4', 'group-def', 1, 'Chunk 4 content'),
      ]);

      const result = await fetchChunkSiblingsBatched(
        mockPrisma as never,
        ['group-abc', 'group-def'],
        'persona-123'
      );

      expect(result).toHaveLength(4);
      expect(result.map(doc => doc.pageContent)).toEqual([
        'Chunk 1 content',
        'Chunk 2 content',
        'Chunk 3 content',
        'Chunk 4 content',
      ]);
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('selects the memory-archive summarizer columns — guards against the column missing from ITS select becoming `undefined` at runtime', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([]);

      await fetchChunkSiblingsBatched(mockPrisma as never, ['group-abc'], 'persona-123');

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      const [strings] = mockPrisma.$queryRaw.mock.calls[0] as [readonly string[]];
      const sqlString = strings.join('');
      expect(sqlString).toContain('m.assistant_summary');
      expect(sqlString).toContain('m.summary_status');
      expect(sqlString).toContain('m.summary_prompt_version');
    });

    it('never selects thinking_content in sibling expansion queries', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([]);

      await fetchChunkSiblingsBatched(mockPrisma as never, ['group-abc'], 'persona-123');

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      const [strings] = mockPrisma.$queryRaw.mock.calls[0] as [readonly string[]];
      const sqlString = strings.join('');
      expect(sqlString).not.toContain('thinking_content');
    });
  });

  describe('expandWithSiblings', () => {
    it('should return documents with sibling chunks when chunk groups exist', async () => {
      // Mock the initial query result (chunk 1 of 3)
      const initialResult: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Chunk 1 content',
          metadata: {
            id: 'mem-1',
            chunkGroupId: 'group-abc',
            chunkIndex: 0,
            totalChunks: 3,
            personaId: 'persona-123',
            personalityId: 'personality-456',
          },
        },
      ];

      // All chunks in the group
      const allChunks = [
        {
          id: 'mem-1',
          content: 'Chunk 1 content',
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          chunk_group_id: 'group-abc',
          chunk_index: 0,
          total_chunks: 3,
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test Persona',
          owner_username: 'testuser',
          personality_name: 'Test Personality',
        },
        {
          id: 'mem-2',
          content: 'Chunk 2 content',
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          chunk_group_id: 'group-abc',
          chunk_index: 1,
          total_chunks: 3,
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test Persona',
          owner_username: 'testuser',
          personality_name: 'Test Personality',
        },
        {
          id: 'mem-3',
          content: 'Chunk 3 content',
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          chunk_group_id: 'group-abc',
          chunk_index: 2,
          total_chunks: 3,
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test Persona',
          owner_username: 'testuser',
          personality_name: 'Test Personality',
        },
      ];

      mockPrisma.$queryRaw.mockResolvedValue(allChunks);

      const expanded = await expandWithSiblings(mockPrisma as never, initialResult, 'persona-123');

      // Should have expanded to include all 3 chunks
      expect(expanded).toHaveLength(3);
      expect(expanded[0].pageContent).toBe('Chunk 1 content');
      expect(expanded[1].pageContent).toBe('Chunk 2 content');
      expect(expanded[2].pageContent).toBe('Chunk 3 content');
    });

    it('should not duplicate chunks when multiple chunks from same group match', async () => {
      // Initial results include 2 chunks from same group
      const initialResults: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Chunk 1 content',
          metadata: {
            id: 'mem-1',
            chunkGroupId: 'group-abc',
            chunkIndex: 0,
            totalChunks: 3,
          },
        },
        {
          pageContent: 'Chunk 2 content',
          metadata: {
            id: 'mem-2',
            chunkGroupId: 'group-abc',
            chunkIndex: 1,
            totalChunks: 3,
          },
        },
      ];

      // All chunks in group
      const siblingResults = [
        {
          id: 'mem-1',
          content: 'Chunk 1 content',
          chunk_group_id: 'group-abc',
          chunk_index: 0,
          total_chunks: 3,
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test',
          owner_username: 'test',
          personality_name: 'Test',
        },
        {
          id: 'mem-2',
          content: 'Chunk 2 content',
          chunk_group_id: 'group-abc',
          chunk_index: 1,
          total_chunks: 3,
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test',
          owner_username: 'test',
          personality_name: 'Test',
        },
        {
          id: 'mem-3',
          content: 'Chunk 3 content',
          chunk_group_id: 'group-abc',
          chunk_index: 2,
          total_chunks: 3,
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test',
          owner_username: 'test',
          personality_name: 'Test',
        },
      ];

      mockPrisma.$queryRaw.mockResolvedValue(siblingResults);

      const expanded = await expandWithSiblings(mockPrisma as never, initialResults, 'persona-123');

      // Should have exactly 3 chunks (no duplicates)
      expect(expanded).toHaveLength(3);

      // Verify unique IDs
      const ids = expanded.map(doc => doc.metadata?.id);
      expect(new Set(ids).size).toBe(3);
    });

    it('should return original documents when no chunk groups exist', async () => {
      // Documents without chunk metadata
      const documents: PgvectorMemoryDocument[] = [
        { pageContent: 'Regular memory 1', metadata: { id: 'mem-1' } },
        { pageContent: 'Regular memory 2', metadata: { id: 'mem-2' } },
      ];

      const result = await expandWithSiblings(mockPrisma as never, documents, 'persona-123');

      // Should return original documents unchanged
      expect(result).toEqual(documents);
      // Should not make any sibling queries
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('batches every chunk group into ONE sibling query (over-fetch tail rows stop paying per-group round trips)', async () => {
      // Two distinct groups among the vector-matched rows — the pre-batch
      // implementation issued one sequential per-group fetch. The input lists
      // the later-sorting group's head (group-b) FIRST, so first-occurrence
      // merge order deliberately differs from the SQL's chunk_group_id ASC
      // row order — a plain SQL-order merge would interleave differently.
      const initialResults: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Group B head',
          metadata: { id: 'b-0', chunkGroupId: 'group-b', chunkIndex: 0 },
        },
        {
          pageContent: 'Group A head',
          metadata: { id: 'a-0', chunkGroupId: 'group-a', chunkIndex: 0 },
        },
      ];
      const row = (id: string, groupId: string, chunkIndex: number) => ({
        id,
        content: `${groupId} chunk ${chunkIndex}`,
        chunk_group_id: groupId,
        chunk_index: chunkIndex,
        total_chunks: 2,
        persona_id: 'persona-123',
        personality_id: 'personality-456',
        session_id: null,
        canon_scope: null,
        summary_type: null,
        channel_id: null,
        guild_id: null,
        message_ids: null,
        senders: null,
        created_at: new Date(),
        distance: 0,
        persona_name: 'Test',
        owner_username: 'test',
        personality_name: 'Test',
      });
      mockPrisma.$queryRaw.mockResolvedValue([
        row('a-0', 'group-a', 0),
        row('a-1', 'group-a', 1),
        row('b-0', 'group-b', 0),
        row('b-1', 'group-b', 1),
      ]);

      const expanded = await expandWithSiblings(mockPrisma as never, initialResults, 'persona-123');

      // ONE round trip total, however many groups the (possibly over-fetched)
      // candidate list carries.
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      // The IN-list covers every requested group.
      const [strings, , groupIdsArg] = mockPrisma.$queryRaw.mock.calls[0] as [
        readonly string[],
        unknown,
        unknown[],
      ];
      expect(strings.join('')).toContain('m.chunk_group_id = ANY(');
      // The requested group list follows first-occurrence order of the
      // matched heads (group-b's head is the first input document).
      expect(groupIdsArg).toEqual(['group-b', 'group-a']);
      // Both groups fully expanded, deduped against the seen head chunks.
      // The heads keep their input order (b-0, a-0) and each group's sibling
      // rides directly after its own head's group in first-occurrence order:
      // group-b's sibling, then group-a's — NOT the SQL's group-a-first row
      // order, which is what pins the per-group re-split merge.
      expect(expanded.map(doc => doc.metadata?.id)).toEqual(['b-0', 'a-0', 'b-1', 'a-1']);
    });

    it('returns the original documents unchanged when the batched sibling fetch fails (fail-soft)', async () => {
      const initialResults: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Chunk 1 content',
          metadata: {
            id: 'mem-1',
            chunkGroupId: 'group-abc',
            chunkIndex: 0,
            totalChunks: 3,
          },
        },
      ];
      const fetchError = new Error('sibling fetch failed');
      mockPrisma.$queryRaw.mockRejectedValue(fetchError);

      const result = await expandWithSiblings(mockPrisma as never, initialResults, 'persona-123');

      // No expansion, no throw: the turn keeps the original documents.
      expect(result).toEqual(initialResults);
      expect(result).toHaveLength(1);

      // The failure is logged with the group count for diagnosis.
      expect(mockLogger.error).toHaveBeenCalledTimes(1);
      const [fields, message] = mockLogger.error.mock.calls[0] as [Record<string, unknown>, string];
      expect(fields.err).toBe(fetchError);
      expect(fields.chunkGroupCount).toBe(1);
      expect(fields.chunkGroupIds).toEqual(['group-ab']);
      expect(message).toBe('Failed to fetch chunk siblings');
    });

    it('should handle null chunkGroupId from database (PostgreSQL null vs undefined)', async () => {
      // Documents with explicit null chunkGroupId (as PostgreSQL would return)
      const documents: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Memory with null chunkGroupId',
          metadata: {
            id: 'mem-1',
            chunkGroupId: null as unknown as string, // PostgreSQL returns null, not undefined
          },
        },
        {
          pageContent: 'Memory with undefined chunkGroupId',
          metadata: {
            id: 'mem-2',
            // chunkGroupId is undefined (not set)
          },
        },
      ];

      // Should not throw "Cannot read properties of null (reading 'length')"
      const result = await expandWithSiblings(mockPrisma as never, documents, 'persona-123');

      // Should return original documents since no valid chunk groups
      expect(result).toEqual(documents);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('should handle null id in metadata from database', async () => {
      // Documents with null id (edge case from database)
      const documents: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Memory with null id',
          metadata: {
            id: null as unknown as string, // PostgreSQL null
            chunkGroupId: 'group-abc',
          },
        },
      ];

      const siblingResults = [
        {
          id: null, // Sibling also has null id
          content: 'Sibling content',
          chunk_group_id: 'group-abc',
          chunk_index: 0,
          total_chunks: 2,
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test',
          owner_username: 'test',
          personality_name: 'Test',
        },
        {
          id: 'mem-2',
          content: 'Valid sibling',
          chunk_group_id: 'group-abc',
          chunk_index: 1,
          total_chunks: 2,
          persona_id: 'persona-123',
          personality_id: 'personality-456',
          session_id: null,
          canon_scope: null,
          summary_type: null,
          channel_id: null,
          guild_id: null,
          message_ids: null,
          senders: null,
          created_at: new Date(),
          distance: 0,
          persona_name: 'Test',
          owner_username: 'test',
          personality_name: 'Test',
        },
      ];

      mockPrisma.$queryRaw.mockResolvedValue(siblingResults);

      // Should not throw when encountering null ids
      const result = await expandWithSiblings(mockPrisma as never, documents, 'persona-123');

      // Should include the valid sibling
      expect(result.some(doc => doc.metadata?.id === 'mem-2')).toBe(true);
    });

    it('should handle empty string chunkGroupId', async () => {
      // Document with empty string chunkGroupId
      const documents: PgvectorMemoryDocument[] = [
        {
          pageContent: 'Memory with empty chunkGroupId',
          metadata: {
            id: 'mem-1',
            chunkGroupId: '', // Empty string should be treated as no group
          },
        },
      ];

      const result = await expandWithSiblings(mockPrisma as never, documents, 'persona-123');

      // Should return original since empty string is not a valid group
      expect(result).toEqual(documents);
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
    });
  });
});
