/**
 * Tests for /user/model-override routes
 *
 * Comprehensive tests for setting and removing LLM config overrides.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';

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

// Mock Prisma with UserService dependencies
const mockPrisma = {
  user: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  persona: {
    create: vi.fn().mockResolvedValue({ id: 'test-persona-uuid' }),
  },
  personality: {
    findUnique: vi.fn(),
  },
  // The PUT visibility gate (requireVisiblePersonality) consults co-ownership
  // for non-public personalities; null = no co-owner row (the private case).
  personalityOwner: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
  llmConfig: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
  },
  adminSettings: {
    findUnique: vi.fn(),
  },
  userPersonalityConfig: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  $executeRaw: vi.fn().mockResolvedValue(1),
  $transaction: vi.fn().mockImplementation(async (callback: (tx: unknown) => Promise<void>) => {
    const mockTx = {
      user: {
        create: vi.fn().mockResolvedValue({ id: 'test-user-uuid' }),
        update: vi.fn().mockResolvedValue({ id: 'test-user-uuid' }), // For new user creation
        updateMany: vi.fn().mockResolvedValue({ count: 1 }), // Idempotent backfill
        findUnique: vi.fn().mockResolvedValue({ defaultPersonaId: null }), // For backfill check
      },
      persona: {
        create: vi.fn().mockResolvedValue({ id: 'test-persona-uuid' }),
      },
    };
    await callback(mockTx);
  }),
};

import {
  handleClearDefaultModelConfig,
  handleDeleteModelOverride,
  handleGetDefaultModelConfig,
  handleListModelOverrides,
  handleSetDefaultModelConfig,
  handleSetModelOverride,
  slotFkData,
} from './model-override.js';
import { MODEL_SLOT_LABELS } from '@tzurot/common-types/constants/ai';
import { ADMIN_SETTINGS_SINGLETON_ID } from '@tzurot/common-types/schemas/api/adminSettings';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  asRouteHandler,
  stubRouteResolvers,
  type RouteHandler,
} from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';
import type { VisiblePersonality } from './personality/helpers.js';

// Helper to create mock request/response
function createMockReqRes(
  body: Record<string, unknown> = {},
  params: Record<string, string> = {},
  query: Record<string, unknown> = {}
) {
  const req = {
    body,
    params,
    query,
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as Request & { userId: string };

  const json = vi.fn().mockReturnThis();
  const res = {
    status: vi.fn().mockReturnThis(),
    json,
  } as unknown as Response;

  return { req, res, json };
}

/**
 * Build a bare handler with the given deps — the same export
 * routes/_generated/mounts.ts mounts, invoked directly.
 */
function buildHandler(handler: (deps: RouteDeps) => RequestHandler, deps: RouteDeps): RouteHandler {
  return asRouteHandler(handler(deps));
}

