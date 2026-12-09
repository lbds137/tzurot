/**
 * Tests for POST /user/personality (create new personality)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { CacheInvalidationService } from '@tzurot/cache-invalidation';
import {
  createMockPrisma,
  createMockPersonality,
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

vi.mock('@tzurot/common-types/utils/typeGuards', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/typeGuards')>(
    '@tzurot/common-types/utils/typeGuards'
  );
  return {
    ...actual,
    assertDefined: vi.fn((value: unknown, name: string) => {
      if (value === undefined || value === null) {
        throw new Error(`${name} must be defined`);
      }
    }),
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

import { handleCreatePersonality } from './create.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';
import {
  hashRosterBlurbCard,
  type RosterBlurbCard,
} from '@tzurot/common-types/utils/rosterBlurbCard';

describe('POST /api/user/personality (create)', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getCreateHandler = (): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleCreatePersonality({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
  });

  it('should reject missing name', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      slug: 'test-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should reject missing slug', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'Test Character',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should reject missing characterInfo', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'Test Character',
      slug: 'test-char',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should reject missing personalityTraits', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'Test Character',
      slug: 'test-char',
      characterInfo: 'Info',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should reject invalid slug format', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'Test Character',
      slug: 'Invalid Slug With Spaces!',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('should reject duplicate slug', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({ id: 'existing' });

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'Test Character',
      slug: 'existing-slug',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(409);
  });

  it('should create personality successfully', async () => {
    mockPrisma.personality.create.mockResolvedValue(
      createMockPersonality({
        characterInfo: 'A new character',
        personalityTraits: 'Friendly, kind',
      })
    );

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'A new character',
      personalityTraits: 'Friendly, kind',
    });

    await handler(req, res);

    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          name: 'New Character',
          slug: 'new-char',
          characterInfo: 'A new character',
          personalityTraits: 'Friendly, kind',
          ownerId: MOCK_USER_ID,
          isPublic: false,
          // Absent in the request → definition defaults to private.
          definitionPublic: false,
          // No voice reference provided → voice stays disabled (the false
          // branch of create.ts's voiceEnabled derivation).
          voiceEnabled: false,
          // Absent in the request → the column's empty-array default.
          tags: [],
        }),
        select: expect.objectContaining({
          id: true,
          name: true,
          slug: true,
        }),
      })
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        personality: expect.objectContaining({
          id: 'new-personality',
          slug: 'new-char',
        }),
      })
    );
  });

  it('normalizes a comma-separated tags string into the create data', async () => {
    mockPrisma.personality.create.mockResolvedValue(
      createMockPersonality({ tags: ['fantasy', 'sci-fi'] })
    );

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'A new character',
      personalityTraits: 'Friendly, kind',
      tags: 'Fantasy, Sci Fi, FANTASY',
    });

    await handler(req, res);

    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        // Lowercased, whitespace-hyphenated, and deduped by the input schema.
        data: expect.objectContaining({ tags: ['fantasy', 'sci-fi'] }),
      })
    );
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it('rejects a create whose tag list exceeds the per-character cap', async () => {
    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'A new character',
      personalityTraits: 'Friendly, kind',
      tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`),
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockPrisma.personality.create).not.toHaveBeenCalled();
  });

  it('stamps card_source_hash from the row the write returned', async () => {
    // The stamp is what makes staleness a pure SQL comparison later, so it has
    // to be the digest of the card that actually landed.
    const created = createMockPersonality({ characterInfo: 'An archivist.' });
    mockPrisma.personality.create.mockResolvedValue(created);

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'An archivist.',
      personalityTraits: 'traits',
    });

    await handler(req, res);

    expect(mockPrisma.$executeRaw.mock.calls[0]).toContain(
      hashRosterBlurbCard(created as unknown as RosterBlurbCard)
    );
  });

  it('warns (does not block) when the new name/slug shadows GLOBAL aliases', async () => {
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());
    // A global alias row equal to the new character's name exists.
    mockPrisma.personalityAlias.findMany.mockResolvedValue([{ alias: 'New Character' }]);

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'info',
      personalityTraits: 'traits',
    });

    await handler(req, res);

    // Creation stands — warn-don't-block.
    expect(res.status).toHaveBeenCalledWith(201);
    // Seam: the probe targets GLOBAL rows only (personal aliases are other
    // users' private data) over the new name AND slug, case-insensitively.
    expect(mockPrisma.personalityAlias.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: null,
          alias: { in: ['New Character', 'new-char'], mode: 'insensitive' },
        },
      })
    );
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ shadowedAliases: ['New Character'] })
    );
  });

  it('omits shadowedAliases entirely when nothing is shadowed', async () => {
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'info',
      personalityTraits: 'traits',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(201);
    const payload = (res.json as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect('shadowedAliases' in payload).toBe(false);
  });

  it('does not create a personality_default_configs row on personality create', async () => {
    // New personalities cascade to the current global default at request time
    // via PersonalityService.loadPersonality. Auto-pinning was removed after
    // it fossilized personalities against stale global defaults. Shapes
    // imports still pin deliberately via their own upsert (ShapesImportHelpers.ts)
    // — that path is unaffected by this change.
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(mockPrisma.personalityDefaultConfig.create).not.toHaveBeenCalled();
  });

  it('should set default system prompt if available', async () => {
    mockPrisma.systemPrompt.findFirst.mockResolvedValue({
      id: 'default-system-prompt',
    });
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(mockPrisma.systemPrompt.findFirst).toHaveBeenCalledWith({
      where: { isDefault: true },
      select: { id: true },
    });
    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          systemPromptId: 'default-system-prompt',
        }),
      })
    );
  });

  it('should set systemPromptId to null when no default system prompt exists', async () => {
    mockPrisma.systemPrompt.findFirst.mockResolvedValue(null);
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          systemPromptId: null,
        }),
      })
    );
  });

  it('should save errorMessage when provided', async () => {
    mockPrisma.personality.create.mockResolvedValue(
      createMockPersonality({ errorMessage: 'Custom error message for this character' })
    );

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
      errorMessage: 'Custom error message for this character',
    });

    await handler(req, res);

    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorMessage: 'Custom error message for this character',
        }),
      })
    );
  });

  it('should set errorMessage to null when not provided', async () => {
    mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

    const handler = getCreateHandler();
    const { req, res } = createMockReqRes({
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'Info',
      personalityTraits: 'Traits',
    });

    await handler(req, res);

    expect(mockPrisma.personality.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorMessage: null,
        }),
      })
    );
  });

  describe('avatar processing edge cases', () => {
    it('should warn when avatar exceeds target size after optimization', async () => {
      // Import the mock to override it for this test
      const { optimizeAvatar } = await import('../../../utils/imageProcessor.js');
      const mockOptimizeAvatar = vi.mocked(optimizeAvatar);
      mockOptimizeAvatar.mockResolvedValueOnce({
        buffer: Buffer.from('test'),
        quality: 10, // Low quality still produced large file
        originalSizeKB: 500,
        processedSizeKB: 150, // Still exceeds 100KB target
        exceedsTarget: true,
      });
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality());

      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({
        name: 'Big Avatar Character',
        slug: 'big-avatar',
        characterInfo: 'Info',
        personalityTraits: 'Traits',
        avatarData: 'data:image/png;base64,iVBORw0KGgo=',
      });

      await handler(req, res);

      // Should still succeed - exceeding target is just a warning
      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockPrisma.personality.create).toHaveBeenCalled();
    });

    it('should return error when avatar processing fails', async () => {
      const { optimizeAvatar } = await import('../../../utils/imageProcessor.js');
      const mockOptimizeAvatar = vi.mocked(optimizeAvatar);
      mockOptimizeAvatar.mockRejectedValueOnce(new Error('Invalid image format'));

      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({
        name: 'Bad Avatar Character',
        slug: 'bad-avatar',
        characterInfo: 'Info',
        personalityTraits: 'Traits',
        avatarData: 'data:image/png;base64,invalid-data',
      });

      await handler(req, res);

      // PROCESSING_ERROR returns 500, not 422
      expect(res.status).toHaveBeenCalledWith(500);
      expect(mockPrisma.personality.create).not.toHaveBeenCalled();
    });
  });

  describe('voice reference processing', () => {
    it('should return error for invalid voice reference data URI', async () => {
      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({
        name: 'Voice Char',
        slug: 'voice-char',
        characterInfo: 'Info',
        personalityTraits: 'Traits',
        voiceReferenceData: 'not-a-data-uri',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.create).not.toHaveBeenCalled();
    });

    it('should return error for unsupported voice reference MIME type', async () => {
      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({
        name: 'Voice Char',
        slug: 'voice-char',
        characterInfo: 'Info',
        personalityTraits: 'Traits',
        voiceReferenceData: 'data:image/png;base64,iVBORw0KGgo=',
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.personality.create).not.toHaveBeenCalled();
    });

    it('should store valid voice reference and return hasVoiceReference true', async () => {
      mockPrisma.personality.create.mockResolvedValue(
        createMockPersonality({ voiceReferenceType: 'audio/wav' })
      );

      const audioBytes = Buffer.from('fake-wav-audio');
      const base64 = audioBytes.toString('base64');
      const dataUri = `data:audio/wav;base64,${base64}`;

      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({
        name: 'Voice Char',
        slug: 'voice-char',
        characterInfo: 'Info',
        personalityTraits: 'Traits',
        voiceReferenceData: dataUri,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockPrisma.personality.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            voiceReferenceData: new Uint8Array(audioBytes),
            voiceReferenceType: 'audio/wav',
            // Providing a voice reference at creation auto-enables voice,
            // matching the /character voice set upload path.
            voiceEnabled: true,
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

  describe('cache invalidation on create', () => {
    const validBody = {
      name: 'New Character',
      slug: 'new-char',
      characterInfo: 'A new character',
      personalityTraits: 'Friendly, kind',
    };

    /** Handler with a cache-invalidation stub merged over the standard resolvers. */
    const buildHandler = (
      invalidateAll: ReturnType<typeof vi.fn>
    ): ReturnType<typeof asRouteHandler> =>
      asRouteHandler(
        handleCreatePersonality({
          ...stubRouteResolvers(),
          prisma: mockPrisma as unknown as PrismaClient,
          cacheInvalidationService: {
            invalidateAll,
          } as unknown as CacheInvalidationService,
        })
      );

    it('invalidates the cache once when a public personality is created', async () => {
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality({ isPublic: true }));
      const invalidateAll = vi.fn().mockResolvedValue(undefined);
      const handler = buildHandler(invalidateAll);
      const { req, res } = createMockReqRes({ ...validBody, isPublic: true });

      await handler(req, res);

      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('invalidates the cache once when a private personality is created', async () => {
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality({ isPublic: false }));
      const invalidateAll = vi.fn().mockResolvedValue(undefined);
      const handler = buildHandler(invalidateAll);
      const { req, res } = createMockReqRes({ ...validBody, isPublic: false });

      await handler(req, res);

      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('still returns 201 when invalidateAll rejects', async () => {
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality({ isPublic: true }));
      const invalidateAll = vi.fn().mockRejectedValue(new Error('redis down'));
      const handler = buildHandler(invalidateAll);
      const { req, res } = createMockReqRes({ ...validBody, isPublic: true });

      await handler(req, res);

      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('still returns 201 when no cache invalidation service is wired', async () => {
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality({ isPublic: true }));
      const handler = getCreateHandler();
      const { req, res } = createMockReqRes({ ...validBody, isPublic: true });

      // A throw here rejects the await and fails the test.
      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('invalidates when isPublic is omitted (defaults to private)', async () => {
      mockPrisma.personality.create.mockResolvedValue(createMockPersonality({ isPublic: false }));
      const invalidateAll = vi.fn().mockResolvedValue(undefined);
      const handler = buildHandler(invalidateAll);
      const { req, res } = createMockReqRes(validBody);

      await handler(req, res);

      expect(invalidateAll).toHaveBeenCalledTimes(1);
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });
});
