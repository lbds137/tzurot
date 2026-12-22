/**
 * Tests for /user/history routes
 *
 * Tests STM (Short-Term Memory) management via context epochs.
 * Updated for per-persona epoch tracking via UserPersonaHistoryConfig.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';

// Mock ConversationHistoryService instance methods
const mockGetHistoryStats = vi.fn();

// Mock ConversationRetentionService instance methods
const mockClearHistory = vi.fn();

// Mock PersonaResolver instance methods
const mockResolve = vi.fn();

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

vi.mock('@tzurot/conversation-history', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/conversation-history')>(
    '@tzurot/conversation-history'
  );
  return {
    ConversationHistoryService: class {
      getHistoryStats = mockGetHistoryStats;
    },
    // Retention service lives in this package too (moved from the gateway).
    ConversationRetentionService: class {
      clearHistory = mockClearHistory;
    },
    markDigestsPending: actual.markDigestsPending,
  };
});

vi.mock('@tzurot/identity', () => {
  class MockPersonaResolver {
    resolve = mockResolve;
  }
  // Lazily instantiated on first call, not at factory-hoist time: `mockResolve`
  // is a top-level `const` in this file, so constructing the instance eagerly
  // here (before that const initializes) throws a TDZ error under vi.mock's
  // hoisting.
  let sharedInstance: MockPersonaResolver | undefined;
  return {
    getOrCreatePersonaResolver: vi.fn(() => {
      sharedInstance ??= new MockPersonaResolver();
      return sharedInstance;
    }),
  };
});

vi.mock('../../services/AuthMiddleware.js', () => ({
  requireUserAuth: vi.fn(() => vi.fn((_req: unknown, _res: unknown, next: () => void) => next())),
  requireProvisionedUser: vi.fn(() =>
    vi.fn((_req: unknown, _res: unknown, next: () => void) => next())
  ),
}));

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

// Instrumentation for the undo transaction: `transactionCommitted` flips only
// after the callback returns, and `countCallsAtCommit` records how many count
// calls had already happened at that moment. Together they pin that the
// restored-count query runs INSIDE the transaction.
let transactionCommitted = false;
let countCallsAtCommit = 0;

// Mock Prisma
const mockPrisma = {
  user: {
    findFirst: vi.fn(),
  },
  personality: {
    findUnique: vi.fn(),
  },
  persona: {
    findFirst: vi.fn(),
  },
  userPersonaHistoryConfig: {
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    deleteMany: vi.fn(),
  },
  conversationHistory: {
    count: vi.fn(),
  },
  personaPersonalityDigest: {
    deleteMany: vi.fn(),
    updateMany: vi.fn(),
  },
  // Transaction mock - executes callback with mockPrisma as transaction client
  $executeRaw: vi.fn().mockResolvedValue(1),
  $transaction: vi.fn(async (callback: (tx: typeof mockPrisma) => Promise<unknown>) => {
    const value = await callback(mockPrisma);
    transactionCommitted = true;
    countCallsAtCommit = mockPrisma.conversationHistory.count.mock.calls.length;
    return value;
  }),
};

import {
  handleClearHistory,
  handleGetHistoryStats,
  handleHardDeleteHistory,
  handleUndoHistory,
} from './history.js';
import { RECENT_DAYS_DIGEST_STATUS } from '@tzurot/common-types/constants/recentDaysDigest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  asRouteHandler,
  stubRouteResolvers,
  type RouteHandler,
} from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';

// Test constants
const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000002';
const TEST_PERSONA_ID = '00000000-0000-0000-0000-000000000003';
const TEST_DISCORD_USER_ID = 'discord-user-123';
const TEST_PERSONALITY_SLUG = 'test-personality';
const TEST_CHANNEL_ID = '123456789012345678';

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

/**
 * Build a bare handler with the given deps — the same export
 * routes/_generated/mounts.ts mounts, invoked directly.
 */
function buildHandler(handler: (deps: RouteDeps) => RequestHandler, deps: RouteDeps): RouteHandler {
  return asRouteHandler(handler(deps));
}