describe('/user/model-override routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findFirst.mockResolvedValue({ id: 'user-uuid-123' });
    mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);
    // UserService uses findUnique to look up users
    mockPrisma.user.findUnique.mockResolvedValue({
      id: 'user-uuid-123',
      username: 'test-user',
      defaultPersonaId: null,
      isSuperuser: false,
    });
    mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([]);
  });

  describe('GET /api/user/model-override', () => {
    it('should return empty list when user not found', async () => {
      mockPrisma.user.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [],
        })
      );
    });

    it('should return overrides with personality and config names', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          personality: { name: 'Lilith' },
          llmConfigId: '22222222-2222-4222-a222-222222222222',
          llmConfig: { name: 'GPT-4 Config' },
        },
      ]);

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [
            {
              personalityId: '11111111-1111-4111-a111-111111111111',
              personalityName: 'Lilith',
              configId: '22222222-2222-4222-a222-222222222222',
              configName: 'GPT-4 Config',
              slot: 'text',
              supportsVision: false,
            },
          ],
        })
      );
    });

    it('enriches supportsVision: true when the list override model is vision-capable', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          personality: { name: 'Lilith' },
          llmConfigId: '22222222-2222-4222-a222-222222222222',
          llmConfig: { name: 'GPT-4o', model: 'openai/gpt-4o' },
        },
      ]);

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o' ? { supportsVision: true } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // Proves the per-row model (from the list select) flows into the capability
      // lookup — a supportsVision hardcoded to false, or a dropped select, fails here.
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [expect.objectContaining({ configName: 'GPT-4o', supportsVision: true })],
        })
      );
    });

    it('should handle null config name', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          personality: { name: 'Lilith' },
          llmConfigId: '22222222-2222-4222-a222-222222222222',
          llmConfig: null,
        },
      ]);

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [
            expect.objectContaining({
              configName: null,
            }),
          ],
        })
      );
    });
  });

  describe('PUT /api/user/model-override', () => {
    it('should reject missing personalityId', async () => {
      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('personalityId'),
        })
      );
    });

    it('should reject missing configId', async () => {
      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('configId'),
        })
      );
    });

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
        configId: '22222222-2222-4222-a222-222222222222',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Personality'),
        })
      );
    });

    it('should return 404 when config not found or not accessible', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
        configId: '22222222-2222-4222-a222-222222222222',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Config'),
        })
      );
    });

    it('should upsert override successfully', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GPT-4',
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({
        personalityId: '11111111-1111-4111-a111-111111111111',
        personality: { name: 'Lilith' },
        llmConfigId: '22222222-2222-4222-a222-222222222222',
        llmConfig: { name: 'GPT-4' },
      });

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
        configId: '22222222-2222-4222-a222-222222222222',
      });

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId_personalityId: {
              userId: 'user-uuid-123',
              personalityId: '11111111-1111-4111-a111-111111111111',
            },
          },
          create: expect.objectContaining({
            // Verify deterministic UUID is generated (v5 format check)
            id: expect.stringMatching(
              /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
            ),
            userId: 'user-uuid-123',
            personalityId: '11111111-1111-4111-a111-111111111111',
            llmConfigId: '22222222-2222-4222-a222-222222222222',
          }),
          update: expect.objectContaining({
            llmConfigId: '22222222-2222-4222-a222-222222222222',
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          override: {
            personalityId: '11111111-1111-4111-a111-111111111111',
            personalityName: 'Lilith',
            configId: '22222222-2222-4222-a222-222222222222',
            configName: 'GPT-4',
            slot: 'text',
            supportsVision: false,
          },
        })
      );
    });

    it('writes the vision slot when ?slot=vision and the model is vision-capable', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GPT-4o',
        model: 'openai/gpt-4o',
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({
        personalityId: '11111111-1111-4111-a111-111111111111',
        personality: { name: 'Lilith' },
        visionConfigId: '22222222-2222-4222-a222-222222222222',
        visionConfig: { name: 'GPT-4o', model: 'openai/gpt-4o' },
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o' ? { supportsVision: true } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
        },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      // The vision slot FK is written, NOT the text slot.
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            visionConfigId: '22222222-2222-4222-a222-222222222222',
          }),
          update: { visionConfigId: '22222222-2222-4222-a222-222222222222' },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
      // supportsVision: true proves the enrichment reads the vision slot's model
      // (openai/gpt-4o) capability via modelCache — not the slot label — and that
      // the isVision→visionConfig.model branch is wired correctly.
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          override: expect.objectContaining({ slot: 'vision', supportsVision: true }),
        })
      );
    });

    it('rejects the vision slot when the model is not vision-capable', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GLM',
        model: 'z-ai/glm-4.7',
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'z-ai/glm-4.7' ? { supportsVision: false } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
        },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('vision'),
        })
      );
      expect(res.json).not.toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`retry with slot ${MODEL_SLOT_LABELS.text}`),
        })
      );
      // No write happens when the capability gate rejects.
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });

    it('rejects the vision slot when the model is not in the catalog', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Mystery',
        model: 'mystery/model',
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async () => null), // unknown to OpenRouter + not a z.ai member
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
        },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Couldn't confirm"),
        })
      );
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });

    it('pins BOTH slots in one upsert when ?slot=both and the model is vision-capable', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GPT-4o',
        model: 'openai/gpt-4o',
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({
        personalityId: '11111111-1111-4111-a111-111111111111',
        personality: { name: 'Lilith' },
        llmConfigId: '22222222-2222-4222-a222-222222222222',
        llmConfig: { name: 'GPT-4o', model: 'openai/gpt-4o' },
        visionConfigId: '22222222-2222-4222-a222-222222222222',
        visionConfig: { name: 'GPT-4o', model: 'openai/gpt-4o' },
      });

      const modelCache = {
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o' ? { supportsVision: true } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes(
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
        },
        {},
        { slot: 'both' }
      );

      await handler(req, res);

      expect(mockInvalidation.invalidateUserLlmConfig).toHaveBeenCalledWith('discord-user-123');
      // One upsert whose create AND update carry BOTH FK columns — the both alias
      // is a single request pinning text AND vision, not two sequential writes.
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledTimes(1);
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            llmConfigId: '22222222-2222-4222-a222-222222222222',
            visionConfigId: '22222222-2222-4222-a222-222222222222',
          }),
          update: {
            llmConfigId: '22222222-2222-4222-a222-222222222222',
            visionConfigId: '22222222-2222-4222-a222-222222222222',
          },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
      // The response summary is the text one (same config on both slots).
      expect(res.json).toHaveBeenCalledWith({
        override: expect.objectContaining({
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
          slot: 'text',
          supportsVision: true,
        }),
      });
    });

    it('publishes the LLM-config cache invalidation for the Discord user after a set', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Test Config',
        model: 'z-ai/glm-4.7',
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({
        personalityId: '11111111-1111-4111-a111-111111111111',
        personality: { name: 'Lilith' },
        llmConfigId: '22222222-2222-4222-a222-222222222222',
        llmConfig: { name: 'Test Config', model: 'z-ai/glm-4.7' },
        visionConfigId: null,
        visionConfig: null,
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
        configId: '22222222-2222-4222-a222-222222222222',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockInvalidation.invalidateUserLlmConfig).toHaveBeenCalledWith('discord-user-123');
    });

    it('refuses ?slot=both with a text-only model and writes NOTHING (no half-apply)', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'lilith',
        name: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GLM',
        model: 'z-ai/glm-4.7',
      });

      const modelCache = {
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'z-ai/glm-4.7' ? { supportsVision: false } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes(
        {
          personalityId: '11111111-1111-4111-a111-111111111111',
          configId: '22222222-2222-4222-a222-222222222222',
        },
        {},
        { slot: 'both' }
      );

      await handler(req, res);

      // Nothing was written, so nothing is published either.
      expect(mockInvalidation.invalidateUserLlmConfig).not.toHaveBeenCalled();
      // The vision gate runs BEFORE the write: a text-only preset gets one clear
      // refusal and neither slot is touched.
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('vision'),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`retry with slot ${MODEL_SLOT_LABELS.text}`),
        })
      );
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });

    it('returns 404 for a private personality the caller cannot view, writing nothing and leaking no name', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '11111111-1111-4111-a111-111111111111',
        slug: 'secret-lilith',
        name: 'SecretLilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      // No co-ownership row either — the caller has no visibility path.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleSetModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res, json } = createMockReqRes({
        personalityId: '11111111-1111-4111-a111-111111111111',
        configId: '22222222-2222-4222-a222-222222222222',
      });

      await handler(req, res);

      // Seam: the gate loads the personality by the request's personalityId.
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: '11111111-1111-4111-a111-111111111111' },
        select: {
          id: true,
          slug: true,
          name: true,
          ownerId: true,
          isPublic: true,
          closedToNewUsers: true,
        },
      });
      expect(res.status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // No config read past the gate and no override write.
      expect(mockPrisma.llmConfig.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(json.mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretLilith');
    });
  });

  describe('DELETE /api/user/model-override/:personalityId', () => {
    // Pins that the `:personalityId` URL value reaches the override lookup
    // unchanged. It cannot tell withManifestInput's parsed `params` from raw
    // `req.params`: the manifest's params schema is a bare z.string(), so
    // both hold the same value.
    it('looks up the override by the exact :personalityId from the URL', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalityId: '11111111-1111-4111-a111-111111111111' }
      );

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            personalityId: '11111111-1111-4111-a111-111111111111',
          }),
        })
      );
    });

    it('should return 200 (idempotent) when override not found', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue(null);
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalityId: '11111111-1111-4111-a111-111111111111' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ deleted: true, wasSet: false })
      );
      // Nothing changed, so there is nothing to invalidate.
      expect(mockInvalidation.invalidateUserLlmConfig).not.toHaveBeenCalled();
    });

    it('should return 200 (idempotent) when no model override is set', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue({
        id: 'override-1',
        llmConfigId: null,
        personality: { name: 'Lilith' },
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalityId: '11111111-1111-4111-a111-111111111111' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ deleted: true, wasSet: false })
      );
      // The row exists but no slot was set: nothing changed, nothing to invalidate.
      expect(mockInvalidation.invalidateUserLlmConfig).not.toHaveBeenCalled();
    });

    it('should remove override by setting llmConfigId to null', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue({
        id: 'override-1',
        llmConfigId: '22222222-2222-4222-a222-222222222222',
        personality: { name: 'Lilith' },
      });

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes(
        {},
        { personalityId: '11111111-1111-4111-a111-111111111111' }
      );

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith({
        where: { id: 'override-1' },
        data: { llmConfigId: null },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
        })
      );
    });

    it.each([
      {
        label: 'absent (defaults to text)',
        query: {},
        llmConfigId: 'cfg-text',
        visionConfigId: null,
      },
      {
        label: 'all',
        query: { slot: 'all' },
        llmConfigId: 'cfg-text',
        visionConfigId: 'cfg-vision',
      },
      { label: 'text', query: { slot: 'text' }, llmConfigId: 'cfg-text', visionConfigId: null },
      {
        label: 'vision',
        query: { slot: 'vision' },
        llmConfigId: null,
        visionConfigId: 'cfg-vision',
      },
    ])(
      'publishes the LLM-config cache invalidation for the Discord user after a removal (slot $label)',
      async ({ query, llmConfigId, visionConfigId }) => {
        mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue({
          id: 'override-1',
          llmConfigId,
          visionConfigId,
          personality: { name: 'Lilith' },
        });
        const mockInvalidation = {
          invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
        };

        const handler = buildHandler(handleDeleteModelOverride, {
          ...stubRouteResolvers(),
          prisma: mockPrisma as unknown as PrismaClient,
          llmConfigCacheInvalidation:
            mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
        });
        const { req, res } = createMockReqRes(
          {},
          { personalityId: '11111111-1111-4111-a111-111111111111' },
          query
        );

        await handler(req, res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalled();
        expect(mockInvalidation.invalidateUserLlmConfig).toHaveBeenCalledWith('discord-user-123');
      }
    );
  });

  describe('GET /api/user/model-override/default', () => {
    it('rejects an invalid ?slot= value with 400', async () => {
      const handler = buildHandler(handleGetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'bogus' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
    });

    it('should return null default when user has none set', async () => {
      // Provisioning middleware sets the UUID; handler's findUnique for the default config returns null.
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: null,
        defaultLlmConfig: null,
      });

      const handler = buildHandler(handleGetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          default: {
            configId: null,
            configName: null,
          },
        })
      );
    });

    it('should return user default config when set', async () => {
      // Provisioning middleware sets the UUID; handler's findUnique fetches the stored default.
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
        defaultLlmConfig: { name: 'My Default Config' },
      });

      const handler = buildHandler(handleGetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          default: {
            configId: 'config-123',
            configName: 'My Default Config',
          },
        })
      );
    });
  });

  describe('PUT /api/user/model-override/default', () => {
    it('should reject missing configId', async () => {
      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({});

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('configId'),
        })
      );
    });

    it('should reject empty configId', async () => {
      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ configId: '  ' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should reject an invalid ?slot= value with 400 (nothing written)', async () => {
      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      // Valid body — the 400 must come from the slot parse, not the body schema.
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'bogus' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.llmConfig.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('should return 404 when config not found or not accessible', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue(null);

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Config'),
        })
      );
    });

    it('should set default config successfully', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Test Config',
      });

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: { defaultLlmConfigId: '22222222-2222-4222-a222-222222222222' },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          default: {
            configId: '22222222-2222-4222-a222-222222222222',
            configName: 'Test Config',
          },
        })
      );
    });

    it('writes the vision default when ?slot=vision and the model is vision-capable', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GPT-4o',
        model: 'openai/gpt-4o',
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o' ? { supportsVision: true } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: { defaultVisionConfigId: '22222222-2222-4222-a222-222222222222' },
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('rejects the vision default when the model is not vision-capable', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GLM',
        model: 'z-ai/glm-4.7',
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'z-ai/glm-4.7' ? { supportsVision: false } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('vision'),
        })
      );
      expect(res.json).not.toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`retry with slot ${MODEL_SLOT_LABELS.text}`),
        })
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('rejects the vision default when the model is not in the catalog', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Mystery',
        model: 'mystery/model',
      });

      const modelCache = {
        // Reasoning support is unknown to these stubs — the three-state contract
        // means undefined, so no thinking warning is derived from them.
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async () => null), // unknown to OpenRouter + not a z.ai member
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'vision' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("Couldn't confirm"),
        })
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('writes BOTH default slots in one update when ?slot=both and the model is vision-capable', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GPT-4o',
        model: 'openai/gpt-4o',
      });

      const modelCache = {
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'openai/gpt-4o' ? { supportsVision: true } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'both' }
      );

      await handler(req, res);

      // One update carrying BOTH FK columns — the both alias is a single
      // request writing text AND vision, not two sequential writes.
      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: {
          defaultLlmConfigId: '22222222-2222-4222-a222-222222222222',
          defaultVisionConfigId: '22222222-2222-4222-a222-222222222222',
        },
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('refuses ?slot=both with a text-only model and writes NOTHING (no half-apply)', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'GLM',
        model: 'z-ai/glm-4.7',
      });

      const modelCache = {
        supportsReasoning: vi.fn().mockResolvedValue(undefined),
        getModelById: vi.fn(async (id: string) =>
          id === 'z-ai/glm-4.7' ? { supportsVision: false } : null
        ),
      } as unknown as import('../../services/OpenRouterModelCache.js').OpenRouterModelCache;

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        modelCache,
      });
      const { req, res } = createMockReqRes(
        { configId: '22222222-2222-4222-a222-222222222222' },
        {},
        { slot: 'both' }
      );

      await handler(req, res);

      // The vision gate runs BEFORE the write: a text-only preset gets one
      // clear refusal and neither slot is touched.
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('vision'),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`retry with slot ${MODEL_SLOT_LABELS.text}`),
        })
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/user/model-override/default cache invalidation', () => {
    it('should call invalidateUserLlmConfig on success', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Test Config',
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockInvalidation.invalidateUserLlmConfig).toHaveBeenCalledWith('discord-user-123');
    });

    it('should not fail if cache invalidation throws', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Test Config',
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockRejectedValue(new Error('Redis error')),
      };

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      // Should still return success even if cache invalidation fails
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should work without cache invalidation service', async () => {
      mockPrisma.llmConfig.findFirst.mockResolvedValue({
        id: '22222222-2222-4222-a222-222222222222',
        name: 'Test Config',
      });

      const handler = buildHandler(handleSetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({ configId: '22222222-2222-4222-a222-222222222222' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('DELETE /api/user/model-override/default', () => {
    it('should return 404 when user lookup returns null after provisioning', async () => {
      // Provisioning middleware sets the UUID; handler-level findUnique returns null (e.g., race with user deletion).
      mockPrisma.user.findUnique.mockResolvedValueOnce(null);

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 200 (idempotent) when no default config set', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: null,
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          wasSet: false,
          // No slot arg → slot defaults to text; no admin free default mocked → null.
          newEffectiveDefaults: { text: null },
        })
      );
    });

    it('should clear default config successfully', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: { defaultLlmConfigId: null },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          wasSet: true,
          // text slot cleared, no admin free default mocked → null fallback.
          newEffectiveDefaults: { text: null },
        })
      );
    });

    it('should include newEffectiveDefaults on the no-op path when free default exists', async () => {
      // Coverage: the 4th cell in the (wasSet × freeDefault) matrix.
      // Confirms the pointer lookup still runs even when the early-return
      // wasSet:false branch is taken.
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: null,
      });
      mockPrisma.adminSettings.findUnique.mockResolvedValueOnce({
        freeDefaultLlmConfigId: 'free-id',
        freeDefaultVisionConfigId: null,
      });
      mockPrisma.llmConfig.findUnique.mockResolvedValueOnce({
        id: 'free-id',
        name: 'gpt-4-free',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          wasSet: false,
          newEffectiveDefaults: { text: { id: 'free-id', name: 'gpt-4-free' } },
        })
      );
    });

    it('names the system FREE default for a GUEST (no active key) when one is configured', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
        // No active API key → guest tier: the free default is what serves them.
        apiKeys: [],
      });
      // The fallback name comes from the AdminSettings free-default POINTER, not
      // the stale `isFreeDefault` boolean (setAsFreeDefault writes only the pointer).
      mockPrisma.adminSettings.findUnique.mockResolvedValueOnce({
        globalDefaultLlmConfigId: 'global-id',
        globalDefaultVisionConfigId: null,
        freeDefaultLlmConfigId: 'free-id',
        freeDefaultVisionConfigId: null,
      });
      mockPrisma.llmConfig.findUnique.mockResolvedValueOnce({
        id: 'free-id',
        name: 'gpt-4-free',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // The tier pick reads ALL four pointers in one fixed-shape query.
      expect(mockPrisma.adminSettings.findUnique).toHaveBeenCalledWith({
        where: { id: ADMIN_SETTINGS_SINGLETON_ID },
        select: {
          globalDefaultLlmConfigId: true,
          globalDefaultVisionConfigId: true,
          freeDefaultLlmConfigId: true,
          freeDefaultVisionConfigId: true,
        },
      });
      // The GUEST branch resolves the FREE pointer — never the global one.
      expect(mockPrisma.llmConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'free-id' },
        select: { id: true, name: true },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          newEffectiveDefaults: { text: { id: 'free-id', name: 'gpt-4-free' } },
        })
      );
    });

    it('names the GLOBAL default for a KEYED (BYOK) user — not the free default', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
        // ACTIVE chat-capable (OpenRouter) key → keyed/BYOK tier: the
        // post-clear cascade bottoms out at the AdminSettings GLOBAL default
        // pointer, and the free default (guest mode / quota fallback only)
        // never applies to them.
        apiKeys: [{ id: 'key-1', provider: 'openrouter', isActive: true }],
      });
      mockPrisma.adminSettings.findUnique.mockResolvedValueOnce({
        globalDefaultLlmConfigId: 'global-id',
        globalDefaultVisionConfigId: 'global-vision-id',
        freeDefaultLlmConfigId: 'free-id',
        freeDefaultVisionConfigId: 'free-vision-id',
      });
      mockPrisma.llmConfig.findUnique.mockResolvedValueOnce({
        id: 'global-id',
        name: 'GLM 5.3 Flash',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // The tier signal itself is part of the contract: only ACTIVE,
      // chat-capable keys count (hasActiveChatCapableKey reads provider too).
      expect(mockPrisma.user.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            apiKeys: {
              where: { isActive: true },
              select: { id: true, provider: true, isActive: true },
            },
          }),
        })
      );
      // The KEYED branch resolves the GLOBAL pointer — even though free
      // defaults are also configured (the pre-fix behavior named the free one).
      expect(mockPrisma.llmConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'global-id' },
        select: { id: true, name: true },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          newEffectiveDefaults: { text: { id: 'global-id', name: 'GLM 5.3 Flash' } },
        })
      );
    });

    it('treats an ACTIVE ElevenLabs-only wallet as a GUEST — hasActiveChatCapableKey is the tier signal', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
        // ACTIVE key, but voice-only: ElevenLabs grants no chat capability, so
        // hasActiveChatCapableKey says guest — the free default is what serves
        // them, and the reply must name it.
        apiKeys: [{ id: 'key-voice', provider: 'elevenlabs', isActive: true }],
      });
      mockPrisma.adminSettings.findUnique.mockResolvedValueOnce({
        globalDefaultLlmConfigId: 'global-id',
        globalDefaultVisionConfigId: null,
        freeDefaultLlmConfigId: 'free-id',
        freeDefaultVisionConfigId: null,
      });
      mockPrisma.llmConfig.findUnique.mockResolvedValueOnce({
        id: 'free-id',
        name: 'gpt-4-free',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // The voice-only wallet resolves the FREE pointer — never the global one.
      expect(mockPrisma.llmConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'free-id' },
        select: { id: true, name: true },
      });
      expect(mockPrisma.llmConfig.findUnique).not.toHaveBeenCalledWith({
        where: { id: 'global-id' },
        select: { id: true, name: true },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
          newEffectiveDefaults: { text: { id: 'free-id', name: 'gpt-4-free' } },
        })
      );
    });
  });

  describe('DELETE /api/user/model-override/default cache invalidation', () => {
    it('should call invalidateUserLlmConfig on success', async () => {
      mockPrisma.user.findUnique.mockResolvedValueOnce({
        defaultLlmConfigId: 'config-123',
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockInvalidation.invalidateUserLlmConfig).toHaveBeenCalledWith('discord-user-123');
    });

    it('should not fail if cache invalidation throws', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'user-uuid-123',
        defaultLlmConfigId: 'config-123',
      });
      const mockInvalidation = {
        invalidateUserLlmConfig: vi.fn().mockRejectedValue(new Error('Redis error')),
      };

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        llmConfigCacheInvalidation:
          mockInvalidation as unknown as import('@tzurot/cache-invalidation').LlmConfigCacheInvalidationService,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // Should still return success even if cache invalidation fails
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          deleted: true,
        })
      );
    });

    it('should work without cache invalidation service', async () => {
      mockPrisma.user.findFirst.mockResolvedValue({
        id: 'user-uuid-123',
        defaultLlmConfigId: 'config-123',
      });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('vision slot branching', () => {
    const VISION_CFG = '33333333-3333-4333-a333-333333333333';
    const PERSONALITY = '11111111-1111-4111-a111-111111111111';

    // NOTE: the PUT-set paths (vision slot via `?slot=vision` + capability gate)
    // are covered above in the `PUT /user/model-override` and `PUT /default`
    // describe blocks. The slot is chosen by the request, so those write tests
    // live with the rest of the set-handler coverage. The read/clear `?slot=`
    // scoping below is what this block exercises.

    it('GET /default?slot=vision returns the vision default (text default ignored)', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        defaultLlmConfigId: 'text-cfg',
        defaultLlmConfig: { name: 'Text' },
        defaultVisionConfigId: VISION_CFG,
        defaultVisionConfig: { name: 'Vision Cfg' },
      });

      const handler = buildHandler(handleGetDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'vision' });

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          default: { configId: VISION_CFG, configName: 'Vision Cfg' },
        })
      );
    });

    it('DELETE /default?slot=vision clears only the vision default + scopes the free fallback', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        defaultLlmConfigId: 'text-cfg',
        defaultVisionConfigId: VISION_CFG,
      });
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        freeDefaultLlmConfigId: null,
        freeDefaultVisionConfigId: 'vision-free',
      });
      mockPrisma.llmConfig.findUnique.mockResolvedValue({ id: 'vision-free', name: 'Vision Free' });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'vision' });

      await handler(req, res);

      // Exactly one update, targeting ONLY the vision FK — the text default is
      // never touched (the "clears only" guarantee).
      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: { defaultVisionConfigId: null },
      });
      // The fallback resolves the VISION free-default POINTER (cleared slot=vision).
      // Exactly once — the text slot is NOT resolved (the "clears only vision" contract).
      expect(mockPrisma.llmConfig.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.llmConfig.findUnique).toHaveBeenCalledWith({
        where: { id: 'vision-free' },
        select: { id: true, name: true },
      });
      // Only the vision slot is reported — text was not cleared, so there's no
      // `text` key (the per-slot contract: a key is present iff that slot cleared).
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          newEffectiveDefaults: { vision: { id: 'vision-free', name: 'Vision Free' } },
        })
      );
    });

    it('GET /?slot=vision lists vision overrides', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: PERSONALITY,
          personality: { name: 'Lilith' },
          llmConfigId: null,
          llmConfig: null,
          visionConfigId: VISION_CFG,
          visionConfig: { name: 'Vision Cfg' },
        },
      ]);

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'vision' });

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ visionConfigId: { not: null } }),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [expect.objectContaining({ configId: VISION_CFG, configName: 'Vision Cfg' })],
        })
      );
    });

    it('GET /?slot=all emits one slot-tagged row per non-null FK (both on one personality)', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: PERSONALITY,
          personality: { name: 'Lilith' },
          llmConfigId: 'text-cfg',
          llmConfig: { name: 'Text Cfg' },
          visionConfigId: VISION_CFG,
          visionConfig: { name: 'Vision Cfg' },
        },
      ]);

      const handler = buildHandler(handleListModelOverrides, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'all' });

      await handler(req, res);

      // All-slots query matches a row with EITHER FK set (not a single-slot filter).
      expect(mockPrisma.userPersonalityConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ llmConfigId: { not: null } }, { visionConfigId: { not: null } }],
          }),
        })
      );
      // One personality with both FKs → two rows, each tagged with its slot.
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          overrides: [
            {
              personalityId: PERSONALITY,
              personalityName: 'Lilith',
              configId: 'text-cfg',
              configName: 'Text Cfg',
              slot: 'text',
              supportsVision: false,
            },
            {
              personalityId: PERSONALITY,
              personalityName: 'Lilith',
              configId: VISION_CFG,
              configName: 'Vision Cfg',
              slot: 'vision',
              supportsVision: false,
            },
          ],
        })
      );
    });

    it('DELETE /:personalityId?slot=vision clears only the vision override', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue({
        id: 'upc-1',
        llmConfigId: 'text-cfg',
        visionConfigId: VISION_CFG,
        personality: { name: 'Lilith' },
      });

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: PERSONALITY }, { slot: 'vision' });

      await handler(req, res);

      // Exactly one update, targeting ONLY the vision override FK.
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith({
        where: { id: 'upc-1' },
        data: { visionConfigId: null },
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('DELETE /default?slot=all clears BOTH defaults in one update', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        defaultLlmConfigId: 'text-cfg',
        defaultVisionConfigId: VISION_CFG,
      });
      // `all` clears BOTH slots, so the fallback resolves BOTH free-default
      // pointers — one llmConfig.findUnique per slot, in clearText→clearVision order.
      mockPrisma.adminSettings.findUnique.mockResolvedValueOnce({
        freeDefaultLlmConfigId: 'text-free',
        freeDefaultVisionConfigId: 'vision-free',
      });
      mockPrisma.llmConfig.findUnique
        .mockResolvedValueOnce({ id: 'text-free', name: 'Text Free' })
        .mockResolvedValueOnce({ id: 'vision-free', name: 'Vision Free' });

      const handler = buildHandler(handleClearDefaultModelConfig, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, {}, { slot: 'all' });

      await handler(req, res);

      // One update nulling BOTH default FKs — no-slot clear targets both slots.
      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-123' },
        data: { defaultLlmConfigId: null, defaultVisionConfigId: null },
      });
      // The bug fix: an `all` clear reports BOTH fallbacks, not just the chat one.
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          newEffectiveDefaults: {
            text: { id: 'text-free', name: 'Text Free' },
            vision: { id: 'vision-free', name: 'Vision Free' },
          },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('DELETE /:personalityId?slot=all clears BOTH override slots in one update', async () => {
      mockPrisma.userPersonalityConfig.findFirst.mockResolvedValue({
        id: 'upc-1',
        llmConfigId: 'text-cfg',
        visionConfigId: VISION_CFG,
        personality: { name: 'Lilith' },
      });

      const handler = buildHandler(handleDeleteModelOverride, {
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });
      const { req, res } = createMockReqRes({}, { personalityId: PERSONALITY }, { slot: 'all' });

      await handler(req, res);

      // One update nulling BOTH override FKs.
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith({
        where: { id: 'upc-1' },
        data: { llmConfigId: null, visionConfigId: null },
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('slotFkData', () => {
    const cases = [
      { label: 'override columns', text: 'llmConfigId', vision: 'visionConfigId' },
      {
        label: 'user-default columns',
        text: 'defaultLlmConfigId',
        vision: 'defaultVisionConfigId',
      },
    ] as const;

    describe.each(cases)('$label', ({ text, vision }) => {
      it('text writes exactly the text column', () => {
        expect(slotFkData('text', 'cfg-1', { text, vision })).toEqual({ [text]: 'cfg-1' });
      });

      it('vision writes exactly the vision column', () => {
        expect(slotFkData('vision', 'cfg-1', { text, vision })).toEqual({ [vision]: 'cfg-1' });
      });

      it('both writes exactly both columns', () => {
        expect(slotFkData('both', 'cfg-1', { text, vision })).toEqual({
          [text]: 'cfg-1',
          [vision]: 'cfg-1',
        });
      });
    });
  });
});
