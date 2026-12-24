/**
 * Tests for /user/memory routes
 *
 * Tests LTM (Long-Term Memory) management endpoints:
 * - GET /stats - Get memory statistics for a personality
 * - POST /search - Semantic search of memories
 * - GET /list - Paginated list of memories for browsing
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

// Hoisted mocks must be declared with vi.hoisted
const { mockGenerateEmbedding, mockIsEmbeddingServiceAvailable } = vi.hoisted(() => ({
  mockGenerateEmbedding: vi.fn(),
  mockIsEmbeddingServiceAvailable: vi.fn(),
}));

// Mock EmbeddingService
vi.mock('../../services/EmbeddingService.js', () => ({
  generateEmbedding: mockGenerateEmbedding,
  formatAsVector: vi.fn((embedding: number[]) => `[${embedding.join(',')}]`),
  isEmbeddingServiceAvailable: mockIsEmbeddingServiceAvailable,
}));

// Mock dependencies before imports
vi.mock('@tzurot/common-types/utils/deterministicUuid', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/utils/deterministicUuid')
  >('@tzurot/common-types/utils/deterministicUuid');
  return {
    ...actual,
    generateUserPersonalityConfigUuid: vi.fn(
      (userId: string, personalityId: string) => `config-${userId}-${personalityId}`
    ),
  };
});

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

// Uses the shared mock at `src/services/__mocks__/AuthMiddleware.ts`
// (auto-discovered by vitest). Passes `getOrCreateUserService` through to
// the real implementation and stubs `requireUserAuth` / `requireProvisionedUser`
// as passthrough middleware.
vi.mock('../../services/AuthMiddleware.js');

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

// Mock Prisma
const mockPrisma = {
  user: {
    findUnique: vi.fn(),
  },
  personality: {
    findUnique: vi.fn(),
  },
  persona: {
    findMany: vi.fn(),
  },
  userPersonalityConfig: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  memory: {
    count: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    groupBy: vi.fn(),
  },
  $queryRaw: vi.fn(),
  // semantic search runs through queryRawWithExactVectorSearch (set_config + query in one batch)
  $executeRaw: vi.fn().mockResolvedValue(1),
  $transaction: vi.fn((ops: unknown[]) => Promise.all(ops)),
};

import { handleGetStats } from './memory.js';
import { handleSetSessionMode } from './memoryMode.js';
import { createMemoryModeRedisDouble } from '../../test/memoryModeRedisDouble.js';
import { handleSearch } from './memorySearch.js';
import { handleList } from './memoryList.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Test constants
const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';
const TEST_PERSONA_ID = '00000000-0000-0000-0000-000000000002';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000003';
const TEST_DISCORD_USER_ID = 'discord-user-123';

// Helper to create mock request/response
function createMockReqRes(body: Record<string, unknown> = {}, query: Record<string, unknown> = {}) {
  const req = {
    body,
    query,
    params: {},
    userId: TEST_DISCORD_USER_ID,
    provisionedUserId: TEST_USER_ID,
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as Request & { userId: string };

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

describe('/user/memory routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default mocks
    mockPrisma.user.findUnique.mockResolvedValue({
      id: TEST_USER_ID,
      discordId: TEST_DISCORD_USER_ID,
      defaultPersonaId: TEST_PERSONA_ID,
    });

    mockPrisma.personality.findUnique.mockResolvedValue({
      id: TEST_PERSONALITY_ID,
      name: 'Test Personality',
    });

    mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
      personaId: TEST_PERSONA_ID,
      configOverrides: null,
    });

    mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});

    mockPrisma.persona.findMany.mockResolvedValue([{ id: TEST_PERSONA_ID }]);

    mockPrisma.memory.count.mockResolvedValue(0);
    mockPrisma.memory.findFirst.mockResolvedValue(null);
    mockPrisma.memory.findMany.mockResolvedValue([]);
    mockPrisma.memory.groupBy.mockResolvedValue([]);
  });

  // Route wiring (paths, middleware, registration order) is owned by the
  // generated mounts.ts — `pnpm ops codegen:routes --check` pins it against
  // the manifest, so these tests exercise the handlers directly.
  describe('GET /api/user/memory/stats', () => {
    it('should reject missing personalityId', async () => {
      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('personalityId'),
        })
      );
    });

    it('should reject an empty personalityId', async () => {
      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: '' });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
    });

    it('rejects a repeated personalityId query key with a 400', async () => {
      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      // Express parses ?personalityId=a&personalityId=b as an array; must fail validation.
      const { req, res } = createMockReqRes({}, { personalityId: [TEST_PERSONALITY_ID, 'other'] });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
    });

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return stats with zero counts when user has no persona', async () => {
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);
      mockPrisma.persona.findMany.mockResolvedValue([]);
      mockPrisma.user.findUnique.mockResolvedValue({ defaultPersonaId: null });

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: TEST_PERSONALITY_ID,
          personaId: null,
          totalCount: 0,
          lockedCount: 0,
          oldestMemory: null,
          newestMemory: null,
          freshModeEnabled: false,
          personas: [],
        })
      );
    });

    it('should return stats when user has memories', async () => {
      const oldestDate = new Date('2024-01-01');
      const newestDate = new Date('2024-06-01');

      mockPrisma.memory.count
        .mockResolvedValueOnce(42) // total count
        .mockResolvedValueOnce(5); // locked count
      mockPrisma.memory.findFirst
        .mockResolvedValueOnce({ createdAt: oldestDate }) // oldest
        .mockResolvedValueOnce({ createdAt: newestDate }); // newest

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personalityId: TEST_PERSONALITY_ID,
          personalityName: 'Test Personality',
          personaId: TEST_PERSONA_ID,
          totalCount: 42,
          lockedCount: 5,
          oldestMemory: oldestDate.toISOString(),
          newestMemory: newestDate.toISOString(),
          freshModeEnabled: false,
        })
      );
    });

    it('counts across every owned persona while reporting the active persona', async () => {
      mockPrisma.persona.findMany.mockResolvedValue([
        { id: TEST_PERSONA_ID },
        { id: 'sibling-persona-uuid' },
      ]);
      mockPrisma.memory.count.mockResolvedValue(3);

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.count).toHaveBeenCalledWith({
        where: expect.objectContaining({
          personaId: { in: [TEST_PERSONA_ID, 'sibling-persona-uuid'] },
        }),
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ personaId: TEST_PERSONA_ID, totalCount: 3 })
      );
    });

    it('returns per-persona counts (locked split across personas), sorted by name then id', async () => {
      const PERSONA_B = '00000000-0000-0000-0000-0000000000b2';
      const PERSONA_C = '00000000-0000-0000-0000-0000000000c3';
      mockPrisma.persona.findMany
        .mockResolvedValueOnce([{ id: PERSONA_C }, { id: PERSONA_B }, { id: TEST_PERSONA_ID }])
        .mockResolvedValueOnce([
          { id: PERSONA_C, name: 'Zed' },
          { id: PERSONA_B, name: 'Alpha' },
          { id: TEST_PERSONA_ID, name: 'Alpha' },
        ]);
      mockPrisma.memory.groupBy.mockImplementation((args: { where: { isLocked?: boolean } }) =>
        Promise.resolve(
          args.where.isLocked === true
            ? [
                { personaId: PERSONA_B, _count: { _all: 1 } },
                { personaId: PERSONA_C, _count: { _all: 2 } },
              ]
            : [
                { personaId: PERSONA_C, _count: { _all: 4 } },
                { personaId: PERSONA_B, _count: { _all: 3 } },
                { personaId: TEST_PERSONA_ID, _count: { _all: 2 } },
                { personaId: null, _count: { _all: 9 } },
              ]
        )
      );

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personas: [
            { personaId: TEST_PERSONA_ID, name: 'Alpha', totalCount: 2, lockedCount: 0 },
            { personaId: PERSONA_B, name: 'Alpha', totalCount: 3, lockedCount: 1 },
            { personaId: PERSONA_C, name: 'Zed', totalCount: 4, lockedCount: 2 },
          ],
        })
      );
      expect(mockPrisma.memory.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          by: ['personaId'],
          where: expect.objectContaining({
            personalityId: TEST_PERSONALITY_ID,
            visibility: 'normal',
          }),
        })
      );
    });

    it('returns an empty personas array when no owned persona has memories', async () => {
      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ personas: [] }));
    });

    it('should return freshModeEnabled true when a fresh session is active', async () => {
      const freshSession = JSON.stringify({
        userId: TEST_DISCORD_USER_ID,
        personalityId: TEST_PERSONALITY_ID,
        enabledAt: '2026-01-15T12:00:00.000Z',
        expiresAt: null,
        duration: 'forever',
      });
      const mockRedis = {
        // The stats read is one MGET over the character and all keys, in that order
        mget: vi
          .fn()
          .mockImplementation((keys: string[]) =>
            Promise.resolve(
              keys.map(key => (key.endsWith(`:${TEST_PERSONALITY_ID}`) ? freshSession : null))
            )
          ),
      };

      const handler = handleGetStats({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        redis: mockRedis as unknown as import('ioredis').Redis,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          freshModeEnabled: true,
        })
      );
    });

    it('follows the named mode set through PUT /memory/mode over the Redis double', async () => {
      // A valid UUID: the PUT body schema rejects the all-zero fixture ids
      const modePersonalityId = '550e8400-e29b-41d4-a716-446655440002';
      const double = createMemoryModeRedisDouble();
      const deps = {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        redis: double.redis,
      } as unknown as Parameters<typeof handleGetStats>[0];
      const putMode = handleSetSessionMode(deps);
      const getStats = handleGetStats(deps);

      const statsFor = async (): Promise<unknown> => {
        const { req, res } = createMockReqRes({}, { personalityId: modePersonalityId });
        await getStats(req, res, vi.fn());
        return vi.mocked(res.json).mock.calls[0]?.[0];
      };

      const incognito = createMockReqRes({
        personalityId: modePersonalityId,
        mode: 'incognito',
        duration: '1h',
      });
      await putMode(incognito.req, incognito.res, vi.fn());
      expect(incognito.res.json).toHaveBeenCalledWith(
        expect.objectContaining({ effectiveMode: 'incognito' })
      );
      await expect(statsFor()).resolves.toMatchObject({
        freshModeEnabled: true,
        effectiveMode: 'incognito',
      });

      const offRecord = createMockReqRes({
        personalityId: modePersonalityId,
        mode: 'offRecord',
        duration: 'forever',
      });
      await putMode(offRecord.req, offRecord.res, vi.fn());
      await expect(statsFor()).resolves.toMatchObject({
        freshModeEnabled: false,
        effectiveMode: 'offRecord',
      });
    });

    it('reports the global all session as the effective mode when only all is set', async () => {
      const double = createMemoryModeRedisDouble();
      const deps = {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        redis: double.redis,
      } as unknown as Parameters<typeof handleGetStats>[0];
      const putMode = handleSetSessionMode(deps);
      const getStats = handleGetStats(deps);
      const modePersonalityId = '550e8400-e29b-41d4-a716-446655440002';

      const allFresh = createMockReqRes({
        personalityId: 'all',
        mode: 'fresh',
        duration: 'forever',
      });
      await putMode(allFresh.req, allFresh.res, vi.fn());

      const { req, res } = createMockReqRes({}, { personalityId: modePersonalityId });
      await getStats(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ freshModeEnabled: true, effectiveMode: 'fresh' })
      );
    });
  });

  describe('POST /api/user/memory/search', () => {
    const TEST_EMBEDDING = new Array(1536).fill(0.1);

    beforeEach(() => {
      // Setup default mocks for search
      mockIsEmbeddingServiceAvailable.mockReturnValue(true);
      mockGenerateEmbedding.mockResolvedValue(TEST_EMBEDDING);
      mockPrisma.$queryRaw.mockResolvedValue([]);
    });

    it('should return 503 when embedding service is not available', async () => {
      mockIsEmbeddingServiceAvailable.mockReturnValue(false);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search' }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'SERVICE_UNAVAILABLE',
        })
      );
    });

    it('should reject missing query', async () => {
      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('query'),
        })
      );
    });

    it('should reject empty query', async () => {
      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: '' }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should return 400 for query exceeding max length', async () => {
      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const longQuery = 'a'.repeat(501); // Exceeds 500 char limit
      const { req, res } = createMockReqRes({ query: longQuery }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('exceeds maximum length'),
        })
      );
    });

    it('should return empty results when user has no persona', async () => {
      mockPrisma.persona.findMany.mockResolvedValue([]);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search' }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          results: [],
          count: 0,
          hasMore: false,
        })
      );
    });

    it('should return semantic search results with searchType', async () => {
      const mockResults = [
        {
          id: 'memory-1',
          content: 'Test memory content',
          distance: 0.1,
          created_at: new Date('2025-01-01'),
          updated_at: new Date('2025-01-01'),
          personality_id: TEST_PERSONALITY_ID,
          personality_name: 'Test Personality',
          is_locked: false,
        },
      ];
      mockPrisma.$queryRaw.mockResolvedValue(mockResults);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search' }, {});

      await handler(req, res, vi.fn());

      expect(mockGenerateEmbedding).toHaveBeenCalledWith('test search');
      expect(mockPrisma.$queryRaw).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          results: expect.arrayContaining([
            expect.objectContaining({
              id: 'memory-1',
              content: 'Test memory content',
              similarity: 0.9, // 1 - 0.1 = 0.9
              personalityName: 'Test Personality',
              isLocked: false,
            }),
          ]),
          hasMore: false,
          searchType: 'semantic',
        })
      );
    });

    it('should fallback to text search when semantic returns no results', async () => {
      const textResults = [
        {
          id: 'memory-text-1',
          content: 'Memory containing Draco the dragon',
          created_at: new Date('2025-01-01'),
          updated_at: new Date('2025-01-01'),
          personality_id: TEST_PERSONALITY_ID,
          personality_name: 'Test Personality',
          is_locked: false,
        },
      ];
      // First call (semantic) returns empty, second call (text) returns results
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([]) // semantic search - no results
        .mockResolvedValueOnce(textResults); // text search - has results

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'Draco' }, {});

      await handler(req, res, vi.fn());

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          results: expect.arrayContaining([
            expect.objectContaining({
              id: 'memory-text-1',
              content: 'Memory containing Draco the dragon',
              similarity: null, // Text search has no similarity
              personalityName: 'Test Personality',
            }),
          ]),
          searchType: 'text',
        })
      );
    });

    it('should return empty when both semantic and text search find nothing', async () => {
      // Both searches return empty
      mockPrisma.$queryRaw
        .mockResolvedValueOnce([]) // semantic search
        .mockResolvedValueOnce([]); // text search

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'nonexistent' }, {});

      await handler(req, res, vi.fn());

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          results: [],
          count: 0,
          searchType: 'text', // Falls through to text, which also returns empty
        })
      );
    });

    it('should reject limit exceeding max 50', async () => {
      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search', limit: 100 }, {});

      await handler(req, res, vi.fn());

      // MemorySearchSchema validates limit with .max(50), so 100 is rejected
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('limit'),
        })
      );
    });

    it('should handle embedding generation error', async () => {
      mockGenerateEmbedding.mockRejectedValue(new Error('OpenAI API error'));

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search' }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'INTERNAL_ERROR',
        })
      );
    });

    it('should detect hasMore when results exceed limit', async () => {
      // Return 6 results when limit is 5 (default)
      const mockResults = Array.from({ length: 6 }, (_, i) => ({
        id: `memory-${i}`,
        content: `Content ${i}`,
        distance: 0.1,
        created_at: new Date('2025-01-01'),
        updated_at: new Date('2025-01-01'),
        personality_id: TEST_PERSONALITY_ID,
        personality_name: 'Test Personality',
        is_locked: false,
      }));
      mockPrisma.$queryRaw.mockResolvedValue(mockResults);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      // Request with limit=5, but API returns 6 to check for hasMore
      const { req, res } = createMockReqRes({ query: 'test search', limit: 5 }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      // The response should only include 5 results (not 6)
      const responseCall = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(responseCall.results.length).toBeLessThanOrEqual(5);
      expect(responseCall.hasMore).toBe(true);
    });

    it('should skip semantic search when preferTextSearch is true', async () => {
      const textResults = [
        {
          id: 'memory-text-1',
          content: 'Memory from text search',
          created_at: new Date('2025-01-01'),
          updated_at: new Date('2025-01-01'),
          personality_id: TEST_PERSONALITY_ID,
          personality_name: 'Test Personality',
          is_locked: false,
        },
      ];
      mockPrisma.$queryRaw.mockResolvedValue(textResults);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search', preferTextSearch: true }, {});

      await handler(req, res, vi.fn());

      // Should NOT call generateEmbedding when preferTextSearch is true
      expect(mockGenerateEmbedding).not.toHaveBeenCalled();
      // Should only make one query (text search), not two (semantic + fallback)
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          searchType: 'text',
        })
      );
    });

    it('should return 503 when embedding service returns null', async () => {
      mockGenerateEmbedding.mockResolvedValue(null);

      const handler = handleSearch({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ query: 'test search' }, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'SERVICE_UNAVAILABLE',
        })
      );
    });
  });

  describe('GET /api/user/memory/list', () => {
    it('should return empty list when user has no persona', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({ defaultPersonaId: null });

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memories: [],
          total: 0,
          hasMore: false,
        })
      );
    });

    it('should return paginated memories', async () => {
      const mockMemories = [
        {
          id: 'memory-1',
          content: 'Test memory 1',
          createdAt: new Date('2025-06-15'),
          updatedAt: new Date('2025-06-15'),
          personalityId: TEST_PERSONALITY_ID,
          isLocked: false,
          personality: { name: 'test', displayName: 'Test Personality' },
        },
        {
          id: 'memory-2',
          content: 'Test memory 2',
          createdAt: new Date('2025-06-14'),
          updatedAt: new Date('2025-06-14'),
          personalityId: TEST_PERSONALITY_ID,
          isLocked: true,
          personality: { name: 'test', displayName: 'Test Personality' },
        },
      ];

      mockPrisma.memory.count.mockResolvedValue(2);
      mockPrisma.memory.findMany.mockResolvedValue(mockMemories);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { limit: '10', offset: '0' });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memories: expect.arrayContaining([
            expect.objectContaining({
              id: 'memory-1',
              content: 'Test memory 1',
              personalityName: 'Test Personality',
              isLocked: false,
            }),
            expect.objectContaining({
              id: 'memory-2',
              isLocked: true,
            }),
          ]),
          total: 2,
          limit: 10,
          offset: 0,
          hasMore: false,
        })
      );
    });

    it('should filter by personalityId when provided', async () => {
      mockPrisma.memory.count.mockResolvedValue(0);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personalityId: TEST_PERSONALITY_ID,
          }),
        })
      );
    });

    it('should clamp limit to max 50', async () => {
      mockPrisma.memory.count.mockResolvedValue(0);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { limit: '100' });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 50,
        })
      );
    });

    it('should use default limit when not specified', async () => {
      mockPrisma.memory.count.mockResolvedValue(0);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {});

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 15, // Default limit
        })
      );
    });

    it('should handle pagination offset', async () => {
      mockPrisma.memory.count.mockResolvedValue(25);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { limit: '10', offset: '10' });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 10,
          take: 10,
        })
      );
    });

    it('should detect hasMore correctly', async () => {
      const mockMemories = [
        {
          id: 'memory-1',
          content: 'Test memory',
          createdAt: new Date(),
          updatedAt: new Date(),
          personalityId: TEST_PERSONALITY_ID,
          isLocked: false,
          personality: { name: 'test', displayName: 'Test' },
        },
      ];

      mockPrisma.memory.count.mockResolvedValue(25);
      mockPrisma.memory.findMany.mockResolvedValue(mockMemories);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { limit: '10', offset: '0' });

      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          hasMore: true, // 0 + 1 < 25
        })
      );
    });

    it('should support sort order parameters', async () => {
      mockPrisma.memory.count.mockResolvedValue(0);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { sort: 'updatedAt', order: 'asc' });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { updatedAt: 'asc' },
        })
      );
    });

    it('should default to createdAt desc when sort not specified', async () => {
      mockPrisma.memory.count.mockResolvedValue(0);
      mockPrisma.memory.findMany.mockResolvedValue([]);

      const handler = handleList({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {});

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { createdAt: 'desc' },
        })
      );
    });
  });
});
