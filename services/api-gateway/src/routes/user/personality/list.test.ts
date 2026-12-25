/**
 * Tests for GET /user/personality (list all personalities)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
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
  const isBotOwner = (...args: unknown[]) => (mockFn as (...args: unknown[]) => boolean)(...args);
  return {
    ...actual,
    isBotOwner,
  };
});

vi.mock('@tzurot/common-types/utils/permissions', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/permissions')>(
    '@tzurot/common-types/utils/permissions'
  );
  const { mockIsBotOwner: mockFn } = await import('./test-utils.js');
  const isBotOwner = (...args: unknown[]) => (mockFn as (...args: unknown[]) => boolean)(...args);
  const computePersonalityPermissions = (
    ownerId: string,
    requestingUserId: string | null,
    discordUserId: string
  ) => {
    const isCreator = requestingUserId !== null && ownerId === requestingUserId;
    const isAdmin = isBotOwner(discordUserId);
    return {
      canEdit: isCreator || isAdmin,
      canDelete: isCreator || isAdmin,
    };
  };
  return {
    ...actual,
    computePersonalityPermissions,
  };
});

vi.mock('../../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

import { handleListPersonalities } from './list.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';

describe('GET /api/user/personality (list)', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getListHandler = (): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleListPersonalities({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
  });

  it('should return public personalities', async () => {
    const publicPersonality = {
      id: 'personality-1',
      name: 'Public Character',
      displayName: 'Public',
      slug: 'public-character',
      ownerId: 'other-user',
      isPublic: true,
      owner: { discordId: 'other-discord-id' },
    };
    mockPrisma.personality.findMany
      .mockResolvedValueOnce([publicPersonality])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const handler = getListHandler();
    const { req, res } = createMockReqRes();

    await handler(req, res);

    expect(mockPrisma.personality.findMany).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { isPublic: true, closedToNewUsers: false },
      })
    );
    expect(mockPrisma.personality.findMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: {
          isPublic: true,
          closedToNewUsers: true,
          OR: [
            { ownerId: MOCK_USER_ID },
            { owners: { some: { userId: MOCK_USER_ID } } },
            { memories: { some: { persona: { ownerId: MOCK_USER_ID } } } },
            { conversationHistory: { some: { persona: { ownerId: MOCK_USER_ID } } } },
            { memoryFacts: { some: { persona: { ownerId: MOCK_USER_ID } } } },
          ],
        },
      })
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalities: [
          expect.objectContaining({
            id: 'personality-1',
            slug: 'public-character',
            isOwned: false,
            isPublic: true,
            permissions: { canEdit: false, canDelete: false }, // User doesn't own
          }),
        ],
      })
    );
  });

  it('deduplicates and sorts open public, closed public with data, and private owned alphabetically by name', async () => {
    const openChar = {
      id: 'p-z',
      name: 'Zara',
      displayName: 'Zara',
      slug: 'zara',
      ownerId: 'other-user',
      isPublic: true,
      tags: [],
      owner: { discordId: 'other-discord-id' },
    };
    const closedChar = {
      id: 'p-a',
      name: 'Aria',
      displayName: 'Aria',
      slug: 'aria',
      ownerId: 'sentinel-user',
      isPublic: true,
      tags: [],
      owner: { discordId: 'sentinel-discord-id' },
    };
    const privateChar = {
      id: 'p-m',
      name: 'Mina',
      displayName: 'Mina',
      slug: 'mina',
      ownerId: MOCK_USER_ID,
      isPublic: false,
      tags: [],
      owner: { discordId: 'discord-123456789' },
    };
    mockPrisma.personality.findMany
      .mockResolvedValueOnce([openChar])
      .mockResolvedValueOnce([closedChar, openChar]) // duplicate id should dedupe
      .mockResolvedValueOnce([privateChar]);

    const handler = getListHandler();
    const { req, res } = createMockReqRes();

    await handler(req, res);

    const payload = vi.mocked(res.json).mock.calls[0][0] as {
      personalities: { id: string; name: string }[];
    };
    expect(payload.personalities.map(p => p.name)).toEqual(['Aria', 'Mina', 'Zara']);
  });

  it('should return owned personalities with isOwned=true', async () => {
    const ownedPersonality = {
      id: 'personality-2',
      name: 'My Character',
      displayName: 'Mine',
      slug: 'my-character',
      ownerId: MOCK_USER_ID,
      isPublic: false,
      owner: { discordId: 'discord-123456789' },
    };
    mockPrisma.personality.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([ownedPersonality]);

    const handler = getListHandler();
    const { req, res } = createMockReqRes();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalities: [
          expect.objectContaining({
            id: 'personality-2',
            slug: 'my-character',
            isOwned: true,
            isPublic: false,
            permissions: { canEdit: true, canDelete: true }, // User owns
          }),
        ],
      })
    );
  });

  it('carries tags through to each summary row', async () => {
    mockPrisma.personality.findMany
      .mockResolvedValueOnce([
        {
          id: 'personality-3',
          name: 'Tagged Character',
          displayName: 'Tagged',
          slug: 'tagged-character',
          ownerId: 'other-user',
          isPublic: true,
          tags: ['fantasy', 'sci-fi'],
          owner: { discordId: 'other-discord-id' },
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const handler = getListHandler();
    const { req, res } = createMockReqRes();

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalities: [expect.objectContaining({ tags: ['fantasy', 'sci-fi'] })],
      })
    );
  });

  it('should handle user not found', async () => {
    mockPrisma.user.findFirst.mockResolvedValue(null);
    mockPrisma.personality.findMany.mockResolvedValue([]);

    const handler = getListHandler();
    const { req, res } = createMockReqRes();

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personalities: [],
      })
    );
  });

  describe('admin (bot owner) flow', () => {
    beforeEach(() => {
      // Set up as bot owner
      mockIsBotOwner.mockReturnValue(true);
    });

    it('should return all personalities for bot owner', async () => {
      const allPersonalities = [
        {
          id: 'personality-1',
          name: 'Public Character',
          displayName: 'Public',
          slug: 'public-char',
          ownerId: 'other-user',
          isPublic: true,
          owner: { discordId: '111111111111111111' },
        },
        {
          id: 'personality-2',
          name: 'Private Character',
          displayName: 'Private',
          slug: 'private-char',
          ownerId: 'another-user',
          isPublic: false,
          owner: { discordId: '222222222222222222' },
        },
        {
          id: 'personality-3',
          name: 'Admin Character',
          displayName: 'Admin',
          slug: 'admin-char',
          ownerId: MOCK_USER_ID, // Owned by bot owner
          isPublic: false,
          owner: { discordId: 'test-user-id' },
        },
      ];
      mockPrisma.personality.findMany.mockResolvedValueOnce(allPersonalities);

      const handler = getListHandler();
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personalities: expect.arrayContaining([
            expect.objectContaining({
              id: 'personality-1',
              slug: 'public-char',
              isOwned: false, // Truthful: not created by bot owner
              isPublic: true,
              permissions: { canEdit: true, canDelete: true }, // But bot owner can edit
            }),
            expect.objectContaining({
              id: 'personality-2',
              slug: 'private-char',
              isOwned: false, // Truthful: not created by bot owner
              isPublic: false,
              permissions: { canEdit: true, canDelete: true }, // But bot owner can edit
            }),
            expect.objectContaining({
              id: 'personality-3',
              slug: 'admin-char',
              isOwned: true, // Truthful: created by bot owner
              isPublic: false,
              permissions: { canEdit: true, canDelete: true },
            }),
          ]),
        })
      );
    });

    it('should include owner Discord ID in admin response', async () => {
      const personalityWithOwner = {
        id: 'personality-with-owner',
        name: 'Owned Character',
        displayName: 'Owned',
        slug: 'owned-char',
        ownerId: 'some-uuid',
        isPublic: false,
        owner: { discordId: '333333333333333333' },
      };
      mockPrisma.personality.findMany.mockResolvedValueOnce([personalityWithOwner]);

      const handler = getListHandler();
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personalities: [
            expect.objectContaining({
              ownerDiscordId: '333333333333333333',
            }),
          ],
        })
      );
    });

    it('returns closed characters (closedToNewUsers: true) for bot owner via unfiltered admin query', async () => {
      const closedHeldCharacter = {
        id: 'personality-closed-held',
        name: 'Closed Held Character',
        displayName: 'Closed Held',
        slug: 'closed-held-char',
        ownerId: 'sentinel-user-id',
        isPublic: true,
        closedToNewUsers: true,
        tags: [],
        owner: { discordId: 'orphaned-characters' },
      };
      mockPrisma.personality.findMany.mockResolvedValueOnce([closedHeldCharacter]);

      const handler = getListHandler();
      const { req, res } = createMockReqRes();

      await handler(req, res);

      // fetchAdminPersonalities omits `where` so closed characters are never excluded
      expect(mockPrisma.personality.findMany).toHaveBeenCalledTimes(1);
      const findManyArg = mockPrisma.personality.findMany.mock.calls[0][0] as Record<
        string,
        unknown
      >;
      expect(findManyArg).not.toHaveProperty('where');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        personalities: [
          expect.objectContaining({
            id: 'personality-closed-held',
            slug: 'closed-held-char',
            isOwned: false,
            permissions: { canEdit: true, canDelete: true },
          }),
        ],
      });
    });

    it('should return ownerDiscordId for personalities with owner', async () => {
      const personalityWithOwner = {
        id: 'personality-with-owner',
        name: 'Owned Character',
        displayName: 'Owned',
        slug: 'owned-char',
        ownerId: 'owner-user-id',
        isPublic: true,
        owner: { discordId: 'owner-discord-id' },
      };
      mockPrisma.personality.findMany.mockResolvedValueOnce([personalityWithOwner]);

      const handler = getListHandler();
      const { req, res } = createMockReqRes();

      await handler(req, res);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personalities: [
            expect.objectContaining({
              ownerId: 'owner-user-id',
              ownerDiscordId: 'owner-discord-id',
            }),
          ],
        })
      );
    });
  });
});
