/**
 * Tests for DELETE /user/personality/:slug (delete personality)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  DeletePersonalityResponseSchema,
  PersonalityDeletePreviewResponseSchema,
} from '@tzurot/common-types/schemas/api/personality';
import { ORPHAN_SENTINEL_DISCORD_ID } from '@tzurot/common-types/constants/persona';
import { generateUserUuid } from '@tzurot/common-types/utils/deterministicUuid';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  createMockPrisma,
  createMockReqRes,
  mockIsBotOwner,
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

vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  const { mockIsBotOwner: mockFn } = await import('./test-utils.js');
  return {
    ...actual,
    isBotOwner: (...args: unknown[]) => (mockFn as (...args: unknown[]) => boolean)(...args),
  };
});

const { mockEnsureOrphanSentinel } = vi.hoisted(() => ({
  mockEnsureOrphanSentinel: vi.fn(),
}));

vi.mock('../../../services/OrphanSentinelBootstrap.js', () => ({
  ensureOrphanSentinel: (...args: unknown[]) => mockEnsureOrphanSentinel(...args),
}));

vi.mock('../../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

// Mock fs/promises for avatar cache deletion tests
vi.mock('fs/promises', () => ({
  unlink: vi.fn(),
  mkdir: vi.fn(),
  glob: vi.fn(),
}));
import * as fsPromises from 'fs/promises';
const mockUnlink = vi.mocked(fsPromises.unlink);
const mockMkdir = vi.mocked(fsPromises.mkdir);
const mockGlob = vi.mocked(fsPromises.glob);

// Helper to create an async generator from an array (simulates glob behavior)
function createAsyncGenerator(items: string[]): AsyncGenerator<string> {
  return (async function* () {
    for (const item of items) {
      yield item;
    }
  })();
}

import { handleDeletePersonality, handleGetPersonalityDeletePreview } from './delete.js';
import { DELETION_TX_TIMEOUT_MS } from '../../../services/AccountDeletionService.js';
import type { RouteDeps } from '../../routeDeps.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';

const SENTINEL_ID = generateUserUuid(ORPHAN_SENTINEL_DISCORD_ID);

describe('GET /api/user/personality/:slug/delete-preview', () => {
  const mockPrisma = createMockPrisma();

  const getPreviewHandler = (): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleGetPersonalityDeletePreview({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
    mockEnsureOrphanSentinel.mockResolvedValue(SENTINEL_ID);
  });

  it('returns 404 when personality does not exist', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const { req, res } = createMockReqRes({}, { slug: 'missing' });
    await getPreviewHandler()(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
  });

  it('returns 403 when user cannot delete personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-other',
      name: 'Other Char',
      ownerId: 'other-user-uuid',
    });

    const { req, res } = createMockReqRes({}, { slug: 'other-char' });
    await getPreviewHandler()(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
  });

  it('returns 403 for a co-owner (PersonalityOwner row, not primary ownerId)', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-coowned',
      name: 'Co-owned Char',
      ownerId: 'other-user-uuid',
    });
    mockPrisma.personalityOwner.findUnique.mockResolvedValue({
      userId: MOCK_USER_ID,
      personalityId: 'p-coowned',
    });

    const { req, res } = createMockReqRes({}, { slug: 'coowned-char' });
    await getPreviewHandler()(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
  });

  it('reports willRetain=false when no other users have data and never bootstraps sentinel', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-unused',
      name: 'Unused Char',
      ownerId: MOCK_USER_ID,
    });
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);

    const { req, res } = createMockReqRes({}, { slug: 'unused-char' });
    await getPreviewHandler()(req, res);

    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const payload = vi.mocked(res.json).mock.calls[0][0];
    expect(PersonalityDeletePreviewResponseSchema.parse(payload)).toEqual({
      slug: 'unused-char',
      name: 'Unused Char',
      otherUsersWithData: 0,
      willRetain: false,
    });
  });

  it('reports willRetain=true when other users have data and never bootstraps sentinel', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-shared',
      name: 'Shared Char',
      ownerId: MOCK_USER_ID,
    });
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ personalityId: 'p-shared', otherUsers: 2 }]);

    const { req, res } = createMockReqRes({}, { slug: 'shared-char' });
    await getPreviewHandler()(req, res);

    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      slug: 'shared-char',
      name: 'Shared Char',
      otherUsersWithData: 2,
      willRetain: true,
    });
  });

  it('reports willRetain=false for bot-owner moderation preview of another user shared character (reach relative to ownerId, no sentinel bootstrap)', async () => {
    mockIsBotOwner.mockReturnValue(true);
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-user-shared',
      name: 'User Shared Char',
      ownerId: 'primary-owner-uuid',
    });
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ personalityId: 'p-user-shared', otherUsers: 2 }]);

    const { req, res } = createMockReqRes({}, { slug: 'user-shared-char' });
    await getPreviewHandler()(req, res);

    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
    // Reach query must exclude personality.ownerId ('primary-owner-uuid'), not callerUserId
    expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1);
    const rawValues = mockPrisma.$queryRaw.mock.calls[0].slice(1);
    expect(rawValues).toContain('primary-owner-uuid');
    expect(rawValues).not.toContain(MOCK_USER_ID);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      slug: 'user-shared-char',
      name: 'User Shared Char',
      otherUsersWithData: 2,
      willRetain: false,
    });
  });

  it('reports willRetain=false when bot owner previews deleting a held (sentinel-owned) character', async () => {
    mockIsBotOwner.mockReturnValue(true);
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'p-held',
      name: 'Held Char',
      ownerId: SENTINEL_ID,
    });
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ personalityId: 'p-held', otherUsers: 3 }]);

    const { req, res } = createMockReqRes({}, { slug: 'held-char' });
    await getPreviewHandler()(req, res);

    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      slug: 'held-char',
      name: 'Held Char',
      otherUsersWithData: 3,
      willRetain: false,
    });
  });
});

describe('DELETE /api/user/personality/:slug', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getDeleteHandler = (
    cacheInvalidationService?: RouteDeps['cacheInvalidationService'],
    channelActivationInvalidation?: RouteDeps['channelActivationInvalidation'],
    aiQueue?: RouteDeps['aiQueue']
  ): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleDeletePersonality({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        cacheInvalidationService,
        channelActivationInvalidation,
        aiQueue,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
    mockEnsureOrphanSentinel.mockResolvedValue(SENTINEL_ID);
    mockUnlink.mockReset();
    mockMkdir.mockReset();
    mockGlob.mockReset();
    // Default: empty avatar directory
    mockGlob.mockReturnValue(createAsyncGenerator([]));
    mockMkdir.mockResolvedValue(undefined);
  });

  it('should return 404 when personality not found', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'nonexistent' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('should return 403 when user does not own personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-other',
      name: 'Not Mine',
      ownerId: 'other-user-uuid',
      _count: {
        conversationHistory: 0,
        memories: 0,
        channelSettings: 0,
        aliases: 0,
      },
    });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'not-mine' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.personality.delete).not.toHaveBeenCalled();
  });

  it('should delete owned personality successfully', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-owned',
      name: 'My Character',
      ownerId: MOCK_USER_ID,
      _count: {
        conversationHistory: 10,
        memories: 5,
        channelSettings: 2,
        aliases: 1,
      },
    });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'my-char' });

    await handler(req, res);

    expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
      where: { personalityId: 'personality-owned' },
    });
    expect(mockPrisma.personality.delete).toHaveBeenCalledWith({
      where: { id: 'personality-owned' },
    });
    expect(mockPrisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: expect.any(Number),
      maxWait: expect.any(Number),
    });
    const txOptions = mockPrisma.$transaction.mock.calls[0][1] as {
      timeout: number;
      maxWait: number;
    };
    expect(txOptions.timeout).toBeGreaterThanOrEqual(DELETION_TX_TIMEOUT_MS);
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('should return correct deletion counts', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-counts',
      name: 'Count Test',
      ownerId: MOCK_USER_ID,
      _count: {
        conversationHistory: 50,
        memories: 25,
        channelSettings: 3,
        aliases: 2,
      },
    });
    mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 10 });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'count-test' });

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        deletedSlug: 'count-test',
        deletedName: 'Count Test',
        retained: false,
        deletedCounts: {
          conversationHistory: 50,
          memories: 25,
          pendingMemories: 10,
          channelSettings: 3,
          aliases: 2,
        },
      })
    );
  });

  describe('shared character retention (re-home & close)', () => {
    it('re-homes a shared character to sentinel closed to new users, wipes caller data + owned channel activations, keeps avatars, and invalidates caches', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-shared',
        name: 'Shared Character',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 100,
          memories: 50,
          channelSettings: 5,
          aliases: 10,
        },
      });
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        { personalityId: 'personality-shared', otherUsers: 2 },
      ]);
      mockPrisma.persona.findMany.mockResolvedValue([{ id: 'persona-1' }, { id: 'persona-2' }]);
      mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });
      mockPrisma.conversationHistory.deleteMany.mockResolvedValue({ count: 4 });
      mockPrisma.memory.deleteMany.mockResolvedValue({ count: 3 });
      mockPrisma.personalityAlias.deleteMany.mockResolvedValue({ count: 2 });
      mockPrisma.channelSettings.findMany.mockResolvedValue([
        { channelId: 'ch-owned-1' },
        { channelId: 'ch-owned-2' },
      ]);

      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;
      const mockChannelActivationInvalidation = {
        invalidateChannel: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').ChannelActivationCacheInvalidationService;

      const handler = getDeleteHandler(
        mockCacheInvalidationService,
        mockChannelActivationInvalidation
      );
      const { req, res } = createMockReqRes({}, { slug: 'shared-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockEnsureOrphanSentinel).toHaveBeenCalledTimes(1);
      // Must NOT hard-delete the personality or unlink avatars
      expect(mockPrisma.personality.delete).not.toHaveBeenCalled();
      expect(mockGlob).not.toHaveBeenCalled();
      expect(mockUnlink).not.toHaveBeenCalled();
      // Must wipe caller's own persona-scoped & user-scoped data
      expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
        where: {
          personalityId: 'personality-shared',
          personaId: { in: ['persona-1', 'persona-2'] },
        },
      });
      expect(mockPrisma.conversationHistory.deleteMany).toHaveBeenCalledWith({
        where: {
          personalityId: 'personality-shared',
          personaId: { in: ['persona-1', 'persona-2'] },
        },
      });
      expect(mockPrisma.memory.deleteMany).toHaveBeenCalledWith({
        where: {
          personalityId: 'personality-shared',
          personaId: { in: ['persona-1', 'persona-2'] },
        },
      });
      expect(mockPrisma.memoryFact.deleteMany).toHaveBeenCalledWith({
        where: {
          personalityId: 'personality-shared',
          personaId: { in: ['persona-1', 'persona-2'] },
        },
      });
      expect(mockPrisma.personaPersonalityDigest.deleteMany).toHaveBeenCalledWith({
        where: {
          personalityId: 'personality-shared',
          personaId: { in: ['persona-1', 'persona-2'] },
        },
      });
      expect(mockPrisma.userPersonalityConfig.deleteMany).toHaveBeenCalledWith({
        where: { userId: MOCK_USER_ID, personalityId: 'personality-shared' },
      });
      expect(mockPrisma.userPersonaHistoryConfig.deleteMany).toHaveBeenCalledWith({
        where: { userId: MOCK_USER_ID, personalityId: 'personality-shared' },
      });
      expect(mockPrisma.personalityAlias.deleteMany).toHaveBeenCalledWith({
        where: { userId: MOCK_USER_ID, personalityId: 'personality-shared' },
      });
      expect(mockPrisma.personalityOwner.deleteMany).toHaveBeenCalledWith({
        where: { userId: MOCK_USER_ID, personalityId: 'personality-shared' },
      });
      // Must clear only former owner's own channel activations
      expect(mockPrisma.channelSettings.findMany).toHaveBeenCalledWith({
        where: { activatedPersonalityId: 'personality-shared', createdBy: MOCK_USER_ID },
        select: { channelId: true },
      });
      expect(mockPrisma.channelSettings.updateMany).toHaveBeenCalledWith({
        where: { activatedPersonalityId: 'personality-shared', createdBy: MOCK_USER_ID },
        data: { activatedPersonalityId: null },
      });
      // Must re-home to sentinel with no originalOwnerDiscordId and closedToNewUsers: true
      expect(mockPrisma.personality.update).toHaveBeenCalledWith({
        where: { id: 'personality-shared' },
        data: {
          ownerId: SENTINEL_ID,
          originalOwnerDiscordId: null,
          closedToNewUsers: true,
        },
      });
      // Both personality and channel-activation caches must be invalidated
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-shared'
      );
      expect(mockChannelActivationInvalidation.invalidateChannel).toHaveBeenCalledWith(
        'ch-owned-1'
      );
      expect(mockChannelActivationInvalidation.invalidateChannel).toHaveBeenCalledWith(
        'ch-owned-2'
      );
      // Counts reflect ONLY the caller's deleted rows, not whole personality _count
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        deletedSlug: 'shared-char',
        deletedName: 'Shared Character',
        retained: true,
        deletedCounts: {
          conversationHistory: 4,
          memories: 3,
          pendingMemories: 1,
          channelSettings: 2,
          aliases: 2,
        },
      });
    });

    it('succeeds when channelActivationInvalidation throws during shared-character retention', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-shared',
        name: 'Shared Character',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 10,
          memories: 5,
          channelSettings: 1,
          aliases: 0,
        },
      });
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        { personalityId: 'personality-shared', otherUsers: 1 },
      ]);
      mockPrisma.channelSettings.findMany.mockResolvedValue([{ channelId: 'ch-owned-1' }]);

      const mockChannelActivationInvalidation = {
        invalidateChannel: vi.fn().mockRejectedValue(new Error('redis down')),
      } as unknown as import('@tzurot/cache-invalidation').ChannelActivationCacheInvalidationService;

      const handler = getDeleteHandler(undefined, mockChannelActivationInvalidation);
      const { req, res } = createMockReqRes({}, { slug: 'shared-char' });

      await handler(req, res);

      expect(mockChannelActivationInvalidation.invalidateChannel).toHaveBeenCalledWith(
        'ch-owned-1'
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('hard-deletes a held (sentinel-owned) character when the bot owner deletes it and never bootstraps sentinel', async () => {
      mockIsBotOwner.mockReturnValue(true);
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-held',
        name: 'Held Character',
        ownerId: SENTINEL_ID,
        _count: {
          conversationHistory: 10,
          memories: 5,
          channelSettings: 1,
          aliases: 2,
        },
      });

      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'held-char' });

      await handler(req, res);

      expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
      expect(mockPrisma.personality.delete).toHaveBeenCalledWith({
        where: { id: 'personality-held' },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          retained: false,
        })
      );
    });

    it('hard-deletes another user shared character when the bot owner performs a moderation delete (never retains or bootstraps sentinel)', async () => {
      mockIsBotOwner.mockReturnValue(true);
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-user-shared',
        name: 'User Shared Character',
        ownerId: 'primary-owner-uuid',
        _count: {
          conversationHistory: 12,
          memories: 6,
          channelSettings: 2,
          aliases: 1,
        },
      });
      // Even if reach would have returned other users, bot-owner moderation delete skips retain
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        { personalityId: 'personality-user-shared', otherUsers: 4 },
      ]);

      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'user-shared-char' });

      await handler(req, res);

      expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
      expect(mockPrisma.personality.delete).toHaveBeenCalledWith({
        where: { id: 'personality-user-shared' },
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          retained: false,
        })
      );
    });
  });

  it('should validate response against Zod schema (contract validation)', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-schema',
      name: 'Schema Test',
      ownerId: MOCK_USER_ID,
      _count: {
        conversationHistory: 5,
        memories: 3,
        channelSettings: 1,
        aliases: 0,
      },
    });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'schema-test' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);

    // Extract the actual response and validate against schema
    const jsonCall = vi.mocked(res.json).mock.calls[0][0];
    const parseResult = DeletePersonalityResponseSchema.safeParse(jsonCall);
    expect(parseResult.success).toBe(true);
  });

  it('always deletes pending rows and reports the number the delete removed', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-no-pending',
      name: 'No Pending',
      ownerId: MOCK_USER_ID,
      _count: {
        conversationHistory: 5,
        memories: 3,
        channelSettings: 0,
        aliases: 0,
      },
    });
    // The response reports the count the delete itself returned.
    mockPrisma.pendingMemory.deleteMany.mockResolvedValue({ count: 1 });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'no-pending' });

    await handler(req, res);

    expect(mockPrisma.pendingMemory.deleteMany).toHaveBeenCalledWith({
      where: { personalityId: 'personality-no-pending' },
    });
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCounts: expect.objectContaining({ pendingMemories: 1 }),
      })
    );
    expect(mockPrisma.personality.delete).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('should allow bot owner to delete any personality', async () => {
    // Set up as bot owner
    mockIsBotOwner.mockReturnValue(true);

    // Personality owned by someone else
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-other-user',
      name: 'Other User Character',
      ownerId: 'other-user-uuid',
      _count: {
        conversationHistory: 10,
        memories: 5,
        channelSettings: 0,
        aliases: 0,
      },
    });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'other-user-char' });

    await handler(req, res);

    expect(mockIsBotOwner).toHaveBeenCalled();
    expect(mockPrisma.personality.delete).toHaveBeenCalledWith({
      where: { id: 'personality-other-user' },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('should deny co-owner (PersonalityOwner table, not primary ownerId) with 403 on DELETE', async () => {
    // Personality owned by different user
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-coowned',
      name: 'Co-owned Character',
      ownerId: 'other-user-uuid',
      _count: {
        conversationHistory: 0,
        memories: 0,
        channelSettings: 0,
        aliases: 0,
      },
    });
    // User has co-ownership entry in PersonalityOwner table
    mockPrisma.personalityOwner.findUnique.mockResolvedValue({
      userId: MOCK_USER_ID,
      personalityId: 'personality-coowned',
    });

    const handler = getDeleteHandler();
    const { req, res } = createMockReqRes({}, { slug: 'coowned-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(mockPrisma.personality.delete).not.toHaveBeenCalled();
    expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    expect(mockEnsureOrphanSentinel).not.toHaveBeenCalled();
  });

  describe('avatar cache deletion', () => {
    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-avatar-delete',
        name: 'Avatar Test',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 0,
          memories: 0,
          channelSettings: 0,
          aliases: 0,
        },
      });
    });

    it('should delete cached avatar files with valid slug', async () => {
      // Mock glob to return files for this slug (versioned and legacy) in subdirectory
      mockGlob.mockReturnValue(
        createAsyncGenerator([
          '/data/avatars/v/valid-slug-1705827727111.png',
          '/data/avatars/v/valid-slug.png',
          // Note: glob pattern is specific to slug's subdirectory, so other-slug won't appear
        ])
      );
      mockUnlink.mockResolvedValue(undefined);

      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'valid-slug' });

      await handler(req, res);

      // Should delete all versions for this slug (in subdirectory)
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/v/valid-slug-1705827727111.png');
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/v/valid-slug.png');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should silently handle ENOENT when avatar directory does not exist', async () => {
      const enoentError = new Error('Directory not found') as NodeJS.ErrnoException;
      enoentError.code = 'ENOENT';
      mockGlob.mockImplementation(() => {
        throw enoentError;
      });

      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'valid-slug' });

      await handler(req, res);

      // Should not fail - ENOENT is expected when directory doesn't exist
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should silently handle ENOENT during individual file deletion', async () => {
      // File listed but deleted between glob and unlink
      mockGlob.mockReturnValue(createAsyncGenerator(['/data/avatars/v/valid-slug.png']));
      const enoentError = new Error('File not found') as NodeJS.ErrnoException;
      enoentError.code = 'ENOENT';
      mockUnlink.mockRejectedValue(enoentError);

      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'valid-slug' });

      await handler(req, res);

      // Should not fail - ENOENT during unlink is silently ignored
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should skip avatar deletion for invalid slug format (path traversal protection)', async () => {
      // This tests the CWE-22 path traversal protection
      // Invalid slugs should not trigger glob at all
      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: '../../../etc/passwd' });

      await handler(req, res);

      // glob/unlink should NOT be called for invalid slug
      expect(mockGlob).not.toHaveBeenCalled();
      expect(mockUnlink).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should skip avatar deletion for slug with spaces', async () => {
      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'invalid slug' });

      await handler(req, res);

      // glob/unlink should NOT be called for slug with spaces
      expect(mockGlob).not.toHaveBeenCalled();
      expect(mockUnlink).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('cache invalidation', () => {
    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-cache-test',
        name: 'Cache Test',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 0,
          memories: 0,
          channelSettings: 0,
          aliases: 0,
        },
      });
      mockUnlink.mockResolvedValue(undefined);
    });

    it('should call cache invalidation service when provided', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getDeleteHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({}, { slug: 'cache-test' });

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache-test'
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should not fail when cache invalidation throws error', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockRejectedValue(new Error('Redis connection failed')),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getDeleteHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({}, { slug: 'cache-test' });

      await handler(req, res);

      // Should still succeed - cache invalidation failure is non-fatal
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should succeed without cache invalidation service', async () => {
      const handler = getDeleteHandler();
      const { req, res } = createMockReqRes({}, { slug: 'no-cache-service' });

      await handler(req, res);

      // Should succeed without cache service
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('voice cleanup enqueue', () => {
    const makeAiQueue = (add: ReturnType<typeof vi.fn>): NonNullable<RouteDeps['aiQueue']> =>
      ({ add }) as unknown as NonNullable<RouteDeps['aiQueue']>;

    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-voice',
        name: 'Voice Character',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 0,
          memories: 0,
          channelSettings: 0,
          aliases: 0,
        },
      });
    });

    it('enqueues the deleted slug when the character is hard-deleted', async () => {
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getDeleteHandler(undefined, undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({}, { slug: 'voice-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(add).toHaveBeenCalledTimes(1);
      expect(add.mock.calls[0]?.[1]).toMatchObject({ slugs: ['voice-char'] });
    });

    it('enqueues nothing when the shared character is retained', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-shared',
        name: 'Shared Character',
        ownerId: MOCK_USER_ID,
        _count: {
          conversationHistory: 1,
          memories: 1,
          channelSettings: 0,
          aliases: 0,
        },
      });
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        { personalityId: 'personality-shared', otherUsers: 2 },
      ]);
      mockPrisma.persona.findMany.mockResolvedValue([]);
      mockPrisma.channelSettings.findMany.mockResolvedValue([]);
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getDeleteHandler(undefined, undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({}, { slug: 'shared-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(add).not.toHaveBeenCalled();
    });

    it('keeps the response successful when the queue add rejects', async () => {
      const add = vi.fn().mockRejectedValue(new Error('queue unavailable'));
      const handler = getDeleteHandler(undefined, undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({}, { slug: 'voice-char' });

      await handler(req, res);

      expect(add).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
