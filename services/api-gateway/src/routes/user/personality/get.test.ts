/**
 * Tests for GET /user/personality/:slug (get single personality)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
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

import { handleGetPersonality } from './get.js';
import { asRouteHandler, stubRouteResolvers } from '../../../test/shared-route-test-utils.js';

describe('GET /api/user/personality/:slug', () => {
  const mockPrisma = createMockPrisma();

  /** The bare handler export — the shape routes/_generated/mounts.ts mounts. */
  const getPersonalityHandler = (): ReturnType<typeof asRouteHandler> =>
    asRouteHandler(
      handleGetPersonality({
        ...stubRouteResolvers(),
        prisma: mockPrisma as unknown as PrismaClient,
      })
    );

  beforeEach(() => {
    vi.clearAllMocks();
    setupStandardMocks(mockPrisma);
  });

  it('should return 404 when personality not found', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue(null);

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'nonexistent' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(404);
  });

  it('should return 403 for private personality user cannot access', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-3',
      name: 'Private',
      slug: 'private-char',
      isPublic: false,
      closedToNewUsers: false,
      ownerId: 'other-user',
      avatarData: null,
      voiceReferenceType: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'private-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('should return 403 for closed public personality when caller has no data with it', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-closed-1',
      name: 'Closed Character',
      slug: 'closed-char',
      isPublic: true,
      closedToNewUsers: true,
      ownerId: 'sentinel-user',
      avatarData: null,
      voiceReferenceType: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'closed-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('should return 200 for closed public personality when caller already has data with it', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-closed-2',
      name: 'Closed Character',
      displayName: 'Closed',
      slug: 'closed-char',
      characterInfo: 'Closed info',
      personalityTraits: 'Calm',
      personalityTone: null,
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      isPublic: true,
      definitionPublic: false,
      closedToNewUsers: true,
      voiceEnabled: false,
      imageEnabled: false,
      ownerId: 'sentinel-user',
      avatarData: null,
      voiceReferenceType: null,
      customFields: null,
      tags: [],
      systemPromptId: null,
      voiceSettings: null,
      imageSettings: null,
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-02'),
    });
    mockPrisma.memory.findFirst.mockResolvedValue({ id: 'mem-1' });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'closed-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: expect.objectContaining({ id: 'personality-closed-2' }),
        canEdit: false,
      })
    );
  });

  it('should return public personality', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-4',
      name: 'Public Character',
      displayName: 'Pubby',
      slug: 'public-char',
      characterInfo: 'A public character',
      personalityTraits: 'Friendly',
      personalityTone: null,
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      isPublic: true,
      definitionPublic: false,
      closedToNewUsers: false,
      voiceEnabled: false,
      imageEnabled: false,
      ownerId: 'other-user',
      avatarData: null,
      voiceReferenceType: null,
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-02'),
    });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'public-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    // Non-owner of a definition-private public character: metadata visible,
    // card redacted to null, definitionRedacted true.
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: expect.objectContaining({
          id: 'personality-4',
          name: 'Public Character',
          slug: 'public-char',
          hasAvatar: false,
          characterInfo: null,
          personalityTraits: null,
          definitionRedacted: true,
        }),
        canEdit: false,
      })
    );
  });

  it('does NOT redact a definition-public character for a non-owner', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-4b',
      name: 'Open Character',
      displayName: 'Openy',
      slug: 'open-char',
      characterInfo: 'Visible to all',
      personalityTraits: 'Transparent',
      personalityTone: null,
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      isPublic: true,
      definitionPublic: true,
      closedToNewUsers: false,
      voiceEnabled: false,
      imageEnabled: false,
      ownerId: 'other-user',
      avatarData: null,
      voiceReferenceType: null,
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-02'),
    });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'open-char' });

    await handler(req, res);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: expect.objectContaining({
          characterInfo: 'Visible to all',
          personalityTraits: 'Transparent',
          definitionRedacted: false,
        }),
        canEdit: false,
      })
    );
  });

  it('should return owned personality with canEdit=true', async () => {
    mockPrisma.personality.findUnique.mockResolvedValue({
      id: 'personality-5',
      name: 'My Character',
      displayName: null,
      slug: 'my-char',
      characterInfo: 'My character info',
      personalityTraits: 'Cool',
      personalityTone: null,
      personalityAge: null,
      personalityAppearance: null,
      personalityLikes: null,
      personalityDislikes: null,
      conversationalGoals: null,
      conversationalExamples: null,
      errorMessage: null,
      birthMonth: null,
      birthDay: null,
      birthYear: null,
      isPublic: false,
      definitionPublic: false,
      closedToNewUsers: false,
      voiceEnabled: false,
      imageEnabled: false,
      ownerId: MOCK_USER_ID,
      avatarData: Buffer.from('test'),
      voiceReferenceType: null,
      createdAt: new Date('2024-01-01'),
      updatedAt: new Date('2024-01-02'),
    });

    const handler = getPersonalityHandler();
    const { req, res } = createMockReqRes({}, { slug: 'my-char' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(mockPrisma.personality.findUnique).toHaveBeenCalledTimes(1);
    // Owner (canEdit) always sees the full card even when definitionPublic=false.
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        personality: expect.objectContaining({
          id: 'personality-5',
          hasAvatar: true,
          characterInfo: 'My character info',
          definitionRedacted: false,
        }),
        canEdit: true,
      })
    );
  });
});
