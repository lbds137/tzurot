/**
 * Tests for /user/config-overrides routes
 *
 * Tests config cascade CRUD endpoints:
 * - GET /resolve-defaults - Resolve admin → user-default cascade
 * - GET /defaults - Get user's global config defaults
 * - PATCH /defaults - Update user's global config defaults
 * - DELETE /defaults - Clear user's global config defaults
 * - GET /resolve/:personalityId - Resolve cascade overrides
 * - PATCH /:personalityId - Update per-personality overrides
 * - DELETE /:personalityId - Clear per-personality overrides
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';

// Hoisted mocks for service classes
const { mockGetOrCreateUser, mockGetOrCreateUserShell, mockResolveOverrides } = vi.hoisted(() => ({
  mockGetOrCreateUser: vi.fn().mockResolvedValue('internal-user-id'),
  mockGetOrCreateUserShell: vi.fn().mockResolvedValue('internal-user-id'),
  mockResolveOverrides: vi.fn().mockResolvedValue({
    maxMessages: 50,
    maxAge: null,
    maxImages: 10,
    memoryScoreThreshold: 0.5,
    memoryLimit: 20,
    crossChannelHistoryEnabled: false,
    shareLtmAcrossPersonalities: false,
    footerStyle: 'compact',
    sources: {
      maxMessages: 'hardcoded',
      maxAge: 'hardcoded',
      maxImages: 'hardcoded',
      memoryScoreThreshold: 'hardcoded',
      memoryLimit: 'hardcoded',
      crossChannelHistoryEnabled: 'hardcoded',
      shareLtmAcrossPersonalities: 'hardcoded',
      footerStyle: 'hardcoded',
    },
  }),
}));

// Mock dependencies before imports
vi.mock('@tzurot/common-types/utils/deterministicUuid', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/utils/deterministicUuid')
  >('@tzurot/common-types/utils/deterministicUuid');
  return {
    ...actual,
    generateUserPersonalityConfigUuid: vi.fn(
      (userId: string, personalityId: string) => `upc-${userId}-${personalityId}`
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

vi.mock('@tzurot/identity', () => {
  class MockUserService {
    getOrCreateUser = mockGetOrCreateUser;
    getOrCreateUserShell = mockGetOrCreateUserShell;
  }
  return {
    UserService: MockUserService,
  };
});

vi.mock('@tzurot/config-resolver', () => {
  class MockConfigCascadeResolver {
    resolveOverrides = mockResolveOverrides;
  }
  return {
    ConfigCascadeResolver: MockConfigCascadeResolver,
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
  adminSettings: {
    findUnique: vi.fn(),
  },
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  userPersonalityConfig: {
    findUnique: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
    delete: vi.fn(),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
  personality: {
    findUnique: vi.fn(),
  },
  personalityOwner: {
    findUnique: vi.fn(),
  },
};

// Required RouteDeps resolvers — injected instances (the handlers no longer
// construct local resolvers, so the module mock below is only for safety).
const mockDeps = {
  prisma: mockPrisma as unknown as PrismaClient,
  cascadeResolver: {
    resolveOverrides: mockResolveOverrides,
  } as unknown as import('@tzurot/config-resolver').ConfigCascadeResolver,
} as unknown as import('../routeDeps.js').RouteDeps;

import {
  handleClearPersonalityOverrides,
  handleClearUserDefaults,
  handleGetUserDefaults,
  handleResolveCascade,
  handleResolveChannelCascade,
  handleResolveUserDefaults,
  handleUpdatePersonalityOverrides,
  handleUpdateUserDefaults,
} from './config-overrides.js';
import { asRouteHandler, type RouteHandler } from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';
import { HARDCODED_CONFIG_DEFAULTS } from '@tzurot/common-types/schemas/api/configOverrides';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { type VisiblePersonality } from './personality/helpers.js';

const TEST_DISCORD_USER_ID = 'discord-user-123';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000003';

function createMockReqRes(
  body: Record<string, unknown> = {},
  params: Record<string, string> = {},
  query: Record<string, string> = {}
) {
  const req = {
    body,
    params,
    query,
    userId: TEST_DISCORD_USER_ID,
    provisionedUserId: 'internal-user-id',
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

describe('/user/config-overrides routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockPrisma.adminSettings.findUnique.mockResolvedValue(null);
    mockPrisma.user.findUnique.mockResolvedValue({
      configDefaults: null,
    });
    mockPrisma.user.update.mockResolvedValue({});
    mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);
    mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
    mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});
    // PATCH's visibility gate: default to a PUBLIC personality so the PATCH
    // tests exercise the write path, not the gate. DELETE is deliberately
    // ungated (it only ever touches the caller's own row), so no DELETE
    // test needs a personality fixture.
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: TEST_PERSONALITY_ID,
      slug: 'test-personality',
      name: 'Test Personality',
      isPublic: true,
      closedToNewUsers: false,
      ownerId: 'some-other-owner',
    } satisfies VisiblePersonality);
    mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
  });

  describe('GET /api/user/config-overrides/resolve-defaults', () => {
    it('should return hardcoded defaults when no overrides exist', async () => {
      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: HARDCODED_CONFIG_DEFAULTS.maxMessages,
          maxImages: HARDCODED_CONFIG_DEFAULTS.maxImages,
          sources: expect.objectContaining({
            maxMessages: 'hardcoded',
            maxImages: 'hardcoded',
          }),
          userOverrides: null,
        })
      );
    });

    it('should return admin values when admin has set overrides', async () => {
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 75, crossChannelHistoryEnabled: true },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: 75,
          crossChannelHistoryEnabled: true,
          maxImages: HARDCODED_CONFIG_DEFAULTS.maxImages,
          sources: expect.objectContaining({
            maxMessages: 'admin',
            crossChannelHistoryEnabled: 'admin',
            maxImages: 'hardcoded',
          }),
          userOverrides: null,
        })
      );
    });

    it('should return user values as highest priority', async () => {
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 75 },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 30, maxImages: 5 },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: 30,
          maxImages: 5,
          sources: expect.objectContaining({
            maxMessages: 'user-default',
            maxImages: 'user-default',
          }),
          userOverrides: { maxMessages: 30, maxImages: 5 },
        })
      );
    });

    it('should track sources accurately across tiers', async () => {
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 75 },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxImages: 5 },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: 75,
          maxImages: 5,
          memoryLimit: HARDCODED_CONFIG_DEFAULTS.memoryLimit,
          sources: expect.objectContaining({
            maxMessages: 'admin',
            maxImages: 'user-default',
            memoryLimit: 'hardcoded',
          }),
        })
      );
    });

    it('emits parentValues alongside sources', async () => {
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 75 },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 30 },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: 30,
          sources: expect.objectContaining({ maxMessages: 'user-default' }),
          parentValues: expect.objectContaining({ maxMessages: 75 }),
        })
      );
    });

    it("owner repro: admin maxAge=30 days, user explicit OFF -> parentValue is admin's 30 days", async () => {
      // Owner-reported bug (TASK-839): admin default Oldest message to read = 30 days, user sets
      // override "Off" -> drill-down must show the admin's 30 days under "If you use the default",
      // not the user's own effective OFF.
      const THIRTY_DAYS_SECONDS = 2592000;
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { maxAge: THIRTY_DAYS_SECONDS },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxAge: null },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxAge: null,
          sources: expect.objectContaining({ maxAge: 'user-default' }),
          parentValues: expect.objectContaining({ maxAge: THIRTY_DAYS_SECONDS }),
        })
      );
    });

    it('normalizes a stored legacy showModelFooter false to footerStyle off on resolve', async () => {
      // parseConfigTier normalizes each tier before the flat merge, so the
      // retired boolean resolves to footerStyle 'off' — without it the schema
      // would strip the unknown key and silently fall back to 'compact'.
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { showModelFooter: false },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          footerStyle: 'off',
          sources: expect.objectContaining({ footerStyle: 'user-default' }),
          // The parsed tier carries the mapped key, never the legacy one.
          userOverrides: { footerStyle: 'off' },
        })
      );
    });

    it('ignores and strips legacy voiceTranscriptionEnabled stored in user-default', async () => {
      mockPrisma.adminSettings.findUnique.mockResolvedValue({
        configDefaults: { voiceTranscriptionEnabled: true },
      });
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { voiceTranscriptionEnabled: false, maxMessages: 25 },
      });

      const handler = buildHandler(handleResolveUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          voiceTranscriptionEnabled: true,
          maxMessages: 25,
          sources: expect.objectContaining({
            voiceTranscriptionEnabled: 'admin',
            maxMessages: 'user-default',
          }),
          userOverrides: { maxMessages: 25 },
        })
      );
    });
  });

  describe('GET /api/user/config-overrides/defaults', () => {
    it('should return null when no config defaults set', async () => {
      const handler = buildHandler(handleGetUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ configDefaults: null }));
    });

    it('should return existing config defaults', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 30, maxImages: 5 },
      });

      const handler = buildHandler(handleGetUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: { maxMessages: 30, maxImages: 5 },
        })
      );
    });

    it('normalizes a stored legacy showModelFooter false to footerStyle off on the raw read', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { showModelFooter: false },
      });

      const handler = buildHandler(handleGetUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: { footerStyle: 'off' },
        })
      );
    });

    it('strips legacy voiceTranscriptionEnabled from user-default on raw read', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { voiceTranscriptionEnabled: false, maxMessages: 30 },
      });

      const handler = buildHandler(handleGetUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: { maxMessages: 30 },
        })
      );
    });

    it('returns null when user-default contains only a legacy disallowed entry', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { voiceTranscriptionEnabled: false },
      });

      const handler = buildHandler(handleGetUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: null,
        })
      );
    });
  });

  describe('PATCH /api/user/config-overrides/defaults', () => {
    it('should merge valid overrides with existing defaults', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 30 },
      });

      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ maxImages: 5 });

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: { maxMessages: 30, maxImages: 5 },
        })
      );
    });

    it('persists the wire OFF sentinel (maxAge: -1) as stored null — the HTTP-boundary contract', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxMessages: 30 },
      });

      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ maxAge: -1 });

      await handler(req, res);

      // Stored null must SURVIVE transport + merge (the off-vs-inherit bug was
      // exactly this null getting stripped between the modal and the DB).
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { configDefaults: { maxMessages: 30, maxAge: null } },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('clears maxAge when null is sent (auto) — distinct from OFF', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxAge: null, maxMessages: 30 },
      });

      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ maxAge: null });

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { configDefaults: { maxMessages: 30 } },
        })
      );
    });

    it('clears several overrides in one write when a multi-key body sends null', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { maxAge: null, maxMessages: 30, maxImages: 5 },
      });

      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ maxAge: null, maxImages: null });

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { configDefaults: { maxMessages: 30 } },
        })
      );
    });

    it('should reject non-object request body', async () => {
      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();
      req.body = 'not-an-object' as unknown as Record<string, unknown>;

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Request body must be a JSON object',
        })
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('should reject invalid config format', async () => {
      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ maxMessages: 'not-a-number' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('accepts enabling opt-in sharing fields at user-default tier', async () => {
      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({
        crossChannelHistoryEnabled: true,
        shareLtmAcrossPersonalities: true,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            configDefaults: {
              crossChannelHistoryEnabled: true,
              shareLtmAcrossPersonalities: true,
            },
          },
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configDefaults: {
            crossChannelHistoryEnabled: true,
            shareLtmAcrossPersonalities: true,
          },
        })
      );
    });

    it('rejects setting voiceTranscriptionEnabled at user-default tier with policy reason', async () => {
      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ voiceTranscriptionEnabled: false });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Voice transcription can only be configured in admin settings',
        })
      );
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('allows clearing a legacy voiceTranscriptionEnabled at user-default tier via null', async () => {
      mockPrisma.user.findUnique.mockResolvedValue({
        configDefaults: { voiceTranscriptionEnabled: false, maxMessages: 30 },
      });

      const handler = buildHandler(handleUpdateUserDefaults, mockDeps);
      const { req, res } = createMockReqRes({ voiceTranscriptionEnabled: null });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { configDefaults: { maxMessages: 30 } },
        })
      );
    });
  });

  describe('DELETE /api/user/config-overrides/defaults', () => {
    it('should clear user config defaults', async () => {
      const handler = buildHandler(handleClearUserDefaults, mockDeps);
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(mockPrisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'internal-user-id' },
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
  });

  describe('GET /api/user/config-overrides/resolve/:personalityId', () => {
    it('should return resolved cascade overrides', async () => {
      const handler = buildHandler(handleResolveCascade, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          maxMessages: 50,
          sources: expect.objectContaining({
            maxMessages: 'hardcoded',
          }),
        })
      );
    });

    it('should pass channelId query param to resolver', async () => {
      const handler = buildHandler(handleResolveCascade, mockDeps);
      const { req, res } = createMockReqRes(
        {},
        { personalityId: TEST_PERSONALITY_ID },
        { channelId: '999888777666555444' }
      );

      await handler(req, res);

      expect(mockResolveOverrides).toHaveBeenCalledWith(
        TEST_DISCORD_USER_ID,
        TEST_PERSONALITY_ID,
        '999888777666555444'
      );
    });

    it('should reject invalid channelId format', async () => {
      const handler = buildHandler(handleResolveCascade, mockDeps);
      const { req, res } = createMockReqRes(
        {},
        { personalityId: TEST_PERSONALITY_ID },
        { channelId: 'not-a-snowflake' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockResolveOverrides).not.toHaveBeenCalled();
    });

    it('should pass undefined channelId when query param not provided', async () => {
      const handler = buildHandler(handleResolveCascade, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res);

      expect(mockResolveOverrides).toHaveBeenCalledWith(
        TEST_DISCORD_USER_ID,
        TEST_PERSONALITY_ID,
        undefined
      );
    });

    it('should reject non-UUID personalityId with 400, matching the sibling mutators', async () => {
      // Without the shared UUID gate, a malformed id reached the resolver and
      // surfaced as a Prisma uuid-cast error (500-shaped) instead of a 400.
      const handler = buildHandler(handleResolveCascade, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: 'not-a-uuid' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Invalid personalityId format',
        })
      );
      expect(mockResolveOverrides).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/user/config-overrides/resolve-channel/:channelId', () => {
    const TEST_CHANNEL_ID = '999888777666555444';

    it('resolves with userId undefined (channel dashboard never sees the viewer own tiers)', async () => {
      const handler = buildHandler(handleResolveChannelCascade, mockDeps);
      const { req, res } = createMockReqRes(
        {},
        { channelId: TEST_CHANNEL_ID },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(mockResolveOverrides).toHaveBeenCalledWith(
        undefined,
        TEST_PERSONALITY_ID,
        TEST_CHANNEL_ID
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('resolves with userId AND personalityId undefined when no personality is activated', async () => {
      const handler = buildHandler(handleResolveChannelCascade, mockDeps);
      const { req, res } = createMockReqRes({}, { channelId: TEST_CHANNEL_ID });

      await handler(req, res);

      expect(mockResolveOverrides).toHaveBeenCalledWith(undefined, undefined, TEST_CHANNEL_ID);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('rejects a malformed channelId with 400', async () => {
      const handler = buildHandler(handleResolveChannelCascade, mockDeps);
      const { req, res } = createMockReqRes({}, { channelId: 'not-a-snowflake' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockResolveOverrides).not.toHaveBeenCalled();
    });

    it('rejects a malformed personalityId with 400', async () => {
      const handler = buildHandler(handleResolveChannelCascade, mockDeps);
      const { req, res } = createMockReqRes(
        {},
        { channelId: TEST_CHANNEL_ID },
        { personalityId: 'not-a-uuid' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockResolveOverrides).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /api/user/config-overrides/:personalityId', () => {
    it('should reject non-UUID personalityId', async () => {
      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: 'resolve-defaults' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Invalid personalityId format',
        })
      );
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });

    it('should reject non-object request body', async () => {
      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(undefined as unknown as Record<string, unknown>, {
        personalityId: TEST_PERSONALITY_ID,
      });
      // Simulate non-object body (e.g., array)
      req.body = [1, 2, 3] as unknown as Record<string, unknown>;

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Request body must be a JSON object',
        })
      );
    });

    it('should upsert valid per-personality overrides', async () => {
      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configOverrides: { maxMessages: 25 },
        })
      );
    });

    it('prunes the anchor row when a merge-to-empty PATCH leaves every slice null', async () => {
      // Existing row's only slice was a single override key; PATCH clears it.
      // The prune itself is one atomic deleteMany (no slice re-read) — the
      // all-null predicate lives in its WHERE.
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValueOnce({
        configOverrides: { maxMessages: 25 },
      }); // route's pre-merge read
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 1 });

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: null },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ personaId: null, llmConfigId: null }),
      });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should reject invalid config format', async () => {
      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: -5 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
        })
      );
    });

    it('should merge with existing per-personality overrides', async () => {
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        configOverrides: { maxImages: 5 },
      });

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configOverrides: { maxImages: 5, maxMessages: 25 },
        })
      );
    });

    it('accepts enabling opt-in sharing fields at user-personality tier', async () => {
      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { crossChannelHistoryEnabled: true, shareLtmAcrossPersonalities: true },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          update: {
            configOverrides: {
              crossChannelHistoryEnabled: true,
              shareLtmAcrossPersonalities: true,
            },
          },
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          configOverrides: {
            crossChannelHistoryEnabled: true,
            shareLtmAcrossPersonalities: true,
          },
        })
      );
    });

    it('clears several overrides in one write when a multi-key body sends null', async () => {
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        configOverrides: { maxImages: 5, maxMessages: 25, maxAge: null },
      });

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxImages: null, maxAge: null },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ configOverrides: { maxMessages: 25 } })
      );
    });

    it('returns 404 for a private personality owned by someone else, touching no override rows', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: TEST_PERSONALITY_ID,
        slug: 'test-personality',
        name: 'Test Personality',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'some-other-owner',
      } satisfies VisiblePersonality);
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // Seam assertion: the gate loads the personality by the route's ID param.
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: TEST_PERSONALITY_ID },
        select: {
          id: true,
          slug: true,
          name: true,
          ownerId: true,
          isPublic: true,
          closedToNewUsers: true,
        },
      });
      expect(mockPrisma.userPersonalityConfig.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.update).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.deleteMany).not.toHaveBeenCalled();
    });

    it('proceeds for a private personality owned by the caller', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: TEST_PERSONALITY_ID,
        slug: 'test-personality',
        name: 'Test Personality',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'internal-user-id',
      } satisfies VisiblePersonality);

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalled();
    });

    it('returns 404 when the personality does not exist, touching no override rows', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleUpdatePersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes(
        { maxMessages: 25 },
        { personalityId: TEST_PERSONALITY_ID }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      expect(mockPrisma.userPersonalityConfig.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /api/user/config-overrides/:personalityId', () => {
    it('should reject non-UUID personalityId', async () => {
      const handler = buildHandler(handleClearPersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: 'resolve-defaults' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: 'Invalid personalityId format',
        })
      );
      expect(mockPrisma.userPersonalityConfig.findUnique).not.toHaveBeenCalled();
    });

    it('should clear per-personality overrides when they exist', async () => {
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        configOverrides: { maxMessages: 30 },
      });

      const handler = buildHandler(handleClearPersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('should succeed even when no overrides exist', async () => {
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);

      const handler = buildHandler(handleClearPersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res);

      expect(mockPrisma.userPersonalityConfig.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('clears an existing row without consulting visibility (private personality, non-owner)', async () => {
      // DELETE is deliberately ungated: the row id derives from the caller's
      // own user id, so the handler can only ever clear the caller's row.
      // Even a private personality the caller cannot view must not lock them
      // out of clearing a stale override — and must not even be loaded.
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: TEST_PERSONALITY_ID,
        slug: 'test-personality',
        name: 'Test Personality',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'some-other-owner',
      } satisfies VisiblePersonality);
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        configOverrides: { maxMessages: 30 },
      });

      const handler = buildHandler(handleClearPersonalityOverrides, mockDeps);
      const { req, res } = createMockReqRes({}, { personalityId: TEST_PERSONALITY_ID });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalled();
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('cascade invalidation', () => {
    it('should publish invalidation event on PATCH /defaults', async () => {
      const mockInvalidation = {
        invalidateUser: vi.fn().mockResolvedValue(undefined),
      };

      const handler = buildHandler(handleUpdateUserDefaults, {
        ...mockDeps,
        cascadeInvalidation: mockInvalidation as unknown as NonNullable<
          RouteDeps['cascadeInvalidation']
        >,
      });
      const { req, res } = createMockReqRes({ maxMessages: 25 });

      await handler(req, res);

      expect(mockInvalidation.invalidateUser).toHaveBeenCalledWith(TEST_DISCORD_USER_ID);
    });

    it('should not fail when invalidation throws', async () => {
      const mockInvalidation = {
        invalidateUser: vi.fn().mockRejectedValue(new Error('Redis down')),
      };

      const handler = buildHandler(handleClearUserDefaults, {
        ...mockDeps,
        cascadeInvalidation: mockInvalidation as unknown as NonNullable<
          RouteDeps['cascadeInvalidation']
        >,
      });
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // Should still succeed despite invalidation error
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
