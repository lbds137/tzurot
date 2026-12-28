/**
 * Tests for PUT /user/personality/:slug (update personality)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GetPersonalityResponseSchema } from '@tzurot/common-types/schemas/api/personality';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  createMockPrisma,
  createMockPersonality,
  createMockReqRes,
  setupStandardMocks,
  mockIsBotOwner,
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

vi.mock('../../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

vi.mock('../../../utils/imageProcessor.js', () => ({
  optimizeAvatar: vi.fn().mockResolvedValue({
    buffer: Buffer.from('test'),
    quality: 80,
    originalSizeKB: 100,
    processedSizeKB: 50,
    exceedsTarget: false,
  }),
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

import { handleUpdatePersonality } from './update.js';
import type { RouteDeps } from '../../routeDeps.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';
import {
  hashRosterBlurbCard,
  type RosterBlurbCard,
} from '@tzurot/common-types/utils/rosterBlurbCard';

describe('PUT /api/user/personality/:slug (update)', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getUpdateHandler = (
    cacheInvalidationService?: RouteDeps['cacheInvalidationService'],
    aiQueue?: RouteDeps['aiQueue']
  ): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleUpdatePersonality({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
        cacheInvalidationService,
        aiQueue,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
    mockUnlink.mockReset();
    mockMkdir.mockReset();
    mockGlob.mockReset();
    // Default: empty avatar directory
    mockGlob.mockReturnValue(createAsyncGenerator([]));
    mockMkdir.mockResolvedValue(undefined);
  });

  it('should return 404 when personality not found', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ name: 'Updated' }, { slug: 'nonexistent' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('should return 403 when user does not own personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-6',
      ownerId: 'other-user',
    });

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ name: 'Updated' }, { slug: 'not-mine' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('stamps card_source_hash from the row the write returned', async () => {
    // Not from the patch and not from the pre-update row: this route derives
    // `displayName` from `name` when the client omits it, so only the row that
    // actually landed carries the card the blurb will be generated from.
    const updated = createMockPersonality({
      id: '7e570000-0000-4000-8000-000000000007',
      name: 'Updated Name',
      slug: 'my-char',
      displayName: 'Updated Name',
      characterInfo: 'An archivist.',
    });
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000007',
      ownerId: MOCK_USER_ID,
    });
    mockPrisma.personality.update.mockResolvedValue(updated);

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ name: 'Updated Name' }, { slug: 'my-char' });

    await handler(req, res);

    expect(mockPrisma.$executeRaw.mock.calls[0]).toContain(
      hashRosterBlurbCard(updated as unknown as RosterBlurbCard)
    );
  });

  it('should update owned personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000007',
      ownerId: MOCK_USER_ID,
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000007',
        name: 'Updated Name',
        slug: 'my-char',
        displayName: 'Updated Display',
        isPublic: false,
        updatedAt: new Date('2024-01-03'),
      })
    );

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes(
      { name: 'Updated Name', displayName: 'Updated Display' },
      { slug: 'my-char' }
    );

    await handler(req, res);

    expect(mockPrisma.personality.update).toHaveBeenCalledWith({
      where: { id: '7e570000-0000-4000-8000-000000000007' },
      data: expect.objectContaining({
        name: 'Updated Name',
        displayName: 'Updated Display',
      }),
      select: expect.objectContaining({
        id: true,
        name: true,
        slug: true,
        displayName: true,
      }),
    });
    expect(res.status).toHaveBeenCalledWith(200);
    // Contract: GetPersonalityResponseSchema — the generated clients VALIDATE
    // this shape, so canEdit must be present (true is exact: the edit gate
    // already passed for this requester).
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        canEdit: true,
        personality: expect.objectContaining({
          name: 'Updated Name',
        }),
      })
    );
    // Parse the REAL response through the manifest's declared output schema —
    // the same validation the generated client performs in production. This
    // is the pin that would have caught the canEdit omission before it
    // shipped (clients started validating responses at the typed-client
    // cutover; handlers that drifted from their declared contract fail in
    // production, not in CI, without this).
    const sentBody = vi.mocked(res.json).mock.calls[0][0];
    expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
  });

  it('warns when a RENAME shadows a GLOBAL alias (probe runs on the updated values)', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000007',
      ownerId: MOCK_USER_ID,
      name: 'Old Name',
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000007',
        name: 'Lila',
        slug: 'my-char',
      })
    );
    mockPrisma.personalityAlias.findMany.mockResolvedValue([{ alias: 'lila' }]);

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ name: 'Lila' }, { slug: 'my-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    // Seam: the probe runs over the UPDATED name/slug, GLOBAL rows only.
    expect(mockPrisma.personalityAlias.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: null, alias: { in: ['Lila', 'my-char'], mode: 'insensitive' } },
      })
    );
    const sentBody = vi.mocked(res.json).mock.calls[0][0] as Record<string, unknown>;
    expect(sentBody.shadowedAliases).toEqual(['lila']);
    // The widened contract still validates.
    expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
  });

  it('skips the shadow probe when neither name nor slug changes', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000007',
      ownerId: MOCK_USER_ID,
      name: 'Same Name',
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000007',
        name: 'Same Name',
        slug: 'my-char',
      })
    );

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ displayName: 'Cosmetic' }, { slug: 'my-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockPrisma.personalityAlias.findMany).not.toHaveBeenCalled();
    const sentBody = vi.mocked(res.json).mock.calls[0][0] as Record<string, unknown>;
    expect('shadowedAliases' in sentBody).toBe(false);
  });

  it('forwards definitionPublic to the Prisma update payload', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000009',
      ownerId: MOCK_USER_ID,
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({ id: '7e570000-0000-4000-8000-000000000009', definitionPublic: true })
    );

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ definitionPublic: true }, { slug: 'my-char' });

    await handler(req, res);

    expect(mockPrisma.personality.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ definitionPublic: true }),
      })
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  describe('tags', () => {
    function stubExistingPersonality(): void {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-00000000000a',
        ownerId: MOCK_USER_ID,
        name: 'My Char',
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({ id: '7e570000-0000-4000-8000-00000000000a' })
      );
    }

    it('forwards a replayed tag ARRAY as an array (not through the string-field loop)', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ tags: ['fantasy', 'sci-fi'] }, { slug: 'my-char' });

      await handler(req, res);

      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tags: ['fantasy', 'sci-fi'] }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('normalizes the dashboard modal comma string into an array', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { tags: ' Fantasy , Sci Fi , fantasy ' },
        { slug: 'my-char' }
      );

      await handler(req, res);

      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ tags: ['fantasy', 'sci-fi'] }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('an empty tags string CLEARS the stored tags', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ tags: '' }, { slug: 'my-char' });

      await handler(req, res);

      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ tags: [] }) })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('an absent tags field leaves the stored tags untouched', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ personalityLikes: 'coffee' }, { slug: 'my-char' });

      await handler(req, res);

      const call = vi.mocked(mockPrisma.personality.update).mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect('tags' in call.data).toBe(false);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('absent card fields and isPublic are not written (import update semantics)', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        {
          name: 'N',
          slug: 'my-char',
          characterInfo: 'x',
          personalityTraits: 'y',
          isPublic: true,
        },
        { slug: 'my-char' }
      );

      await handler(req, res);

      const call = vi.mocked(mockPrisma.personality.update).mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect('personalityAge' in call.data).toBe(false);
      expect('personalityTone' in call.data).toBe(false);
      expect('customFields' in call.data).toBe(false);
      expect('tags' in call.data).toBe(false);
      expect('isPublic' in call.data).toBe(false);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('rejects an over-cap tag list with a 400 and never writes', async () => {
      stubExistingPersonality();
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`) },
        { slug: 'my-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });
  });

  it('should allow update via PersonalityOwner table', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: '7e570000-0000-4000-8000-000000000008',
      ownerId: 'other-user', // Not direct owner
    });
    // User has co-ownership entry in PersonalityOwner table
    mockPrisma.personalityOwner.findUnique.mockResolvedValue({
      userId: MOCK_USER_ID,
      personalityId: '7e570000-0000-4000-8000-000000000008',
    });
    mockPrisma.personality.update.mockResolvedValue(
      createMockPersonality({
        id: '7e570000-0000-4000-8000-000000000008',
        name: 'Updated',
        slug: 'shared-char',
        displayName: null,
        isPublic: false,
        updatedAt: new Date(),
      })
    );

    const handler = getUpdateHandler();
    const { req, res } = createMockReqRes({ name: 'Updated' }, { slug: 'shared-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    // Pin the full declared contract — co-ownership path emits the same shape.
    const sentBody = vi.mocked(res.json).mock.calls[0][0];
    expect(GetPersonalityResponseSchema.safeParse(sentBody).success).toBe(true);
  });

  describe('displayName preservation (regression tests)', () => {
    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: '7e570000-0000-4000-8000-000000000009',
        ownerId: MOCK_USER_ID,
        name: 'persephone', // Plain ASCII name
      });
    });

    it('should NOT modify displayName when only updating avatar', async () => {
      // This test verifies the fix for the bug where avatar-only updates
      // were overwriting Unicode displayNames with plain ASCII names
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000009',
          name: 'persephone',
          displayName: '𝑷𝒆𝒓𝒔𝒆𝒑𝒉𝒐𝒏𝒆', // Unicode displayName preserved
          slug: 'persephone',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { avatarData: 'data:image/png;base64,iVBORw0KGgo=' }, // Only avatar, no displayName
        { slug: 'persephone' }
      );

      await handler(req, res);

      // Verify that displayName was NOT included in the update
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.not.objectContaining({
            displayName: expect.any(String),
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should sync displayName when name is updated without explicit displayName', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000009',
          name: 'NewName',
          displayName: 'NewName',
          slug: 'persephone',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'NewName' }, // Only name, no displayName
        { slug: 'persephone' }
      );

      await handler(req, res);

      // When name is updated without displayName, displayName should sync to new name
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'NewName',
            displayName: 'NewName',
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should use explicit displayName when provided', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000009',
          name: 'persephone',
          displayName: 'Custom Display Name',
          slug: 'persephone',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { displayName: 'Custom Display Name' },
        { slug: 'persephone' }
      );

      await handler(req, res);

      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            displayName: 'Custom Display Name',
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should fall back to name when displayName is explicitly set to empty string', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: '7e570000-0000-4000-8000-000000000009',
          name: 'persephone',
          displayName: 'persephone',
          slug: 'persephone',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { displayName: '' }, // Explicitly empty
        { slug: 'persephone' }
      );

      await handler(req, res);

      // Empty displayName should fall back to existing name
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            displayName: 'persephone', // Falls back to personality.name
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('avatar cache deletion', () => {
    beforeEach(() => {
      // Standard setup: user exists, owns the personality
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-avatar',
        ownerId: MOCK_USER_ID,
        name: 'Test',
        avatarData: null,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-avatar',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test Display',
        })
      );
    });

    it('should delete cached avatar files when avatar is updated', async () => {
      // Mock glob to return files for this slug (versioned and legacy) in subdirectory
      mockGlob.mockReturnValue(
        createAsyncGenerator([
          '/data/avatars/t/test-char-1705827727111.png',
          '/data/avatars/t/test-char.png',
          // Note: glob pattern is specific to slug's subdirectory, so other-slug won't appear
        ])
      );
      mockUnlink.mockResolvedValue(undefined);

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      // Should delete all versions for this slug (in subdirectory)
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/t/test-char-1705827727111.png');
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/t/test-char.png');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('clearAvatar:true actually NULLs the stored avatar (avatarData:null is a no-op)', async () => {
      // Real-route seam test: the bot-client sends { clearAvatar: true } for
      // avatar clear. Proves it reaches prisma as avatarData:null — the bug the
      // mocked bot-client test could not catch (avatarData:null alone no-ops).
      mockGlob.mockReturnValue(createAsyncGenerator([]));
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ clearAvatar: true }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ avatarData: null }),
        })
      );
    });

    it('clearAvatar + a voice change in one request honors BOTH (no early-return drop)', async () => {
      mockGlob.mockReturnValue(createAsyncGenerator([]));
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { clearAvatar: true, voiceReferenceData: null },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ avatarData: null, voiceReferenceData: null }),
        })
      );
    });

    it('avatarData:null alone is a no-op — does NOT clear the stored avatar', async () => {
      // Pins the null-as-no-op contract (for toCharacterData-shaped payloads) that clearAvatar exists for.
      mockGlob.mockReturnValue(createAsyncGenerator([]));
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: null },
        { slug: 'test-char' }
      );

      await handler(req, res);

      const updateArg = mockPrisma.personality.update.mock.calls[0][0];
      expect(updateArg.data).not.toHaveProperty('avatarData');
    });

    it('should silently handle ENOENT when avatar directory does not exist', async () => {
      const enoentError = new Error('Directory not found') as NodeJS.ErrnoException;
      enoentError.code = 'ENOENT';
      mockGlob.mockImplementation(() => {
        throw enoentError;
      });

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'valid-slug' }
      );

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

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'valid-slug' }
      );

      await handler(req, res);

      // Should not fail - ENOENT during unlink is silently ignored
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should log warning for other filesystem errors but not fail', async () => {
      // Glob errors other than ENOENT should be logged but not fail the request
      const permError = new Error('Permission denied') as NodeJS.ErrnoException;
      permError.code = 'EACCES';
      mockGlob.mockImplementation(() => {
        throw permError;
      });

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'valid-slug' }
      );

      await handler(req, res);

      // Should still succeed - cache deletion failure is non-fatal
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should skip cache deletion for invalid slug format (path traversal protection)', async () => {
      // This tests the CWE-22 path traversal protection
      // Invalid slugs should not trigger glob at all
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-avatar',
        ownerId: MOCK_USER_ID,
        slug: '../../../etc/passwd', // Malicious slug
        avatarData: null,
      });

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated', avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: '../../../etc/passwd' }
      );

      await handler(req, res);

      // glob/unlink should NOT be called for invalid slug
      expect(mockGlob).not.toHaveBeenCalled();
      expect(mockUnlink).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('cache invalidation on personality update', () => {
    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-cache',
        ownerId: MOCK_USER_ID,
        name: 'Test',
        avatarData: null,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-cache',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test Display',
        })
      );
      mockUnlink.mockResolvedValue(undefined);
    });

    it('should call cache invalidation service when avatar is updated', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        { avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should not fail when cache invalidation throws error', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockRejectedValue(new Error('Cache service unavailable')),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        { avatarData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      // Should still succeed - cache invalidation failure is non-fatal
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should invalidate cache once without deleting disk avatars on characterInfo text edit', async () => {
      mockGlob.mockReturnValue(createAsyncGenerator(['/data/avatars/t/test-char.png']));
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        { characterInfo: 'Updated background info' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(mockUnlink).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should invalidate cache once on name edit', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({ name: 'Updated Name' }, { slug: 'test-char' });

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should invalidate cache once on voiceEnabled edit', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({ voiceEnabled: true }, { slug: 'test-char' });

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should invalidate cache exactly once on combined avatarData, voiceEnabled, and characterInfo edit', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        {
          avatarData: 'data:image/png;base64,iVBORw0KGgo=',
          voiceEnabled: true,
          characterInfo: 'Updated info',
        },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should delete old and new slug avatars once each and invalidate cache once on combined avatarData and slug edit', async () => {
      mockIsBotOwner.mockReturnValue(true);
      mockGlob
        .mockReturnValueOnce(createAsyncGenerator(['/data/avatars/o/old-slug.png']))
        .mockReturnValueOnce(createAsyncGenerator(['/data/avatars/n/new-slug.png']));
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-cache',
          ownerId: MOCK_USER_ID,
          name: 'Test',
          avatarData: null,
        })
        .mockResolvedValueOnce(null);
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-cache',
          name: 'Test',
          slug: 'new-slug',
          displayName: 'Test Display',
        })
      );

      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        {
          avatarData: 'data:image/png;base64,iVBORw0KGgo=',
          slug: 'new-slug',
        },
        { slug: 'old-slug' }
      );

      await handler(req, res);

      expect(mockGlob).toHaveBeenCalledTimes(2);
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/o/old-slug.png');
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/n/new-slug.png');
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-cache'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should not invalidate cache when update is rejected before DB write (403 non-admin slug update)', async () => {
      mockIsBotOwner.mockReturnValue(false);
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({ slug: 'new-slug' }, { slug: 'old-slug' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockCacheInvalidationService.invalidatePersonality).not.toHaveBeenCalled();
    });

    it('should not invalidate cache when update is rejected before DB write (400 validation error)', async () => {
      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes(
        { tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`) },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockCacheInvalidationService.invalidatePersonality).not.toHaveBeenCalled();
    });
  });

  describe('voice reference processing', () => {
    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-voice',
        ownerId: MOCK_USER_ID,
        name: 'Test',
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test',
        })
      );
    });

    it('should return error for invalid voice reference data URI', async () => {
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { voiceReferenceData: 'not-a-data-uri' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });

    it('should return error for unsupported voice reference MIME type', async () => {
      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { voiceReferenceData: 'data:image/png;base64,iVBORw0KGgo=' },
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });

    it('should clear voice reference when voiceReferenceData is null', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test',
          voiceReferenceType: null,
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ voiceReferenceData: null }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            voiceReferenceData: null,
            voiceReferenceType: null,
          }),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personality: expect.objectContaining({
            hasVoiceReference: false,
          }),
        })
      );
    });

    it('should not touch voice reference when voiceReferenceData is undefined', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Updated',
          slug: 'test-char',
          displayName: 'Updated',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated' }, // No voiceReferenceData field
        { slug: 'test-char' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.not.objectContaining({
            voiceReferenceData: expect.anything(),
            voiceReferenceType: expect.anything(),
          }),
        })
      );
    });

    it('should store valid voice reference on update', async () => {
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test',
          voiceReferenceType: 'audio/wav',
        })
      );

      const audioBytes = Buffer.from('fake-wav-audio');
      const base64 = audioBytes.toString('base64');
      const dataUri = `data:audio/wav;base64,${base64}`;

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ voiceReferenceData: dataUri }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            voiceReferenceData: new Uint8Array(audioBytes),
            voiceReferenceType: 'audio/wav',
          }),
        })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          personality: expect.objectContaining({
            hasVoiceReference: true,
          }),
        })
      );
    });
  });

  describe('slug update permissions (admin-only)', () => {
    beforeEach(() => {
      // Setup: user exists and owns the personality
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-slug-test',
        ownerId: MOCK_USER_ID,
        name: 'Test Character',
      });
    });

    it('should reject slug update from non-admin user', async () => {
      mockIsBotOwner.mockReturnValue(false);

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { slug: 'new-slug' }, // Attempting to change slug
        { slug: 'old-slug' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Only bot admins'),
        })
      );
      // Should NOT have called update
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });

    it('should allow slug update from bot admin', async () => {
      mockIsBotOwner.mockReturnValue(true);
      // No existing personality with new slug
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-slug-test',
          ownerId: MOCK_USER_ID,
          name: 'Test Character',
        })
        .mockResolvedValueOnce(null); // Uniqueness check

      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-slug-test',
          name: 'Test Character',
          slug: 'new-slug',
          displayName: 'Test Character',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ slug: 'new-slug' }, { slug: 'old-slug' });

      await handler(req, res);

      expect(mockPrisma.personality.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            slug: 'new-slug',
          }),
        })
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should invalidate cache when slug is updated', async () => {
      mockIsBotOwner.mockReturnValue(true);
      // Mock glob to return files for old slug (in 'o' subdirectory) and new slug (in 'n' subdirectory)
      // Since deleteAllAvatarVersions is called twice (once per slug), we need to mock multiple calls
      mockGlob
        .mockReturnValueOnce(
          createAsyncGenerator([
            '/data/avatars/o/old-slug-1705827727111.png',
            '/data/avatars/o/old-slug.png',
          ])
        )
        .mockReturnValueOnce(createAsyncGenerator(['/data/avatars/n/new-slug-1705827727222.png']));
      mockUnlink.mockResolvedValue(undefined);
      // No existing personality with new slug
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-slug-test',
          ownerId: MOCK_USER_ID,
          name: 'Test Character',
        })
        .mockResolvedValueOnce(null); // Uniqueness check

      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-slug-test',
          name: 'Test Character',
          slug: 'new-slug',
          displayName: 'Test Character',
        })
      );

      const mockCacheInvalidationService = {
        invalidatePersonality: vi.fn().mockResolvedValue(undefined),
      } as unknown as import('@tzurot/cache-invalidation').CacheInvalidationService;

      const handler = getUpdateHandler(mockCacheInvalidationService);
      const { req, res } = createMockReqRes({ slug: 'new-slug' }, { slug: 'old-slug' });

      await handler(req, res);

      // Should delete cached avatar for both old and new slugs (all versions, in subdirectories)
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/o/old-slug-1705827727111.png');
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/o/old-slug.png');
      expect(mockUnlink).toHaveBeenCalledWith('/data/avatars/n/new-slug-1705827727222.png');
      // Should invalidate personality cache
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledWith(
        'personality-slug-test'
      );
      expect(mockCacheInvalidationService.invalidatePersonality).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should reject invalid slug format', async () => {
      mockIsBotOwner.mockReturnValue(true);

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { slug: 'Invalid Slug With Spaces!' }, // Invalid format
        { slug: 'old-slug' }
      );

      await handler(req, res);

      // Zod catches the invalid format before the business rule validator
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('slug'),
        })
      );
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });

    it('should reject duplicate slug', async () => {
      mockIsBotOwner.mockReturnValue(true);
      // Existing personality with requested slug
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-slug-test',
          ownerId: MOCK_USER_ID,
          name: 'Test Character',
        })
        .mockResolvedValueOnce({ id: 'other-personality' }); // Another personality has this slug

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes({ slug: 'taken-slug' }, { slug: 'old-slug' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('already in use'),
        })
      );
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });

    it('should allow same slug value (no actual change)', async () => {
      // When slug in body equals current slug, no admin check needed
      mockIsBotOwner.mockReturnValue(false); // Not an admin
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-slug-test',
          name: 'Updated Name',
          slug: 'same-slug',
          displayName: 'Updated Name',
        })
      );

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { name: 'Updated Name', slug: 'same-slug' }, // Same slug as URL param
        { slug: 'same-slug' }
      );

      await handler(req, res);

      // Should succeed because slug isn't actually changing
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should reject reserved slug names', async () => {
      mockIsBotOwner.mockReturnValue(true);

      const handler = getUpdateHandler();
      const { req, res } = createMockReqRes(
        { slug: 'admin' }, // Reserved slug
        { slug: 'old-slug' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('reserved'),
        })
      );
      expect(mockPrisma.personality.update).not.toHaveBeenCalled();
    });
  });

  describe('voice cleanup enqueue', () => {
    const makeAiQueue = (add: ReturnType<typeof vi.fn>): NonNullable<RouteDeps['aiQueue']> =>
      ({ add }) as unknown as NonNullable<RouteDeps['aiQueue']>;

    /** Slugs that crossed to the queue, read from the one enqueued job. */
    function enqueuedSlugs(add: ReturnType<typeof vi.fn>): unknown {
      expect(add).toHaveBeenCalledTimes(1);
      return (add.mock.calls[0]?.[1] as { slugs: unknown }).slugs;
    }

    beforeEach(() => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-voice',
        ownerId: MOCK_USER_ID,
        name: 'Test',
        avatarData: null,
      });
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'test-char',
          displayName: 'Test Display',
        })
      );
    });

    it('enqueues the current slug when the voice sample is replaced', async () => {
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const dataUri = `data:audio/wav;base64,${Buffer.from('fake-wav-audio').toString('base64')}`;
      const { req, res } = createMockReqRes({ voiceReferenceData: dataUri }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(enqueuedSlugs(add)).toEqual(['test-char']);
    });

    it('enqueues the current slug when the voice sample is removed', async () => {
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({ voiceReferenceData: null }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(enqueuedSlugs(add)).toEqual(['test-char']);
    });

    it('enqueues only the old slug on a rename that leaves the voice alone', async () => {
      mockIsBotOwner.mockReturnValue(true);
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-voice',
          ownerId: MOCK_USER_ID,
          name: 'Test',
          avatarData: null,
        })
        .mockResolvedValueOnce(null);
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'new-slug',
          displayName: 'Test Display',
        })
      );
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({ slug: 'new-slug' }, { slug: 'old-slug' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(enqueuedSlugs(add)).toEqual(['old-slug']);
    });

    it('enqueues the old slug and the new slug when a rename also replaces the voice', async () => {
      mockIsBotOwner.mockReturnValue(true);
      mockPrisma.personality.findUnique
        .mockResolvedValueOnce({
          id: 'personality-voice',
          ownerId: MOCK_USER_ID,
          name: 'Test',
          avatarData: null,
        })
        .mockResolvedValueOnce(null);
      mockPrisma.personality.update.mockResolvedValue(
        createMockPersonality({
          id: 'personality-voice',
          name: 'Test',
          slug: 'new-slug',
          displayName: 'Test Display',
        })
      );
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const dataUri = `data:audio/wav;base64,${Buffer.from('fake-wav-audio').toString('base64')}`;
      const { req, res } = createMockReqRes(
        { slug: 'new-slug', voiceReferenceData: dataUri },
        { slug: 'old-slug' }
      );

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(enqueuedSlugs(add)).toEqual(['old-slug', 'new-slug']);
    });

    it('enqueues nothing for an unrelated edit', async () => {
      const add = vi.fn().mockResolvedValue({ id: 'job-1' });
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({ name: 'Updated' }, { slug: 'test-char' });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(add).not.toHaveBeenCalled();
    });

    it('keeps the response successful when the queue add rejects', async () => {
      const add = vi.fn().mockRejectedValue(new Error('queue unavailable'));
      const handler = getUpdateHandler(undefined, makeAiQueue(add));
      const { req, res } = createMockReqRes({ voiceReferenceData: null }, { slug: 'test-char' });

      await handler(req, res);

      expect(add).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
