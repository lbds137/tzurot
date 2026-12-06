/**
 * Tests for /user/usage routes
 *
 * Comprehensive tests for token usage statistics including
 * period filtering, aggregation, and empty states.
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

// Mock Prisma
const mockPrisma = {
  user: {
    // getOrCreateUserShell reads user by discordId; default to existing user.
    findUnique: vi.fn().mockResolvedValue({ id: 'user-uuid-123' }),
    findFirst: vi.fn(),
    create: vi.fn().mockResolvedValue({ id: 'user-uuid-123' }),
    update: vi.fn().mockResolvedValue({ id: 'user-uuid-123' }),
  },
  usageLog: {
    findMany: vi.fn(),
  },
  $executeRaw: vi.fn().mockResolvedValue(1),
};

import { handleGetUserUsage } from './usage.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { asRouteHandler, stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Helper to create mock request/response
function createMockReqRes(query: Record<string, string> = {}) {
  const req = {
    query,
    // Express always populates `req.params` (at least `{}`) even when the
    // route declares no `:param` segments — withManifestInput's params
    // schema parses it unconditionally, so an absent field here would 400
    // on "expected object, received undefined" before the handler runs.
    params: {},
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as Request & { userId: string };

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

// Helper to call the route handler directly
async function callHandler(
  prisma: unknown,
  req: Request & { userId: string },
  res: Response
): Promise<void> {
  const handler = asRouteHandler(
    handleGetUserUsage({ ...stubRouteResolvers(), prisma: prisma as PrismaClient })
  );
  await handler(req, res);
}

describe('/user/usage routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findFirst.mockResolvedValue({ id: 'user-uuid-123' });
    mockPrisma.usageLog.findMany.mockResolvedValue([]);
  });

  describe('period validation', () => {
    it('should accept day period', async () => {
      const { req, res } = createMockReqRes({ period: 'day' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ period: 'day' }));
    });

    it('should accept week period', async () => {
      const { req, res } = createMockReqRes({ period: 'week' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ period: 'week' }));
    });

    it('should accept month period', async () => {
      const { req, res } = createMockReqRes({ period: 'month' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ period: 'month' }));
    });

    it('should accept all period', async () => {
      const { req, res } = createMockReqRes({ period: 'all' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ period: 'all' }));
    });

    it('should default to month period', async () => {
      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ period: 'month' }));
    });

    it('should reject invalid period', async () => {
      const { req, res } = createMockReqRes({ period: 'invalid' });

      await callHandler(mockPrisma, req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });
  });

  describe('usage aggregation', () => {
    it('should return empty stats when no usage logs', async () => {
      mockPrisma.usageLog.findMany.mockResolvedValue([]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          totalRequests: 0,
          totalTokensIn: 0,
          totalTokensOut: 0,
          totalTokens: 0,
        })
      );
    });

    it('should aggregate token counts', async () => {
      mockPrisma.usageLog.findMany.mockResolvedValue([
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'chat',
        },
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 200,
          tokensOut: 100,
          requestType: 'chat',
        },
      ]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          totalRequests: 2,
          totalTokensIn: 300,
          totalTokensOut: 150,
          totalTokens: 450,
        })
      );
    });

    it('should aggregate by provider', async () => {
      mockPrisma.usageLog.findMany.mockResolvedValue([
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'chat',
        },
        {
          provider: 'openai',
          model: 'gpt-3.5',
          tokensIn: 200,
          tokensOut: 100,
          requestType: 'chat',
        },
      ]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          byProvider: {
            openrouter: { requests: 1, tokensIn: 100, tokensOut: 50 },
            openai: { requests: 1, tokensIn: 200, tokensOut: 100 },
          },
        })
      );
    });

    it('should aggregate by model', async () => {
      mockPrisma.usageLog.findMany.mockResolvedValue([
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'chat',
        },
        {
          model: 'claude-3',
          provider: 'openrouter',
          tokensIn: 200,
          tokensOut: 100,
          requestType: 'chat',
        },
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 150,
          tokensOut: 75,
          requestType: 'chat',
        },
      ]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          byModel: {
            'gpt-4': { requests: 2, tokensIn: 250, tokensOut: 125 },
            'claude-3': { requests: 1, tokensIn: 200, tokensOut: 100 },
          },
        })
      );
    });

    it('keeps exact provider slugs distinct across OpenRouter and z.ai-direct rows', async () => {
      // OpenRouter slugs carry the vendor prefix (z-ai/glm-5.3-flash) while
      // z.ai-direct slugs are bare (glm-5.3-flash) — keep each exact slug separate.
      mockPrisma.usageLog.findMany.mockResolvedValue([
        {
          model: 'z-ai/glm-5.3-flash',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'chat',
        },
        {
          model: 'glm-5.3-flash',
          provider: 'zai-coding',
          tokensIn: 200,
          tokensOut: 100,
          requestType: 'chat',
        },
      ]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          byModel: {
            'z-ai/glm-5.3-flash': { requests: 1, tokensIn: 100, tokensOut: 50 },
            'glm-5.3-flash': { requests: 1, tokensIn: 200, tokensOut: 100 },
          },
        })
      );
    });

    it('should aggregate by request type', async () => {
      mockPrisma.usageLog.findMany.mockResolvedValue([
        {
          model: 'gpt-4',
          provider: 'openrouter',
          tokensIn: 100,
          tokensOut: 50,
          requestType: 'chat',
        },
        {
          model: 'whisper',
          provider: 'openrouter',
          tokensIn: 0,
          tokensOut: 100,
          requestType: 'transcription',
        },
      ]);

      const { req, res } = createMockReqRes({});

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          byRequestType: {
            chat: { requests: 1, tokensIn: 100, tokensOut: 50 },
            transcription: { requests: 1, tokensIn: 0, tokensOut: 100 },
          },
        })
      );
    });
  });

  describe('period filtering', () => {
    it('should query with date filter for month period', async () => {
      const { req, res } = createMockReqRes({ period: 'month' });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.usageLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'user-uuid-123',
            createdAt: expect.objectContaining({
              gte: expect.any(Date),
            }),
          }),
        })
      );
    });

    it('should query without date filter for all period', async () => {
      const { req, res } = createMockReqRes({ period: 'all' });

      await callHandler(mockPrisma, req, res);

      expect(mockPrisma.usageLog.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId: 'user-uuid-123',
          },
        })
      );
    });

    it('should include period timestamps in response', async () => {
      const { req, res } = createMockReqRes({ period: 'month' });

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          periodStart: expect.any(String),
          periodEnd: expect.any(String),
        })
      );
    });

    it('should return null periodStart for all period', async () => {
      const { req, res } = createMockReqRes({ period: 'all' });

      await callHandler(mockPrisma, req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          periodStart: null,
        })
      );
    });
  });
});
