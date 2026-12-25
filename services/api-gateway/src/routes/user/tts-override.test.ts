/**
 * Tests for /user/tts-override routes.
 *
 * Same handler-extraction pattern as tts-config.test.ts. Mocks prisma at
 * the boundary so handlers can be exercised without DB or Express stack.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Request, RequestHandler, Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import { asRouteHandler, stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import type { RouteDeps } from '../routeDeps.js';
import type { VisiblePersonality } from './personality/helpers.js';

vi.mock('../../services/AuthMiddleware.js', () => ({
  requireUserAuth: () => (_req: Request, _res: Response, next: () => void) => next(),
  requireProvisionedUser: () => (_req: Request, _res: Response, next: () => void) => next(),
}));

vi.mock('../../utils/asyncHandler.js', () => ({
  asyncHandler: <T extends (...args: unknown[]) => unknown>(fn: T) => fn,
}));

vi.mock('../../utils/resolveProvisionedUserId.js', () => ({
  resolveProvisionedUserId: vi.fn(() => 'user-uuid-1'),
}));

vi.mock('../../utils/configOverrideHelpers.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../utils/configOverrideHelpers.js')>();
  return {
    ...actual,
    tryInvalidateCache: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@tzurot/common-types/utils/deterministicUuid', async () => {
  const actual = await vi.importActual<
    typeof import('@tzurot/common-types/utils/deterministicUuid')
  >('@tzurot/common-types/utils/deterministicUuid');
  return {
    ...actual,
    generateUserPersonalityConfigUuid: vi.fn(() => 'upc-uuid-1'),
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

const {
  handleClearTtsDefaultConfig,
  handleDeleteTtsOverride,
  handleGetTtsDefaultConfig,
  handleListTtsOverrides,
  handleSetTtsDefaultConfig,
  handleSetTtsOverride,
} = await import('./tts-override.js');

function makeMockRes() {
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  return {
    res: { status, json } as unknown as Response,
    json,
    status,
  };
}

function makeMockReq(overrides: Record<string, unknown> = {}): Request {
  return {
    userId: '111111111111111111',
    params: {},
    body: {},
    ...overrides,
  } as unknown as Request;
}

const mockPrisma = {
  ttsConfig: {
    findFirst: vi.fn(),
  },
  personality: {
    findUnique: vi.fn(),
  },
  // The PUT visibility gate (requireVisiblePersonality) consults co-ownership
  // for non-public personalities; null = no co-owner row (the private case).
  personalityOwner: {
    findUnique: vi.fn().mockResolvedValue(null),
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
  user: {
    findUnique: vi.fn(),
    update: vi.fn(),
  },
  // The clear-default handler reads the system free default off the
  // AdminSettings pointer; null = no free default configured.
  adminSettings: {
    findUnique: vi.fn().mockResolvedValue(null),
  },
};

const mockCache = {
  invalidateUserTtsConfig: vi.fn().mockResolvedValue(undefined),
  invalidateConfigUsers: vi.fn().mockResolvedValue(undefined),
  invalidateAll: vi.fn().mockResolvedValue(undefined),
};

/** Build one bare handler with the mock deps — the shape mounts.ts registers. */
function buildHandler(handler: (deps: RouteDeps) => RequestHandler) {
  return asRouteHandler(
    handler({
      ...stubRouteResolvers(),
      prisma: mockPrisma as never,
      ttsConfigCacheInvalidation: mockCache as never,
    })
  );
}

const VALID_UUID_A = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_B = '22222222-2222-4222-8222-222222222222';

