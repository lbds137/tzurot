/**
 * Tests for /user/memory/incognito routes
 *
 * Tests Incognito Mode endpoints:
 * - GET / - Get incognito status for user
 * - POST / - Enable incognito mode
 * - DELETE / - Disable incognito mode
 * - POST /forget - Retroactively delete recent memories
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, Response } from 'express';

// Mock dependencies before imports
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

vi.mock('@tzurot/conversation-history', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/conversation-history')>();
  return {
    deletePendings: actual.deletePendings,
    retireMemoriesReturning: actual.retireMemoriesReturning,
    pinnedGroupsWithin: actual.pinnedGroupsWithin,
    keepPinnedGroups: actual.keepPinnedGroups,
    markHistoryWindowIncognito: vi.fn(),
    propagateDeletionToFacts: vi.fn(),
  };
});

// Transaction client passed into `$transaction` callbacks intentionally omits
// `personality`, pinning that `personality.findMany` runs outside the tx.
const mockTx = {
  pendingMemory: {
    deleteMany: vi.fn(),
  },
  memory: {
    findMany: vi.fn(),
    updateManyAndReturn: vi.fn(),
  },
  personaPersonalityDigest: {
    deleteMany: vi.fn(),
  },
};

// Mock Prisma
const mockPrisma = {
  user: {
    findUnique: vi.fn(),
  },
  persona: {
    findMany: vi.fn(),
  },
  personality: {
    findUnique: vi.fn(),
    findMany: vi.fn(),
  },
  pendingMemory: mockTx.pendingMemory,
  memory: mockTx.memory,
  personaPersonalityDigest: mockTx.personaPersonalityDigest,
  $transaction: vi.fn(),
};

// Mock Redis
const mockMulti = {
  setex: vi.fn().mockReturnThis(),
  set: vi.fn().mockReturnThis(),
  del: vi.fn().mockReturnThis(),
  exec: vi.fn().mockResolvedValue([
    [null, 'OK'],
    [null, 'OK'],
  ]),
};

const mockRedis = {
  setex: vi.fn().mockResolvedValue('OK'),
  set: vi.fn().mockResolvedValue('OK'),
  get: vi.fn().mockResolvedValue(null),
  del: vi.fn().mockResolvedValue(1),
  scan: vi.fn().mockResolvedValue(['0', []]),
  mget: vi.fn().mockResolvedValue([]),
  multi: vi.fn(() => mockMulti),
};

import { markHistoryWindowIncognito, propagateDeletionToFacts } from '@tzurot/conversation-history';
import { mainPoolTransactionOptions } from '@tzurot/common-types/services/poolConfig';
import {
  handleGetIncognitoStatus,
  handleEnableIncognito,
  handleDisableIncognito,
  handleIncognitoForget,
} from './memoryIncognito.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { Redis } from 'ioredis';

const mockMarkHistoryWindowIncognito = vi.mocked(markHistoryWindowIncognito);
const mockPropagateDeletionToFacts = vi.mocked(propagateDeletionToFacts);

// Test constants - Must be valid v4 UUIDs (position 14 = '4', position 19 = 8/9/a/b)
const TEST_USER_ID = '00000000-0000-4000-8000-000000000001';
const TEST_PERSONA_ID = '00000000-0000-4000-8000-000000000002';
const TEST_SIBLING_PERSONA_ID = '00000000-0000-4000-8000-000000000004';
const TEST_OWNED_PERSONA_IDS = [TEST_PERSONA_ID, TEST_SIBLING_PERSONA_ID];
const TEST_PERSONALITY_ID = '00000000-0000-4000-8000-000000000003';
const TEST_NONEXISTENT_ID = '00000000-0000-4000-8000-000000000099';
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

// Standard handler deps (prisma + redis) — the shape mounts.ts wires in prod.
function modeDeps() {
  return {
    prisma: mockPrisma as unknown as PrismaClient,
    redis: mockRedis as unknown as Redis,
  };
}

describe('/user/memory/incognito routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T12:00:00.000Z'));

    // Default mocks
    mockPrisma.user.findUnique.mockResolvedValue({
      id: TEST_USER_ID,
      discordId: TEST_DISCORD_USER_ID,
      defaultPersonaId: TEST_PERSONA_ID,
    });

    mockPrisma.persona.findMany.mockResolvedValue(TEST_OWNED_PERSONA_IDS.map(id => ({ id })));

    mockPrisma.personality.findUnique.mockResolvedValue({
      id: TEST_PERSONALITY_ID,
      name: 'Test Personality',
    });
    mockPrisma.personality.findMany.mockResolvedValue([]);
    mockPrisma.memory.findMany.mockResolvedValue([]);
    mockPrisma.memory.updateManyAndReturn.mockResolvedValue([]);
    mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.personaPersonalityDigest.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.$transaction.mockImplementation(
      async (callback: (tx: typeof mockTx) => Promise<unknown>) => callback(mockTx)
    );
    mockMarkHistoryWindowIncognito.mockResolvedValue({
      markedCount: 0,
      affectedPersonalityIds: [],
    });
    mockPropagateDeletionToFacts.mockResolvedValue(undefined);

    mockRedis.scan.mockResolvedValue(['0', []]);
    mockRedis.get.mockResolvedValue(null);
    mockMulti.setex.mockReturnThis();
    mockMulti.set.mockReturnThis();
    mockMulti.del.mockReturnThis();
    mockMulti.exec.mockResolvedValue([
      [null, 'OK'],
      [null, 'OK'],
    ]);
    mockRedis.multi.mockImplementation(() => mockMulti);
  });

  // Route wiring (paths, middleware, registration) is owned by the generated
  // mounts.ts — `pnpm ops codegen:routes --check` pins it against the
  // manifest, so these tests exercise the handlers directly.
  describe('GET /api/user/memory/incognito (status)', () => {
    it('should return inactive status when no sessions', async () => {
      mockRedis.scan.mockResolvedValue(['0', []]);

      const handler = handleGetIncognitoStatus(modeDeps());
      const { req, res } = createMockReqRes();

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          active: false,
        })
      );
    });

    it('should return active status with sessions', async () => {
      const session = {
        userId: TEST_DISCORD_USER_ID,
        personalityId: TEST_PERSONALITY_ID,
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z',
        duration: '1h',
      };

      mockRedis.scan.mockResolvedValue([
        '0',
        [`incognito:${TEST_DISCORD_USER_ID}:${TEST_PERSONALITY_ID}`],
      ]);
      mockRedis.mget.mockResolvedValue([JSON.stringify(session)]);

      const handler = handleGetIncognitoStatus(modeDeps());
      const { req, res } = createMockReqRes();

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          active: true,
          sessions: expect.arrayContaining([
            expect.objectContaining({
              personalityId: TEST_PERSONALITY_ID,
            }),
          ]),
        })
      );
    });
  });

  describe('POST /api/user/memory/incognito (enable)', () => {
    it('should reject missing personalityId', async () => {
      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({ duration: '1h' });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject missing duration', async () => {
      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({ personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject invalid duration', async () => {
      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        duration: 'invalid',
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_NONEXISTENT_ID, // Valid UUID format, but not in DB
        duration: '1h',
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'NOT_FOUND',
        })
      );
    });

    it('should enable incognito mode with TTL', async () => {
      mockRedis.get.mockResolvedValue(null); // No existing session

      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        duration: '1h',
      });

      await handler(req, res, vi.fn());

      expect(mockRedis.multi).toHaveBeenCalledTimes(1);
      expect(mockMulti.setex).toHaveBeenCalledWith(
        expect.stringContaining(TEST_PERSONALITY_ID),
        3600, // 1 hour in seconds
        expect.any(String)
      );
      expect(mockMulti.exec).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            personalityId: TEST_PERSONALITY_ID,
            duration: '1h',
          }),
        })
      );
    });

    it('should enable incognito for "all" without TTL', async () => {
      mockRedis.get.mockResolvedValue(null);

      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: 'all',
        duration: 'forever',
      });

      await handler(req, res, vi.fn());

      // 'forever' uses SET not SETEX inside MULTI
      expect(mockRedis.multi).toHaveBeenCalledTimes(1);
      expect(mockMulti.set).toHaveBeenCalledWith(
        expect.stringContaining(':all'),
        expect.any(String)
      );
      expect(mockMulti.setex).not.toHaveBeenCalled();
      expect(mockMulti.exec).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('should return existing session if already active', async () => {
      const existingSession = {
        userId: TEST_DISCORD_USER_ID,
        personalityId: TEST_PERSONALITY_ID,
        enabledAt: '2026-01-15T11:00:00.000Z',
        expiresAt: '2026-01-15T13:00:00.000Z',
        duration: '1h',
      };
      mockRedis.get.mockResolvedValue(JSON.stringify(existingSession));

      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        duration: '4h', // Different duration
      });

      await handler(req, res, vi.fn());

      // Should NOT create new session
      expect(mockRedis.multi).not.toHaveBeenCalled();
      expect(mockRedis.setex).not.toHaveBeenCalled();
      expect(mockRedis.set).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          wasAlreadyActive: true,
          message: expect.stringContaining('already active'),
        })
      );
    });

    it('should return wasAlreadyActive: false when creating new session', async () => {
      mockRedis.get.mockResolvedValue(null);

      const handler = handleEnableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        duration: '1h',
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          wasAlreadyActive: false,
        })
      );
    });
  });

  describe('DELETE /api/user/memory/incognito (disable)', () => {
    it('should reject missing personalityId', async () => {
      const handler = handleDisableIncognito(modeDeps());
      const { req, res } = createMockReqRes({});

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should disable incognito mode', async () => {
      mockRedis.del.mockResolvedValue(1);

      const handler = handleDisableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
      });

      await handler(req, res, vi.fn());

      expect(mockRedis.del).toHaveBeenCalledWith(expect.stringContaining(TEST_PERSONALITY_ID));
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          disabled: true,
        })
      );
    });

    it('should return disabled=false when session did not exist', async () => {
      mockRedis.del.mockResolvedValue(0);

      const handler = handleDisableIncognito(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          disabled: false,
        })
      );
    });
  });

  describe('POST /api/user/memory/incognito/forget', () => {
    it('should reject missing personalityId', async () => {
      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({ timeframe: '15m' });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject missing timeframe', async () => {
      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({ personalityId: TEST_PERSONALITY_ID });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should reject invalid timeframe', async () => {
      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: 'invalid',
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('locks history, then deletes pending rows, then memories, then digests', async () => {
      // An affected personality, so the digest delete runs.
      mockMarkHistoryWindowIncognito.mockResolvedValue({
        markedCount: 1,
        affectedPersonalityIds: [TEST_PERSONALITY_ID],
      });
      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      expect(mockPrisma.$transaction.mock.calls[0][1]).toEqual(mainPoolTransactionOptions());
      expect(mockMarkHistoryWindowIncognito).toHaveBeenCalled();
      expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalled();
      expect(mockPrisma.memory.updateManyAndReturn).toHaveBeenCalled();
      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalled();
      expect(mockMarkHistoryWindowIncognito.mock.invocationCallOrder[0]).toBeLessThan(
        mockPrisma.pendingMemory.deleteMany.mock.invocationCallOrder[0]
      );
      expect(mockPrisma.pendingMemory.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        mockPrisma.memory.updateManyAndReturn.mock.invocationCallOrder[0]
      );
      expect(mockPrisma.memory.updateManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(
        mockPrisma.personaPersonalityDigest.deleteMany.mock.invocationCallOrder[0]
      );
    });

    it('filters to live memories only — updateManyAndReturn where carries visibility normal', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        id: TEST_USER_ID,
        discordId: TEST_DISCORD_USER_ID,
        defaultPersonaId: 'persona-1',
      });
      mockPrisma.memory.updateManyAndReturn.mockResolvedValue([]);

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      // Without the visibility filter, already-soft-deleted rows are re-counted
      // and the reported "forgot N memories" total is inflated.
      expect(mockPrisma.memory.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ visibility: 'normal' }),
          data: expect.objectContaining({ visibility: 'deleted' }),
        })
      );
      expect(mockPrisma.personaPersonalityDigest.deleteMany).not.toHaveBeenCalled();
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
    });

    it('should return zero count when no persona', async () => {
      mockPrisma.persona.findMany.mockResolvedValue([]); // No persona

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedCount: 0,
        })
      );
      expect(mockPrisma.personaPersonalityDigest.deleteMany).not.toHaveBeenCalled();
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
    });

    it('should soft-delete recent memories, clear affected digest, and propagate deletion to facts', async () => {
      mockPrisma.memory.updateManyAndReturn.mockResolvedValue([
        { personalityId: TEST_PERSONALITY_ID },
        { personalityId: TEST_PERSONALITY_ID },
        { personalityId: TEST_PERSONALITY_ID },
        { personalityId: TEST_PERSONALITY_ID },
        { personalityId: TEST_PERSONALITY_ID },
      ]);
      mockPrisma.personaPersonalityDigest.deleteMany.mockResolvedValue({ count: 1 });
      mockPrisma.personality.findMany.mockResolvedValue([{ name: 'Test Personality' }]);

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      expect(mockPrisma.memory.updateManyAndReturn).toHaveBeenCalledWith({
        where: expect.objectContaining({
          personaId: { in: TEST_OWNED_PERSONA_IDS },
          personalityId: TEST_PERSONALITY_ID,
          isLocked: false, // Should NOT delete locked memories
          visibility: 'normal',
          AND: [{ OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: [] } }] }],
        }),
        data: { visibility: 'deleted' },
        select: { personalityId: true },
      });
      expect(mockMarkHistoryWindowIncognito).toHaveBeenCalledWith(mockTx, {
        personaIds: TEST_OWNED_PERSONA_IDS,
        personalityId: TEST_PERSONALITY_ID,
        cutoff: new Date('2026-01-15T11:45:00.000Z'),
      });
      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalledWith({
        where: {
          personaId: { in: TEST_OWNED_PERSONA_IDS },
          personalityId: { in: [TEST_PERSONALITY_ID] },
        },
      });
      expect(mockPropagateDeletionToFacts).toHaveBeenCalledWith(mockPrisma);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedCount: 5,
          personalities: ['Test Personality'],
        })
      );
    });

    it('should not delete locked memories (verified via where clause)', async () => {
      mockPrisma.memory.updateManyAndReturn.mockResolvedValue([]);

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      // Verify isLocked: false is in the where clause
      expect(mockPrisma.memory.updateManyAndReturn).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            isLocked: false,
          }),
        })
      );
      expect(mockPrisma.personaPersonalityDigest.deleteMany).not.toHaveBeenCalled();
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
    });

    it('should clear digests when history rows are marked even with zero memories deleted', async () => {
      mockPrisma.memory.updateManyAndReturn.mockResolvedValue([]);
      mockMarkHistoryWindowIncognito.mockResolvedValue({
        markedCount: 2,
        affectedPersonalityIds: [TEST_PERSONALITY_ID],
      });
      mockPrisma.personaPersonalityDigest.deleteMany.mockResolvedValue({ count: 1 });

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await handler(req, res, vi.fn());

      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalledWith({
        where: {
          personaId: { in: TEST_OWNED_PERSONA_IDS },
          personalityId: { in: [TEST_PERSONALITY_ID] },
        },
      });
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
      expect(mockPrisma.personality.findMany).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedCount: 0,
          personalities: [],
        })
      );
    });

    it('skips propagateDeletionToFacts and propagates error when the transaction rejects', async () => {
      mockPrisma.$transaction.mockRejectedValue(new Error('serialization failure'));

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        timeframe: '15m',
      });

      await expect(handler(req, res, vi.fn())).rejects.toThrow('serialization failure');
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
      expect(mockPrisma.personality.findMany).not.toHaveBeenCalled();
    });

    it('should clear digests and propagate facts for all affected personalities when "all" specified', async () => {
      mockPrisma.memory.updateManyAndReturn.mockResolvedValue([
        { personalityId: 'p1' },
        { personalityId: 'p2' },
        { personalityId: 'p1' },
      ]);
      mockMarkHistoryWindowIncognito.mockResolvedValue({
        markedCount: 2,
        affectedPersonalityIds: ['p2', 'p3'],
      });
      mockPrisma.personaPersonalityDigest.deleteMany.mockResolvedValue({ count: 3 });
      mockPrisma.personality.findMany.mockResolvedValue([
        { name: 'Personality 1' },
        { name: 'Personality 2' },
      ]);

      const handler = handleIncognitoForget(modeDeps());
      const { req, res } = createMockReqRes({
        personalityId: 'all',
        timeframe: '1h',
      });

      await handler(req, res, vi.fn());

      expect(mockMarkHistoryWindowIncognito).toHaveBeenCalledWith(mockTx, {
        personaIds: TEST_OWNED_PERSONA_IDS,
        cutoff: new Date('2026-01-15T11:00:00.000Z'),
      });
      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalledWith({
        where: {
          personaId: { in: TEST_OWNED_PERSONA_IDS },
          personalityId: { in: ['p1', 'p2', 'p3'] },
        },
      });
      expect(mockPropagateDeletionToFacts).toHaveBeenCalledWith(mockPrisma);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deletedCount: 3,
          personalities: expect.arrayContaining(['Personality 1', 'Personality 2']),
        })
      );
    });
  });

  describe('redis-missing 503 guards (handler factories)', () => {
    // The handlers each guard `deps.redis === undefined` and short-circuit
    // with 503 before constructing the IncognitoSessionManager. These
    // exercise the guard branch the modeDeps()-based tests don't reach
    // (modeDeps() always includes a redis instance).

    it('handleGetIncognitoStatus returns 503 when redis is undefined', async () => {
      const handler = handleGetIncognitoStatus({ prisma: mockPrisma as unknown as PrismaClient });
      const { req, res } = createMockReqRes();

      await handler(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('handleEnableIncognito returns 503 when redis is undefined', async () => {
      const handler = handleEnableIncognito({ prisma: mockPrisma as unknown as PrismaClient });
      const { req, res } = createMockReqRes({
        personalityId: TEST_PERSONALITY_ID,
        duration: '1h',
      });

      await handler(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
    });

    it('handleDisableIncognito returns 503 when redis is undefined', async () => {
      const handler = handleDisableIncognito({ prisma: mockPrisma as unknown as PrismaClient });
      const { req, res } = createMockReqRes({ personalityId: TEST_PERSONALITY_ID });

      await handler(req as unknown as Request, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(503);
    });
  });
});
