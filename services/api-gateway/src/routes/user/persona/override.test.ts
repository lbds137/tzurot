/**
 * Tests for persona override routes
 * - GET /override - List persona overrides
 * - GET /override/:personalitySlug - Get personality info for override
 * - PUT /override/:personalitySlug - Set persona override
 * - DELETE /override/:personalitySlug - Clear persona override
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { API_ERROR_SUBCODE } from '@tzurot/common-types/constants/error';
import { stubRouteResolvers } from '../../../test/shared-route-test-utils.js';
import {
  createMockPrisma,
  createMockReqRes,
  mockUser,
  MOCK_USER_ID,
  MOCK_PERSONA_ID,
  MOCK_PERSONA_ID_2,
  MOCK_PERSONALITY_ID,
  NONEXISTENT_UUID,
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

// Uses the shared mock at `src/services/__mocks__/AuthMiddleware.ts`
// (auto-discovered by vitest). Passes `getOrCreateUserService` through to
// the real implementation and stubs `requireUserAuth` / `requireProvisionedUser`
// as passthrough middleware.
vi.mock('../../../services/AuthMiddleware.js');

vi.mock('../../../utils/asyncHandler.js', () => ({
  asyncHandler: vi.fn(fn => fn),
}));

import {
  handleListPersonaOverrides,
  handleGetPersonaOverride,
  handleSetPersonaOverride,
  handleClearPersonaOverride,
  handleCreatePersonaOverride,
} from './override.js';

describe('persona override routes', () => {
  const mockPrisma = createMockPrisma();

  /** The id `createMockReqRes` (via `createProvisionedMockReqRes`) stamps as `req.userId`. */
  const DISCORD_ID = 'discord-user-123';

  /**
   * Stand-in for the broadcast half of the invalidation. `RouteDeps` types this
   * as the real `PersonaCacheInvalidationService`, so the cast keeps the seam
   * asserted without constructing a Redis-backed service.
   */
  function createPersonaCacheInvalidation(): { invalidateUserPersona: ReturnType<typeof vi.fn> } {
    return { invalidateUserPersona: vi.fn().mockResolvedValue(undefined) };
  }

  function buildDeps(
    personaCacheInvalidation?: ReturnType<typeof createPersonaCacheInvalidation>
  ): Parameters<typeof handleSetPersonaOverride>[0] {
    return {
      ...stubRouteResolvers(),
      prisma: mockPrisma as unknown as PrismaClient,
      personaCacheInvalidation: personaCacheInvalidation as unknown as Parameters<
        typeof handleSetPersonaOverride
      >[0]['personaCacheInvalidation'],
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.user.findFirst.mockResolvedValue(mockUser);
  });

  describe('GET /api/user/persona/override', () => {
    it('should return list of persona overrides', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([
        {
          personalityId: MOCK_PERSONALITY_ID,
          personaId: MOCK_PERSONA_ID,
          personality: { slug: 'test-char', name: 'Test', displayName: 'Test Character' },
          persona: { name: 'My Persona' },
        },
      ]);

      const handler = handleListPersonaOverrides({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes();
      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith({
        overrides: [
          {
            personalityId: MOCK_PERSONALITY_ID,
            personalitySlug: 'test-char',
            personalityName: 'Test Character',
            personaId: MOCK_PERSONA_ID,
            personaName: 'My Persona',
          },
        ],
      });
    });

    it('should return empty array when no overrides exist', async () => {
      mockPrisma.userPersonalityConfig.findMany.mockResolvedValue([]);

      const handler = handleListPersonaOverrides({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes();
      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith({ overrides: [] });
    });
  });

  describe('GET /api/user/persona/override/:personalitySlug', () => {
    it('should return personality info for override modal', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });

      const handler = handleGetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith({
        personality: {
          id: MOCK_PERSONALITY_ID,
          name: 'Lilith',
          displayName: 'Lilith the Succubus',
        },
      });
    });

    it('should return 404 for non-existent personality', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleGetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'nonexistent' });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns 404 for a private personality the caller cannot view, leaking no name', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'SecretLilith',
        displayName: 'Secret Lilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
      });
      // No co-ownership row either — the caller has no visibility path.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = handleGetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      // Seam: the gate loads the personality by slug with the visibility select.
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { slug: 'lilith' },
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
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(vi.mocked(res.json).mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretLilith');
    });
  });

  describe('PUT /api/user/persona/override/:personalitySlug', () => {
    it('should set persona override for personality', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Work Persona',
        preferredName: 'Worker',
      });
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});

      const handler = handleSetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(
        { personaId: MOCK_PERSONA_ID_2 },
        { personalitySlug: 'lilith' }
      );
      await handler(req, res, vi.fn());

      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            // Verify deterministic UUID is generated (v5 format check)
            id: expect.stringMatching(
              /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
            ),
            userId: MOCK_USER_ID,
            personalityId: MOCK_PERSONALITY_ID,
            personaId: MOCK_PERSONA_ID_2,
          }),
        })
      );
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        personality: {
          id: MOCK_PERSONALITY_ID,
          name: 'Lilith',
          displayName: 'Lilith the Succubus',
        },
        persona: {
          id: MOCK_PERSONA_ID_2,
          name: 'Work Persona',
          preferredName: 'Worker',
        },
      });
    });

    it('should return 404 for non-existent persona', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue(null);

      const handler = handleSetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(
        { personaId: NONEXISTENT_UUID },
        { personalitySlug: 'lilith' }
      );
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 for non-existent personality', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue({ id: MOCK_PERSONA_ID, name: 'Test' });
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleSetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(
        { personaId: MOCK_PERSONA_ID },
        { personalitySlug: 'nonexistent' }
      );
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns 404 for a private personality the caller cannot view, writing nothing and leaking no name', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Work Persona',
        preferredName: 'Worker',
      });
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'SecretLilith',
        displayName: 'Secret Lilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
      });
      // No co-ownership row either — the caller has no visibility path.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = handleSetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(
        { personaId: MOCK_PERSONA_ID_2 },
        { personalitySlug: 'lilith' }
      );
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // No override write against the personality the caller cannot view.
      expect(mockPrisma.userPersonalityConfig.upsert).not.toHaveBeenCalled();
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(vi.mocked(res.json).mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretLilith');
    });

    it('should reject missing personaId', async () => {
      const handler = handleSetPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('DELETE /api/user/persona/override/:personalitySlug', () => {
    it('clears the persona slice and issues the atomic all-null prune', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        personaId: MOCK_PERSONA_ID_2,
        llmConfigId: null,
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      });
      mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 1 });

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { personaId: null } })
      );
      // The prune is a single deleteMany whose WHERE carries the empty-slice
      // predicate — whether the row survives is decided by the DB, atomically.
      expect(mockPrisma.userPersonalityConfig.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'config-1', personaId: null }),
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          personality: {
            id: MOCK_PERSONALITY_ID,
            name: 'Lilith',
            displayName: 'Lilith the Succubus',
          },
          hadOverride: true,
        })
      );
    });

    it('clears the persona slice; the prune predicate leaves non-empty rows alone', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: null,
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        personaId: null,
        llmConfigId: 'some-llm-config',
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      });
      mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
      // The WHERE won't match this row (llmConfigId still set) — the DB keeps it.
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 0 });

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'config-1' },
          data: { personaId: null },
        })
      );
      // The guarded predicate must be present — that's what keeps the row.
      expect(mockPrisma.userPersonalityConfig.deleteMany).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: 'config-1', llmConfigId: null }),
      });
      expect(mockPrisma.userPersonalityConfig.delete).not.toHaveBeenCalled();
    });

    it('should return 404 for non-existent personality', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'nonexistent' });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('clears a held override row even when the personality is private to a non-owner', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'SecretLilith',
        displayName: 'Secret Lilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
      });
      // The caller HOLDS a row for this personality — held rows are always
      // clearable, regardless of the personality's current visibility.
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        personaId: MOCK_PERSONA_ID_2,
        llmConfigId: null,
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      });
      mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 1 });
      // No co-ownership row — the caller has no visibility path at all.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      // Seam: with a row in hand the visibility gate is never reached —
      // `personalityOwner.findUnique` is the gate's co-ownership probe.
      expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockPrisma.userPersonalityConfig.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { personaId: null } })
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          personality: {
            id: MOCK_PERSONALITY_ID,
            name: 'SecretLilith',
            displayName: 'Secret Lilith',
          },
          hadOverride: true,
        })
      );
    });

    it('returns 404 for a private personality the caller cannot view when no row exists, leaking no name', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'SecretLilith',
        displayName: 'Secret Lilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
      });
      // The caller holds NO row — the hadOverride:false response carries
      // personality data, so the no-row path is visibility-gated.
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);
      // No co-ownership row either — the caller has no visibility path.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // Nothing of the caller's is written when the gate 404s.
      expect(mockPrisma.userPersonalityConfig.update).not.toHaveBeenCalled();
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(vi.mocked(res.json).mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretLilith');
    });

    it('should succeed even if no override exists', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);

      const handler = handleClearPersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          personality: {
            id: MOCK_PERSONALITY_ID,
            name: 'Lilith',
            displayName: 'Lilith',
          },
          hadOverride: false,
        })
      );
    });
  });

  describe('POST /api/user/persona/override/by-id/:personalityId', () => {
    const validBody = {
      name: 'Override Persona',
      content: 'Persona content for testing.',
      preferredName: 'Pref',
      description: 'A test description',
      pronouns: 'they/them',
    };

    it('should create a persona AND set it as override in a single transaction', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.persona.create.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Override Persona',
        preferredName: 'Pref',
        description: 'A test description',
        content: 'Persona content for testing.',
        pronouns: 'they/them',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});

      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: MOCK_PERSONALITY_ID });
      await handler(req, res, vi.fn());

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.persona.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: 'Override Persona',
            content: 'Persona content for testing.',
            preferredName: 'Pref',
            description: 'A test description',
            pronouns: 'they/them',
            ownerId: MOCK_USER_ID,
          }),
        })
      );
      expect(mockPrisma.userPersonalityConfig.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            userId_personalityId: { userId: MOCK_USER_ID, personalityId: MOCK_PERSONALITY_ID },
          },
          create: expect.objectContaining({
            userId: MOCK_USER_ID,
            personalityId: MOCK_PERSONALITY_ID,
            personaId: MOCK_PERSONA_ID_2,
          }),
          update: { personaId: MOCK_PERSONA_ID_2 },
        })
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          persona: expect.objectContaining({ id: MOCK_PERSONA_ID_2, name: 'Override Persona' }),
          personality: { name: 'Lilith', displayName: 'Lilith the Succubus' },
        })
      );
    });

    it('should return NAME_COLLISION when the override persona name is already taken', async () => {
      // P2002 from the persona insert propagates out of $transaction (which
      // rolls back), and the handler translates it to a NAME_COLLISION.
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.persona.create.mockRejectedValue({ code: 'P2002' });

      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: MOCK_PERSONALITY_ID });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: API_ERROR_SUBCODE.NAME_COLLISION })
      );
    });

    it('should return 400 for invalid personalityId (not a UUID)', async () => {
      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: 'not-a-uuid' });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should return 400 for invalid body (missing required field)', async () => {
      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(
        { name: 'No content' },
        { personalityId: MOCK_PERSONALITY_ID }
      );
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should return 404 when personality does not exist', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: NONEXISTENT_UUID });
      await handler(req, res, vi.fn());

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('returns 404 for a private personality the caller cannot view, creating nothing and leaking no name', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'SecretLilith',
        displayName: 'Secret Lilith',
        ownerId: 'owner-uuid-private',
        isPublic: false,
      });
      // No co-ownership row either — the caller has no visibility path.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: MOCK_PERSONALITY_ID });
      await handler(req, res, vi.fn());

      // Seam: the gate loads the personality by the request's personalityId.
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: MOCK_PERSONALITY_ID },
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
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'NOT_FOUND', message: 'Personality not found' })
      );
      // No persona is created and no override row is written against the
      // personality the caller cannot view.
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
      expect(mockPrisma.persona.create).not.toHaveBeenCalled();
      // The response body must not carry the private personality's name.
      const responseBody = JSON.stringify(vi.mocked(res.json).mock.calls[0]?.[0] ?? null);
      expect(responseBody).not.toContain('SecretLilith');
    });

    it('should roll back the persona create when the upsert throws (atomicity)', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: null,
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.persona.create.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Will be rolled back',
        preferredName: null,
        description: null,
        content: 'x',
        pronouns: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      // Simulate upsert failure inside the transaction. The mock's pass-through
      // $transaction propagates the throw, and because `asyncHandler` is
      // mocked to identity at the top of this file (`vi.fn(fn => fn)`), errors
      // thrown inside the callback escape rather than being caught and
      // converted to 500s. That's what the `rejects.toThrow` assertion catches.
      // In production, asyncHandler would convert this to a 500, but for the
      // unit test the identity mock gives a tighter signal: confirms the
      // transaction wrapping propagates the error AND that no success
      // response is sent before the failure point.
      mockPrisma.userPersonalityConfig.upsert.mockRejectedValue(new Error('write conflict'));

      const handler = handleCreatePersonaOverride({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      });

      const { req, res } = createMockReqRes(validBody, { personalityId: MOCK_PERSONALITY_ID });
      await expect(handler(req, res, vi.fn())).rejects.toThrow('write conflict');
      expect(res.json).not.toHaveBeenCalled();
    });
  });

  describe('persona-cache invalidation', () => {
    it('broadcasts on set', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Work Persona',
        preferredName: 'Worker',
      });
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});
      const personaCacheInvalidation = createPersonaCacheInvalidation();

      const handler = handleSetPersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes(
        { personaId: MOCK_PERSONA_ID_2 },
        { personalitySlug: 'lilith' }
      );
      await handler(req, res, vi.fn());

      expect(personaCacheInvalidation.invalidateUserPersona).toHaveBeenCalledWith(DISCORD_ID);
    });

    it('broadcasts when a real override is cleared', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        personaId: MOCK_PERSONA_ID_2,
        llmConfigId: null,
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      });
      mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 1 });
      const personaCacheInvalidation = createPersonaCacheInvalidation();

      const handler = handleClearPersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(personaCacheInvalidation.invalidateUserPersona).toHaveBeenCalledWith(DISCORD_ID);
    });

    it('does NOT broadcast when the row exists but the persona slice is already null', async () => {
      // A row can carry only LLM/TTS/vision overrides — nulling an
      // already-null persona slice changes nothing the resolver reads.
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue({
        id: 'config-1',
        personaId: null,
        llmConfigId: 'llm-1',
        visionConfigId: null,
        ttsConfigId: null,
        configOverrides: null,
      });
      mockPrisma.userPersonalityConfig.update.mockResolvedValue({});
      mockPrisma.userPersonalityConfig.deleteMany.mockResolvedValue({ count: 0 });
      const personaCacheInvalidation = createPersonaCacheInvalidation();

      const handler = handleClearPersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(personaCacheInvalidation.invalidateUserPersona).not.toHaveBeenCalled();
    });

    it('does NOT broadcast on the no-op clear path (no override existed)', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.findUnique.mockResolvedValue(null);
      const personaCacheInvalidation = createPersonaCacheInvalidation();

      const handler = handleClearPersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes({}, { personalitySlug: 'lilith' });
      await handler(req, res, vi.fn());

      expect(personaCacheInvalidation.invalidateUserPersona).not.toHaveBeenCalled();
    });

    it('broadcasts on create-and-set-as-override', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.persona.create.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Override Persona',
        preferredName: 'Pref',
        description: 'A test description',
        content: 'Persona content for testing.',
        pronouns: 'they/them',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});
      const personaCacheInvalidation = createPersonaCacheInvalidation();

      const handler = handleCreatePersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes(
        {
          name: 'Override Persona',
          content: 'Persona content for testing.',
          preferredName: 'Pref',
          description: 'A test description',
          pronouns: 'they/them',
        },
        { personalityId: MOCK_PERSONALITY_ID }
      );
      await handler(req, res, vi.fn());

      expect(personaCacheInvalidation.invalidateUserPersona).toHaveBeenCalledWith(DISCORD_ID);
    });

    it('still succeeds when the broadcast rejects', async () => {
      mockPrisma.persona.findFirst.mockResolvedValue({
        id: MOCK_PERSONA_ID_2,
        name: 'Work Persona',
        preferredName: 'Worker',
      });
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: MOCK_PERSONALITY_ID,
        slug: 'lilith',
        name: 'Lilith',
        displayName: 'Lilith the Succubus',
        ownerId: 'owner-uuid-1',
        isPublic: true,
      });
      mockPrisma.userPersonalityConfig.upsert.mockResolvedValue({});
      const personaCacheInvalidation = createPersonaCacheInvalidation();
      personaCacheInvalidation.invalidateUserPersona.mockRejectedValue(new Error('redis down'));

      const handler = handleSetPersonaOverride(buildDeps(personaCacheInvalidation));
      const { req, res } = createMockReqRes(
        { personaId: MOCK_PERSONA_ID_2 },
        { personalitySlug: 'lilith' }
      );
      await handler(req, res, vi.fn());

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });
  });
});