describe('user/tts-override routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(mockPrisma.userPersonalityConfig.findUnique).mockResolvedValue(null);
  });

  describe('GET /api/user/tts-override (list overrides)', () => {
    it('returns formatted overrides', async () => {
      vi.mocked(mockPrisma.userPersonalityConfig.findMany).mockResolvedValue([
        {
          personalityId: 'p1',
          personality: { name: 'Alice' },
          ttsConfigId: 'c1',
          ttsConfig: { name: 'kyutai-self-hosted' },
        },
      ]);
      const handler = buildHandler(handleListTtsOverrides);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);

      expect(mockPrisma.userPersonalityConfig.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ ttsConfigId: { not: null } }),
        })
      );
      expect(json).toHaveBeenCalledWith({
        overrides: [
          {
            personalityId: 'p1',
            personalityName: 'Alice',
            configId: 'c1',
            configName: 'kyutai-self-hosted',
          },
        ],
      });
    });

    it('handles empty list', async () => {
      vi.mocked(mockPrisma.userPersonalityConfig.findMany).mockResolvedValue([]);
      const handler = buildHandler(handleListTtsOverrides);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(json).toHaveBeenCalledWith({ overrides: [] });
    });
  });

  describe('PUT /api/user/tts-override (set override)', () => {
    it('returns 400 on invalid UUID', async () => {
      const handler = buildHandler(handleSetTtsOverride);
      const { res } = makeMockRes();

      await handler(
        makeMockReq({ body: { personalityId: 'not-uuid', configId: VALID_UUID_A } }),
        res
      );
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
    });

    it('returns 404 when personality not found', async () => {
      vi.mocked(mockPrisma.personality.findUnique).mockResolvedValue(null);
      const handler = buildHandler(handleSetTtsOverride);
      const { res, json } = makeMockRes();

      await handler(
        makeMockReq({ body: { personalityId: VALID_UUID_A, configId: VALID_UUID_B } }),
        res
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'NOT_FOUND',
          message: expect.stringContaining('Personality'),
        })
      );
    });

    it('returns 404 when TTS config is not accessible to the user', async () => {
      vi.mocked(mockPrisma.personality.findUnique).mockResolvedValue({
        id: VALID_UUID_A,
        slug: 'alice',
        name: 'Alice',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue(null);
      const handler = buildHandler(handleSetTtsOverride);
      const { res, json } = makeMockRes();

      await handler(
        makeMockReq({ body: { personalityId: VALID_UUID_A, configId: VALID_UUID_B } }),
        res
      );
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'NOT_FOUND',
          message: expect.stringContaining('TtsConfig'),
        })
      );
    });

    it('upserts UserPersonalityConfig.ttsConfigId on happy path', async () => {
      vi.mocked(mockPrisma.personality.findUnique).mockResolvedValue({
        id: VALID_UUID_A,
        slug: 'alice',
        name: 'Alice',
        ownerId: 'owner-uuid-1',
        isPublic: true,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue({
        id: VALID_UUID_B,
        name: 'kyutai-self-hosted',
      });
      vi.mocked(mockPrisma.userPersonalityConfig.upsert).mockResolvedValue({
        personalityId: VALID_UUID_A,
        personality: { name: 'Alice' },
        ttsConfigId: VALID_UUID_B,
        ttsConfig: { name: 'kyutai-self-hosted' },
      });
      const handler = buildHandler(handleSetTtsOverride);
      const { res, status, json } = makeMockRes();

      await handler(
        makeMockReq({ body: { personalityId: VALID_UUID_A, configId: VALID_UUID_B } }),
        res
      );

      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ ttsConfigId: VALID_UUID_B }),
          update: { ttsConfigId: VALID_UUID_B },
        })
      );
      expect(status).toHaveBeenCalledWith(StatusCodes.OK);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          override: expect.objectContaining({ configId: VALID_UUID_B }),
        })
      );
    });

    it('returns 404 for a private personality the caller cannot view, writing nothing and leaking no name', async () => {
      vi.mocked(mockPrisma.personality.findUnique).mockResolvedValue({
        id: VALID_UUID_A,
        slug: 'secret-alice',
        name: 'SecretAlice',
        ownerId: 'owner-uuid-private',
        isPublic: false,
        closedToNewUsers: false,
      } satisfies VisiblePersonality);
      // No co-ownership row either — the caller has no visibility path.
      vi.mocked(mockPrisma.personalityOwner.findUnique).mockResolvedValue(null);

      const handler = buildHandler(handleSetTtsOverride);
      const { res, json, status } = makeMockRes();

      await handler(
        makeMockReq({ body: { personalityId: VALID_UUID_A, configId: VALID_UUID_B } }),
        res
      );

      // Seam: the gate loads the personality by the request's personalityId.
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: VALID_UUID_A },
        select: {
          id: true,
          slug: true,
          name: true,
          ownerId: true,
          isPublic: true,
          closedToNewUsers: true,
        },
      });
      expect(status).toHaveBeenCalledWith(404);
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // No config read past the gate and no override write.
      expect(mockPrisma.ttsConfig.findFirst).not.toHaveBeenCalled();
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(json.mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretAlice');
    });
  });

  describe('GET /api/user/tts-override/default', () => {
    it('returns null default when none set', async () => {
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({
        defaultTtsConfigId: null,
        defaultTtsConfig: null,
      });
      const handler = buildHandler(handleGetTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(json).toHaveBeenCalledWith({
        default: { configId: null, configName: null },
      });
    });

    it('returns the default when set', async () => {
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({
        defaultTtsConfigId: 'c1',
        defaultTtsConfig: { name: 'kyutai-self-hosted' },
      });
      const handler = buildHandler(handleGetTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(json).toHaveBeenCalledWith({
        default: { configId: 'c1', configName: 'kyutai-self-hosted' },
      });
    });
  });

  describe('PUT /api/user/tts-override/default', () => {
    it('returns 404 when config not accessible', async () => {
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue(null);
      const handler = buildHandler(handleSetTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq({ body: { configId: VALID_UUID_A } }), res);
      expect(json).toHaveBeenCalledWith(expect.objectContaining({ error: 'NOT_FOUND' }));
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
    });

    it('updates user.defaultTtsConfigId on happy path', async () => {
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue({
        id: VALID_UUID_A,
        name: 'kyutai-self-hosted',
      });
      const handler = buildHandler(handleSetTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq({ body: { configId: VALID_UUID_A } }), res);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-1' },
        data: { defaultTtsConfigId: VALID_UUID_A },
      });
      expect(json).toHaveBeenCalledWith(
        expect.objectContaining({
          default: { configId: VALID_UUID_A, configName: 'kyutai-self-hosted' },
        })
      );
    });
  });

  describe('DELETE /api/user/tts-override/default', () => {
    it('returns idempotent success with wasSet:false when no default exists', async () => {
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({ defaultTtsConfigId: null });
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue(null);
      const handler = buildHandler(handleClearTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({
        deleted: true,
        wasSet: false,
        newEffectiveDefault: null,
      });
    });

    it('clears defaultTtsConfigId when one is set, returning wasSet: true', async () => {
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({ defaultTtsConfigId: 'c1' });
      vi.mocked(mockPrisma.ttsConfig.findFirst).mockResolvedValue(null);
      const handler = buildHandler(handleClearTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(mockPrisma.user.update).toHaveBeenCalledWith({
        where: { id: 'user-uuid-1' },
        data: { defaultTtsConfigId: null },
      });
      // Symmetric with the no-op `wasSet: false` branch — clients can branch
      // on `wasSet` alone to tell "actually cleared" from "already empty".
      expect(json).toHaveBeenCalledWith({
        deleted: true,
        wasSet: true,
        newEffectiveDefault: null,
      });
    });

    it('includes newEffectiveDefault on the no-op path when free default exists', async () => {
      // Coverage: the 4th cell in the (wasSet × freeDefault) matrix.
      // Confirms the pointer lookup still runs even when the early-return wasSet:false
      // branch is taken.
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({ defaultTtsConfigId: null });
      vi.mocked(mockPrisma.adminSettings.findUnique).mockResolvedValue({
        freeDefaultTtsConfig: { id: 'free-id', name: 'kyutai-self-hosted' },
      } as never);
      const handler = buildHandler(handleClearTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      expect(mockPrisma.user.update).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({
        deleted: true,
        wasSet: false,
        newEffectiveDefault: { id: 'free-id', name: 'kyutai-self-hosted' },
      });
    });

    it('includes the system free default in newEffectiveDefault when one is configured', async () => {
      vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({ defaultTtsConfigId: 'c1' });
      vi.mocked(mockPrisma.adminSettings.findUnique).mockResolvedValue({
        freeDefaultTtsConfig: { id: 'free-id', name: 'kyutai-self-hosted' },
      } as never);
      const handler = buildHandler(handleClearTtsDefaultConfig);
      const { res, json } = makeMockRes();

      await handler(makeMockReq(), res);
      // The lookup goes through the AdminSettings pointer, not the stale flag.
      expect(mockPrisma.adminSettings.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: { freeDefaultTtsConfig: { select: { id: true, name: true } } },
        })
      );
      expect(json).toHaveBeenCalledWith({
        deleted: true,
        wasSet: true,
        newEffectiveDefault: { id: 'free-id', name: 'kyutai-self-hosted' },
      });
    });
  });

  describe('DELETE /api/user/tts-override/:personalityId (reset override)', () => {
    it('returns idempotent success when no override exists', async () => {
      vi.mocked(mockPrisma.userPersonalityConfig.findFirst).mockResolvedValue(null);
      const handler = buildHandler(handleDeleteTtsOverride);
      const { res, json } = makeMockRes();

      await handler(makeMockReq({ params: { personalityId: VALID_UUID_A } }), res);
      expect(mockPrisma.userPersonalityConfig.update).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({ deleted: true, wasSet: false });
    });

    it('returns idempotent success when override exists but ttsConfigId is null', async () => {
      vi.mocked(mockPrisma.userPersonalityConfig.findFirst).mockResolvedValue({
        id: 'upc-1',
        ttsConfigId: null,
        personality: { name: 'Alice' },
      });
      const handler = buildHandler(handleDeleteTtsOverride);
      const { res, json } = makeMockRes();

      await handler(makeMockReq({ params: { personalityId: VALID_UUID_A } }), res);
      expect(mockPrisma.userPersonalityConfig.update).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({ deleted: true, wasSet: false });
    });

    it('clears ttsConfigId when an override is set, returning wasSet: true', async () => {
      vi.mocked(mockPrisma.userPersonalityConfig.findFirst).mockResolvedValue({
        id: 'upc-1',
        ttsConfigId: 'c1',
        personality: { name: 'Alice' },
      });
      const handler = buildHandler(handleDeleteTtsOverride);
      const { res, json } = makeMockRes();

      await handler(makeMockReq({ params: { personalityId: VALID_UUID_A } }), res);
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith({
        where: { id: 'upc-1' },
        data: { ttsConfigId: null },
      });
      expect(json).toHaveBeenCalledWith({ deleted: true, wasSet: true });
    });
  });
});