describe('/user/history routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    transactionCommitted = false;
    countCallsAtCommit = 0;

    // Default mocks
    mockPrisma.user.findFirst.mockResolvedValue({
      id: TEST_USER_ID,
      discordId: TEST_DISCORD_USER_ID,
    });

    mockPrisma.personality.findUnique.mockResolvedValue({
      id: TEST_PERSONALITY_ID,
      slug: TEST_PERSONALITY_SLUG,
    });

    // Default PersonaResolver mock - returns a user-default persona
    mockResolve.mockResolvedValue({
      source: 'user-default',
      config: {
        personaId: TEST_PERSONA_ID,
        personaName: 'Test Persona',
      },
    });

    // Persona mock for explicit personaId validation
    mockPrisma.persona.findFirst.mockResolvedValue({
      id: TEST_PERSONA_ID,
      ownerId: TEST_USER_ID,
      name: 'Test Persona',
    });

    // Per-persona history config mocks
    mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue(null);
    mockPrisma.userPersonaHistoryConfig.upsert.mockResolvedValue({});
    mockPrisma.userPersonaHistoryConfig.update.mockResolvedValue({});
    mockPrisma.userPersonaHistoryConfig.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.conversationHistory.count.mockResolvedValue(0);
    mockPrisma.personaPersonalityDigest.deleteMany.mockResolvedValue({ count: 0 });
    mockPrisma.personaPersonalityDigest.updateMany.mockResolvedValue({ count: 0 });

    mockGetHistoryStats.mockResolvedValue({
      totalMessages: 10,
      userMessages: 5,
      assistantMessages: 5,
      oldestMessage: new Date('2024-01-01'),
      newestMessage: new Date('2024-01-02'),
    });

    mockClearHistory.mockResolvedValue(5);
  });

  describe('POST /api/user/history/clear', () => {
    it('should reject missing personalitySlug', async () => {
      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({});

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('personalitySlug'),
        })
      );
    });

    it('should reject empty personalitySlug', async () => {
      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: '' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when user not found', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when no persona found (system-default)', async () => {
      // PersonaResolver returns system-default (no persona for user)
      mockResolve.mockResolvedValue({
        source: 'system-default',
        config: {},
      });

      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should set epoch on new config', async () => {
      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.userPersonaHistoryConfig.upsert).toHaveBeenCalledWith({
        where: {
          userId_personalityId_personaId: {
            userId: TEST_USER_ID,
            personalityId: TEST_PERSONALITY_ID,
            personaId: TEST_PERSONA_ID,
          },
        },
        update: expect.objectContaining({
          lastContextReset: expect.any(Date),
          previousContextReset: null,
        }),
        create: expect.objectContaining({
          userId: TEST_USER_ID,
          personalityId: TEST_PERSONALITY_ID,
          personaId: TEST_PERSONA_ID,
          lastContextReset: expect.any(Date),
          previousContextReset: null,
        }),
      });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          epoch: expect.any(String),
          personaId: TEST_PERSONA_ID,
          canUndo: false,
        })
      );
    });

    it('should preserve previous epoch for undo', async () => {
      const previousEpoch = new Date('2024-01-01');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: previousEpoch,
        previousContextReset: null,
      });

      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.userPersonaHistoryConfig.upsert).toHaveBeenCalledWith({
        where: expect.anything(),
        update: expect.objectContaining({
          lastContextReset: expect.any(Date),
          previousContextReset: previousEpoch,
        }),
        create: expect.anything(),
      });

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          canUndo: true,
        })
      );
    });

    it('should use explicit personaId when provided', async () => {
      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        personaId: TEST_PERSONA_ID,
      });

      await handler(req, res);

      // Should verify persona ownership via prisma.persona.findFirst
      expect(mockPrisma.persona.findFirst).toHaveBeenCalledWith({
        where: {
          id: TEST_PERSONA_ID,
          ownerId: TEST_USER_ID,
        },
      });

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should return 404 for explicit personaId not owned by user', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue(null); // Persona not found or not owned

      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        personaId: 'not-owned-persona-id',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('deletes the pair digest in the same transaction (D10a)', async () => {
      const handler = buildHandler(handleClearHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalledWith({
        where: { personaId: TEST_PERSONA_ID, personalityId: TEST_PERSONALITY_ID },
      });
    });
  });

  describe('POST /api/user/history/undo', () => {
    it('should reject missing personalitySlug', async () => {
      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({});

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return 404 when user not found', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should restore full visibility when previousContextReset is null (first clear undo)', async () => {
      // After first clear: record exists with lastContextReset set, previousContextReset is null
      // Undo should restore to full visibility (set lastContextReset to null)
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: new Date('2024-01-02'),
        previousContextReset: null, // First clear - no previous epoch
      });

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      // Should succeed and restore to full visibility (null epoch)
      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.userPersonaHistoryConfig.update).toHaveBeenCalledWith({
        where: {
          userId_personalityId_personaId: {
            userId: TEST_USER_ID,
            personalityId: TEST_PERSONALITY_ID,
            personaId: TEST_PERSONA_ID,
          },
        },
        data: {
          lastContextReset: null, // Restored to full visibility
          previousContextReset: null,
        },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          restoredEpoch: null, // null means full visibility
        })
      );
    });

    it('should return error when config does not exist', async () => {
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should return error when already at full visibility (lastContextReset is null)', async () => {
      // After undo to full visibility, lastContextReset is null
      // Another undo should fail
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: null, // Already at full visibility
        previousContextReset: null,
      });

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('No previous context'),
        })
      );
    });

    it('should restore previous epoch successfully', async () => {
      const previousEpoch = new Date('2024-01-01');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: new Date('2024-01-02'),
        previousContextReset: previousEpoch,
      });

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.userPersonaHistoryConfig.update).toHaveBeenCalledWith({
        where: {
          userId_personalityId_personaId: {
            userId: TEST_USER_ID,
            personalityId: TEST_PERSONALITY_ID,
            personaId: TEST_PERSONA_ID,
          },
        },
        data: {
          lastContextReset: previousEpoch,
          previousContextReset: null,
        },
      });

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          personaId: TEST_PERSONA_ID,
          restoredEpoch: previousEpoch.toISOString(),
        })
      );
    });

    it('counts the band between restoredEpoch and undoneEpoch when restoredEpoch is non-null', async () => {
      const restoredDate = new Date('2024-01-01');
      const undoneDate = new Date('2024-01-02');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: undoneDate,
        previousContextReset: restoredDate,
      });
      mockPrisma.conversationHistory.count.mockResolvedValue(7);

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.conversationHistory.count).toHaveBeenCalledWith({
        where: {
          personaId: TEST_PERSONA_ID,
          personalityId: TEST_PERSONALITY_ID,
          deletedAt: null,
          createdAt: { gte: restoredDate, lt: undoneDate },
        },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          restoredCount: 7,
        })
      );

      // The count had already run when the transaction callback returned. Moving
      // it back outside `$transaction` drops this to 0.
      expect(countCallsAtCommit).toBe(1);
    });

    it('counts with no lower bound when restoredEpoch is null', async () => {
      const undoneDate = new Date('2024-01-02');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: undoneDate,
        previousContextReset: null,
      });
      mockPrisma.conversationHistory.count.mockResolvedValue(0);

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      const callArg = mockPrisma.conversationHistory.count.mock.calls[0][0] as {
        where: { createdAt: { gte?: Date; lt: Date } };
      };
      expect(callArg.where.createdAt.gte).toBeUndefined();
      expect(callArg.where.createdAt.lt).toEqual(undoneDate);
      expect(mockPrisma.conversationHistory.count).toHaveBeenCalledWith({
        where: {
          personaId: TEST_PERSONA_ID,
          personalityId: TEST_PERSONALITY_ID,
          deletedAt: null,
          createdAt: { lt: undoneDate },
        },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          restoredCount: 0,
        })
      );
    });

    it('does not commit the swap when the count fails', async () => {
      const restoredDate = new Date('2024-01-01');
      const undoneDate = new Date('2024-01-02');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: undoneDate,
        previousContextReset: restoredDate,
      });
      mockPrisma.conversationHistory.count.mockRejectedValue(new Error('count failed'));

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      // `asyncHandler` is stubbed to the identity function in this file, so the
      // throw surfaces here; mounted for real it is caught and sent as a 500.
      await expect(handler(req, res)).rejects.toThrow('count failed');

      // The swap was issued inside the callback, but the callback never returned,
      // so the transaction never reached its commit point.
      expect(mockPrisma.userPersonaHistoryConfig.update).toHaveBeenCalled();
      expect(transactionCommitted).toBe(false);
      expect(res.json).not.toHaveBeenCalled();
    });

    it('reports zero restored messages when the band between two epochs is empty', async () => {
      const restoredDate = new Date('2024-01-01');
      const undoneDate = new Date('2024-01-02');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: undoneDate,
        previousContextReset: restoredDate,
      });
      mockPrisma.conversationHistory.count.mockResolvedValue(0);

      const handler = buildHandler(handleUndoHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(mockPrisma.conversationHistory.count).toHaveBeenCalledWith({
        where: {
          personaId: TEST_PERSONA_ID,
          personalityId: TEST_PERSONALITY_ID,
          deletedAt: null,
          createdAt: { gte: restoredDate, lt: undoneDate },
        },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          restoredEpoch: restoredDate.toISOString(),
          restoredCount: 0,
        })
      );
    });
  });

  describe('GET /api/user/history/stats', () => {
    it('should reject missing personalitySlug', async () => {
      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { channelId: TEST_CHANNEL_ID });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('personalitySlug'),
        })
      );
    });

    it('should reject missing channelId', async () => {
      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('channelId'),
        })
      );
    });

    it('should return 404 when user not found', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalitySlug: TEST_PERSONALITY_SLUG, channelId: TEST_CHANNEL_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return stats without epoch', async () => {
      mockGetHistoryStats.mockResolvedValue({
        totalMessages: 10,
        userMessages: 5,
        assistantMessages: 5,
        oldestMessage: new Date('2024-01-01'),
        newestMessage: new Date('2024-01-02'),
      });

      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalitySlug: TEST_PERSONALITY_SLUG, channelId: TEST_CHANNEL_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: TEST_CHANNEL_ID,
          personalitySlug: TEST_PERSONALITY_SLUG,
          personaId: TEST_PERSONA_ID,
          visible: expect.objectContaining({
            totalMessages: 10,
            userMessages: 5,
            assistantMessages: 5,
          }),
          hidden: expect.objectContaining({
            count: 0, // No hidden messages when no epoch
          }),
          contextEpoch: null,
          canUndo: false,
        })
      );
    });

    it('should return stats with epoch filtering', async () => {
      const epoch = new Date('2024-01-01T12:00:00Z');
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: epoch,
        previousContextReset: null,
      });

      // First call (with epoch) - visible messages
      mockGetHistoryStats.mockResolvedValueOnce({
        totalMessages: 5,
        userMessages: 3,
        assistantMessages: 2,
        oldestMessage: new Date('2024-01-01T13:00:00Z'),
        newestMessage: new Date('2024-01-02'),
      });

      // Second call (no epoch) - total messages
      mockGetHistoryStats.mockResolvedValueOnce({
        totalMessages: 15,
        userMessages: 8,
        assistantMessages: 7,
        oldestMessage: new Date('2024-01-01'),
        newestMessage: new Date('2024-01-02'),
      });

      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalitySlug: TEST_PERSONALITY_SLUG, channelId: TEST_CHANNEL_ID }
      );

      await handler(req, res);

      expect(mockGetHistoryStats).toHaveBeenCalledTimes(2);

      // First call with epoch
      expect(mockGetHistoryStats).toHaveBeenNthCalledWith(
        1,
        TEST_CHANNEL_ID,
        TEST_PERSONALITY_ID,
        epoch
      );

      // Second call without epoch
      expect(mockGetHistoryStats).toHaveBeenNthCalledWith(
        2,
        TEST_CHANNEL_ID,
        TEST_PERSONALITY_ID,
        undefined
      );

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personaId: TEST_PERSONA_ID,
          visible: expect.objectContaining({
            totalMessages: 5,
          }),
          hidden: expect.objectContaining({
            count: 10, // 15 total - 5 visible = 10 hidden
          }),
          contextEpoch: epoch.toISOString(),
        })
      );
    });

    it('should show canUndo when previousContextReset exists', async () => {
      mockPrisma.userPersonaHistoryConfig.findUnique.mockResolvedValue({
        id: 'config-id',
        lastContextReset: new Date('2024-01-02'),
        previousContextReset: new Date('2024-01-01'), // Has previous epoch
      });

      const handler = buildHandler(handleGetHistoryStats, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalitySlug: TEST_PERSONALITY_SLUG, channelId: TEST_CHANNEL_ID }
      );

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          canUndo: true,
        })
      );
    });
  });

  describe('DELETE /api/user/history/hard-delete', () => {
    it('should reject missing personalitySlug', async () => {
      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ channelId: TEST_CHANNEL_ID });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('personalitySlug'),
        })
      );
    });

    it('should reject missing channelId', async () => {
      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ personalitySlug: TEST_PERSONALITY_SLUG });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('channelId'),
        })
      );
    });

    it('should return 404 when user not found', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should delete history for resolved persona by default', async () => {
      mockClearHistory.mockResolvedValue(15);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      // Should include personaId for per-persona deletion
      expect(mockClearHistory).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_PERSONALITY_ID,
        TEST_PERSONA_ID
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          deletedCount: 15,
          personaId: TEST_PERSONA_ID,
          message: 'Permanently deleted 15 messages from conversation history.',
          scope: 'own',
        })
      );
    });

    it('deletes only the calling persona when scope is omitted (three-arg call)', async () => {
      mockClearHistory.mockResolvedValue(15);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      expect(mockClearHistory.mock.calls[0]).toHaveLength(3);
      expect(mockClearHistory).toHaveBeenCalledWith(
        TEST_CHANNEL_ID,
        TEST_PERSONALITY_ID,
        TEST_PERSONA_ID
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'own',
          personaId: TEST_PERSONA_ID,
        })
      );
    });

    it('deletes every user’s history for scope: everyone (two-arg call, no persona filter)', async () => {
      mockClearHistory.mockResolvedValue(40);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
        scope: 'everyone',
      });

      await handler(req, res);

      expect(mockClearHistory).toHaveBeenCalledWith(TEST_CHANNEL_ID, TEST_PERSONALITY_ID);
      expect(mockClearHistory.mock.calls[0]).toHaveLength(2);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          deletedCount: 40,
          personaId: null,
          scope: 'everyone',
        })
      );
    });

    it('should handle singular message count in response', async () => {
      mockClearHistory.mockResolvedValue(1);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Permanently deleted 1 message from conversation history.',
        })
      );
    });

    it('should not write a context epoch (purge is channel-scoped, the epoch is not)', async () => {
      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      // UserPersonaHistoryConfig has no channel column, so an epoch written
      // here would hide history in every OTHER channel for this persona too.
      expect(mockPrisma.userPersonaHistoryConfig.upsert).not.toHaveBeenCalled();

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should not write a context epoch even when no messages to delete', async () => {
      mockClearHistory.mockResolvedValue(0);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      // clearHistory should still be called
      expect(mockClearHistory).toHaveBeenCalled();

      // no epoch write, even on a zero-message purge
      expect(mockPrisma.userPersonaHistoryConfig.upsert).not.toHaveBeenCalled();

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should handle zero messages deleted', async () => {
      mockClearHistory.mockResolvedValue(0);

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          deletedCount: 0,
          message: 'Permanently deleted 0 messages from conversation history.',
        })
      );
    });

    it('marks the persona-scoped pair digest pending both before and after the delete (D10b)', async () => {
      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      await handler(req, res);

      const expectedCall = {
        where: { personaId: TEST_PERSONA_ID, personalityId: TEST_PERSONALITY_ID },
        data: {
          digestText: null,
          digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
          requestedAt: expect.any(Date),
        },
      };
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenNthCalledWith(
        1,
        expectedCall
      );
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenNthCalledWith(
        2,
        expectedCall
      );

      // the second stamp must land AFTER clearHistory resolves, closing the
      // window where a sweep tick selects the pair between the pre-delete
      // stamp and the last committed batch
      const updateManyOrders =
        mockPrisma.personaPersonalityDigest.updateMany.mock.invocationCallOrder;
      const clearHistoryOrder = mockClearHistory.mock.invocationCallOrder[0];
      expect(updateManyOrders[0]).toBeLessThan(clearHistoryOrder);
      expect(updateManyOrders[1]).toBeGreaterThan(clearHistoryOrder);
    });

    it('marks every pair of the personality pending for scope: everyone, before and after the delete (D10b)', async () => {
      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
        scope: 'everyone',
      });

      await handler(req, res);

      const expectedCall = {
        where: { personalityId: TEST_PERSONALITY_ID },
        data: {
          digestText: null,
          digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
          requestedAt: expect.any(Date),
        },
      };
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenCalledTimes(2);
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenNthCalledWith(
        1,
        expectedCall
      );
      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenNthCalledWith(
        2,
        expectedCall
      );

      const updateManyOrders =
        mockPrisma.personaPersonalityDigest.updateMany.mock.invocationCallOrder;
      const clearHistoryOrder = mockClearHistory.mock.invocationCallOrder[0];
      expect(updateManyOrders[0]).toBeLessThan(clearHistoryOrder);
      expect(updateManyOrders[1]).toBeGreaterThan(clearHistoryOrder);
    });

    it('invalidates the digest before the delete, so a mid-sweep throw still marks it pending (D10b)', async () => {
      mockClearHistory.mockRejectedValueOnce(new Error('batch 2 failed'));

      const handler = buildHandler(handleHardDeleteHistory, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalitySlug: TEST_PERSONALITY_SLUG,
        channelId: TEST_CHANNEL_ID,
      });

      // `asyncHandler` is stubbed to the identity function in this file, so the
      // throw surfaces here; mounted for real it is caught and sent as a 500.
      await expect(handler(req, res)).rejects.toThrow('batch 2 failed');

      expect(mockPrisma.personaPersonalityDigest.updateMany).toHaveBeenCalledWith({
        where: { personaId: TEST_PERSONA_ID, personalityId: TEST_PERSONALITY_ID },
        data: {
          digestText: null,
          digestStatus: RECENT_DAYS_DIGEST_STATUS.PENDING,
          requestedAt: expect.any(Date),
        },
      });
    });
  });
});
