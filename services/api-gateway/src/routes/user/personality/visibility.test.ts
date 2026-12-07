/**
 * Tests for PATCH /user/personality/:slug/visibility (toggle visibility)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GetPersonalityResponseSchema } from '@tzurot/common-types/schemas/api/personality';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  createMockPersonality,
  createMockPrisma,
  createMockReqRes,
  setupStandardMocks,
  MOCK_USER_ID,
} from './test-utils.js';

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

vi.mock('../../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

import { handleSetPersonalityVisibility } from './visibility.js';
import type { RouteDeps } from '../../routeDeps.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';

describe('PATCH /api/user/personality/:slug/visibility', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getVisibilityHandler = (
    cacheInvalidationService?: RouteDeps['cacheInvalidationService']
  ): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleSetPersonalityVisibility({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        cacheInvalidationService,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
  });

  it('should reject missing isPublic', async () => {
    const handler = getVisibilityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'test-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should return 404 when personality not found', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const handler = getVisibilityHandler();
    const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'nonexistent' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('should return 403 when user does not own personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-9',
      ownerId: 'other-user',
      isPublic: false,
    });

    const handler = getVisibilityHandler();
    const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'not-mine' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('should toggle visibility to public', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000010',
      ownerId: MOCK_USER_ID,
      isPublic: false,
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000010',
        slug: 'my-char',
        isPublic: true,
      })
    );

    const handler = getVisibilityHandler();
    const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'my-char' });

    await handler(req, res);

    expect(mockPrisma.personality.update).toHaveBeenCalledWith({
      where: { id: '7e570000-0000-4000-8000-000000000010' },
      data: { isPublic: true },
      // Full detail select: the response carries the complete personality
      // per GetPersonalityResponseSchema.
      select: expect.objectContaining({ id: true, slug: true, isPublic: true, name: true }),
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        canEdit: true,
        personality: expect.objectContaining({
          isPublic: true,
        }),
      })
    );
    // Pin the full declared contract, not just the fields asserted above.
    const sentBody = vi.mocked(res.json).mock.calls[0][0];
    expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
  });

  it('should toggle visibility to private', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000011',
      ownerId: MOCK_USER_ID,
      isPublic: true,
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000011',
        slug: 'my-char',
        isPublic: false,
      })
    );

    const handler = getVisibilityHandler();
    const { req, res } = createMockReqRes({ isPublic: false }, { slug: 'my-char' });

    await handler(req, res);

    expect(mockPrisma.personality.update).toHaveBeenCalledWith({
      where: { id: '7e570000-0000-4000-8000-000000000011' },
      data: { isPublic: false },
      select: expect.objectContaining({
        id: true,
        slug: true,
        isPublic: true,
      }),
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: expect.objectContaining({
          isPublic: false,
        }),
      })
    );
    // Pin the full declared contract, not just the fields asserted above.
    const sentBody = vi.mocked(res.json).mock.calls[0][0];
    expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
  });

  describe('cache invalidation', () => {
    const createMockCacheInvalidationService = () => {
      const invalidateAll = vi.fn().mockResolvedValue(undefined);
      const invalidatePersonality = vi.fn().mockResolvedValue(undefined);
      return {
        service: {
          invalidateAll,
          invalidatePersonality,
        } as unknown as NonNullable<RouteDeps['cacheInvalidationService']>,
        invalidateAll,
        invalidatePersonality,
      };
    };

    it('invalidates all personality caches when toggled from private to public', async () => {
      const { service, invalidateAll, invalidatePersonality } =
        createMockCacheInvalidationService();
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-000000000020',
        ownerId: MOCK_USER_ID,
        isPublic: false,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000020',
          slug: 'my-char',
          isPublic: true,
        })
      );

      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'my-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(invalidatePersonality).not.toHaveBeenCalled();
    });

    it('invalidates all personality caches when toggled from public to private', async () => {
      const { service, invalidateAll, invalidatePersonality } =
        createMockCacheInvalidationService();
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-000000000021',
        ownerId: MOCK_USER_ID,
        isPublic: true,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000021',
          slug: 'my-char',
          isPublic: false,
        })
      );

      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({ isPublic: false }, { slug: 'my-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(invalidatePersonality).not.toHaveBeenCalled();
    });

    it.each([
      { current: false, next: false },
      { current: true, next: true },
    ])(
      'skips cache invalidation when visibility is unchanged ($current -> $next)',
      async ({ current, next }) => {
        const { service, invalidateAll, invalidatePersonality } =
          createMockCacheInvalidationService();
        mockPrisma.personality.findUnique.mockResolvedValue({
          id: '7e570000-0000-4000-8000-000000000022',
          ownerId: MOCK_USER_ID,
          isPublic: current,
        });
        mockPrisma.personality.update.mockResolvedValue(
          createMockPersonality({
            id: '7e570000-0000-4000-8000-000000000022',
            slug: 'my-char',
            isPublic: next,
          })
        );

        const handler = getVisibilityHandler(service);
        const { req, res } = createMockReqRes({ isPublic: next }, { slug: 'my-char' });

        await handler(req, res);

        expect(res.status).toHaveBeenCalledWith(200);
        expect(invalidateAll).not.toHaveBeenCalled();
        expect(invalidatePersonality).not.toHaveBeenCalled();
      }
    );

    it('does not invalidate cache on 400 missing isPublic', async () => {
      const { service, invalidateAll } = createMockCacheInvalidationService();
      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({}, { slug: 'my-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(invalidateAll).not.toHaveBeenCalled();
    });

    it('does not invalidate cache on 404 personality not found', async () => {
      const { service, invalidateAll } = createMockCacheInvalidationService();
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'nonexistent' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(invalidateAll).not.toHaveBeenCalled();
    });

    it('does not invalidate cache on 403 non-owner', async () => {
      const { service, invalidateAll } = createMockCacheInvalidationService();
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-000000000023',
        ownerId: 'other-user',
        isPublic: false,
      });

      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'not-mine' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(invalidateAll).not.toHaveBeenCalled();
    });

    it('still responds 200 with valid contract payload when invalidateAll rejects', async () => {
      const { service, invalidateAll } = createMockCacheInvalidationService();
      invalidateAll.mockRejectedValue(new Error('Redis connection lost'));
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-000000000024',
        ownerId: MOCK_USER_ID,
        isPublic: false,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000024',
          slug: 'my-char',
          isPublic: true,
        })
      );

      const handler = getVisibilityHandler(service);
      const { req, res } = createMockReqRes({ isPublic: true }, { slug: 'my-char' });

      await handler(req, res);

      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          canEdit: true,
          personality: expect.objectContaining({
            id: '7e570000-0000-4000-8000-000000000024',
            isPublic: true,
          }),
        })
      );
      const sentBody = vi.mocked(res.json).mock.calls[0][0];
      expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
    });
  });
});
