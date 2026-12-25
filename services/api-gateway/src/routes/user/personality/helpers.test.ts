/**
 * Tests for personality route helpers
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../../types.js';

// Mock isBotOwner - must be before vi.mock to be hoisted
const mockIsBotOwner = vi.fn().mockReturnValue(false);

// Mock dependencies before imports
vi.mock('@tzurot/common-types/utils/ownerMiddleware', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/ownerMiddleware')>(
    '@tzurot/common-types/utils/ownerMiddleware'
  );
  return {
    ...actual,
    isBotOwner: (...args: unknown[]) => mockIsBotOwner(...args),
  };
});

import type { Response } from 'express';
import {
  canUserEditPersonality,
  canUserViewPersonality,
  hasUserDataWithPersonality,
  requireVisiblePersonality,
  resolvePersonalityForEdit,
  type VisiblePersonality,
} from './helpers.js';

describe('personality route helpers', () => {
  // Mock Prisma with methods needed by UserService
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
    personalityOwner: {
      findUnique: vi.fn(),
    },
    memory: {
      findFirst: vi.fn(),
    },
    conversationHistory: {
      findFirst: vi.fn(),
    },
    memoryFact: {
      findFirst: vi.fn(),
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

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsBotOwner.mockReturnValue(false);
    mockPrisma.memory.findFirst.mockResolvedValue(null);
    mockPrisma.conversationHistory.findFirst.mockResolvedValue(null);
    mockPrisma.memoryFact.findFirst.mockResolvedValue(null);
  });

  // getOrCreateInternalUser tests are in userHelpers.test.ts (canonical location)

  describe('canUserEditPersonality', () => {
    it('should return true for bot owner', async () => {
      mockIsBotOwner.mockReturnValue(true);

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        discordUserId: 'bot-owner-discord-id',
      });

      expect(result).toBe(true);
      expect(mockIsBotOwner).toHaveBeenCalledWith('bot-owner-discord-id');
      // Should not query database when bot owner
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
    });

    it('should return true for direct owner', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        ownerId: 'user-id',
      });

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      // Should not query PersonalityOwner when user is direct owner
      expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
    });

    it('should return true for PersonalityOwner entry', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        ownerId: 'other-user-id',
      });
      // User has co-ownership entry
      mockPrisma.personalityOwner.findUnique.mockResolvedValue({
        userId: 'user-id',
        personalityId: 'personality-id',
      });

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
        where: {
          personalityId_userId: {
            personalityId: 'personality-id',
            userId: 'user-id',
          },
        },
      });
    });

    it('should return false when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'nonexistent-personality',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('should return false when user has no ownership', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        ownerId: 'other-user-id',
      });
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('should work without discordUserId parameter', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        ownerId: 'user-id',
      });

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        // No discordUserId
      });

      expect(result).toBe(true);
      expect(mockIsBotOwner).not.toHaveBeenCalled();
    });

    it('should check ownership via PersonalityOwner table when not direct owner', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        ownerId: 'other-user-id',
      });
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
      });

      // Verify personality lookup
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: 'personality-id' },
        select: { ownerId: true },
      });

      // Verify PersonalityOwner lookup
      expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
        where: {
          personalityId_userId: {
            personalityId: 'personality-id',
            userId: 'user-id',
          },
        },
      });
    });

    it('skips the personality fetch when ownerId is supplied and matches the user', async () => {
      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        ownerId: 'user-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
    });

    it('skips the personality fetch when ownerId is supplied and falls through for a non-owner', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue({
        userId: 'user-id',
        personalityId: 'personality-id',
      });

      const result = await canUserEditPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        ownerId: 'other-user-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      expect(mockPrisma.personality.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
        where: {
          personalityId_userId: {
            personalityId: 'personality-id',
            userId: 'user-id',
          },
        },
      });
    });
  });

  describe('hasUserDataWithPersonality', () => {
    it('returns true when user has a memory with the personality', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({ id: 'mem-1' });

      const result = await hasUserDataWithPersonality(
        mockPrisma as unknown as PrismaClient,
        'user-id',
        'personality-id'
      );

      expect(result).toBe(true);
    });

    it('returns true when user has conversation history with the personality', async () => {
      mockPrisma.conversationHistory.findFirst.mockResolvedValue({ id: 'hist-1' });

      const result = await hasUserDataWithPersonality(
        mockPrisma as unknown as PrismaClient,
        'user-id',
        'personality-id'
      );

      expect(result).toBe(true);
    });

    it('returns true when user has a memory fact with the personality', async () => {
      mockPrisma.memoryFact.findFirst.mockResolvedValue({ id: 'fact-1' });

      const result = await hasUserDataWithPersonality(
        mockPrisma as unknown as PrismaClient,
        'user-id',
        'personality-id'
      );

      expect(result).toBe(true);
    });

    it('returns false when user has no memories, history, or facts with the personality', async () => {
      const result = await hasUserDataWithPersonality(
        mockPrisma as unknown as PrismaClient,
        'user-id',
        'personality-id'
      );

      expect(result).toBe(false);
    });
  });

  describe('canUserViewPersonality', () => {
    it('should return true for bot owner', async () => {
      mockIsBotOwner.mockReturnValue(true);

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: false, // not public
        closedToNewUsers: true,
        ownerId: 'other-owner-id',
        discordUserId: 'bot-owner-discord-id',
      });

      expect(result).toBe(true);
      expect(mockIsBotOwner).toHaveBeenCalledWith('bot-owner-discord-id');
    });

    it('should return true for open public personality', async () => {
      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: true, // public
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      // Should not query database for open public personalities
      expect(mockPrisma.personalityOwner.findUnique).not.toHaveBeenCalled();
    });

    it('should return true for direct owner', async () => {
      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'user-id', // user is owner
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
    });

    it('should return true for PersonalityOwner entry', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue({
        userId: 'user-id',
        personalityId: 'personality-id',
      });

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
      expect(mockPrisma.personalityOwner.findUnique).toHaveBeenCalledWith({
        where: {
          personalityId_userId: {
            personalityId: 'personality-id',
            userId: 'user-id',
          },
        },
      });
    });

    it('should return false when userId is null', async () => {
      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: null, // null user
        personalityId: 'personality-id',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('should return false when user has no access to private personality', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('allows a user with existing data to view a closed public personality', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      mockPrisma.memory.findFirst.mockResolvedValue({ id: 'mem-1' });

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: true,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(true);
    });

    it('blocks a new user with no data from viewing a closed public personality', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: true,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('blocks a null userId from viewing a closed public personality', async () => {
      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: null,
        personalityId: 'personality-id',
        isPublic: true,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
    });

    it('blocks a non-owner with historical data from viewing a closed PRIVATE personality', async () => {
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      mockPrisma.memory.findFirst.mockResolvedValue({ id: 'mem-1' });

      const result = await canUserViewPersonality({
        prisma: mockPrisma as unknown as PrismaClient,
        userId: 'user-id',
        personalityId: 'personality-id',
        isPublic: false,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
        discordUserId: 'regular-discord-id',
      });

      expect(result).toBe(false);
      expect(mockPrisma.memory.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('requireVisiblePersonality', () => {
    function createMockRes() {
      return {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      } as unknown as Response;
    }

    function createMockReq(): ProvisionedRequest {
      return {
        userId: 'discord-123',
        provisionedUserId: 'user-id',
      } as unknown as ProvisionedRequest;
    }

    it('returns null and sends 404 when the personality does not exist', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toBeNull();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Personality not found' })
      );
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { id: 'personality-id' },
        select: {
          id: true,
          slug: true,
          name: true,
          ownerId: true,
          isPublic: true,
          closedToNewUsers: true,
        },
      });
    });

    it('returns null and sends 404 for a private personality the caller does not own', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
      } satisfies VisiblePersonality);
      // No PersonalityOwner row either
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toBeNull();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Personality not found' })
      );
    });

    it('returns null and sends 404 for a closed public personality when caller has no data with it', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: true,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
      } satisfies VisiblePersonality);
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toBeNull();
      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('returns the row for a closed public personality when caller has existing data', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: true,
        closedToNewUsers: true,
        ownerId: 'sentinel-id',
      } satisfies VisiblePersonality;
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      mockPrisma.conversationHistory.findFirst.mockResolvedValue({ id: 'hist-1' });
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toEqual(row);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns the row for a public personality without sending a response', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: true,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
      } satisfies VisiblePersonality;
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toEqual(row);
      // The returned row carries `name` for callers that log it.
      expect(result?.name).toBe('Ivy');
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns the row when the caller owns the private personality', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'user-id', // equals provisionedUserId
      } satisfies VisiblePersonality;
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toEqual(row);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns the row for a co-owner of a private personality', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
      } satisfies VisiblePersonality;
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      // Caller has a PersonalityOwner entry on someone else's personality
      mockPrisma.personalityOwner.findUnique.mockResolvedValue({
        personalityId: 'personality-id',
        userId: 'user-id',
      });
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toEqual(row);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns the row for the bot owner on a private personality they do not own', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: false,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
      } satisfies VisiblePersonality;
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      // Not the owner and no co-ownership row — the bot-owner bypass is the
      // only visibility path left.
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      mockIsBotOwner.mockReturnValue(true);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { id: 'personality-id' }
      );

      expect(result).toEqual(row);
      expect(res.status).not.toHaveBeenCalled();
      // The bypass is evaluated against the request's Discord user id.
      expect(mockIsBotOwner).toHaveBeenCalledWith('discord-123');
    });

    it('looks the personality up by slug when given a { slug } where', async () => {
      const row = {
        id: 'personality-id',
        slug: 'personality-slug',
        name: 'Ivy',
        isPublic: true,
        closedToNewUsers: false,
        ownerId: 'other-owner-id',
      };
      mockPrisma.personality.findUnique.mockResolvedValue(row);
      const res = createMockRes();

      const result = await requireVisiblePersonality(
        mockPrisma as unknown as PrismaClient,
        createMockReq(),
        res,
        { slug: 'personality-slug' }
      );

      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { slug: 'personality-slug' },
        select: {
          id: true,
          slug: true,
          name: true,
          ownerId: true,
          isPublic: true,
          closedToNewUsers: true,
        },
      });
      expect(result).toEqual(row);
    });
  });

  describe('resolvePersonalityForEdit', () => {
    function createMockRes() {
      return {
        status: vi.fn().mockReturnThis(),
        json: vi.fn().mockReturnThis(),
      } as unknown as Response;
    }

    function createMockReq(discordId: string, provisionedUserId?: string): ProvisionedRequest {
      return {
        userId: discordId,
        provisionedUserId,
      } as unknown as ProvisionedRequest;
    }

    it('should return 404 when personality not found', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'user-id'),
        slug: 'nonexistent-slug',
        res,
        options: { select: { id: true, ownerId: true } },
      });

      expect(result).toBeNull();
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Personality not found' })
      );
    });

    it('should return 403 when user lacks edit permission', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'pers-id',
        ownerId: 'other-user-id',
      });
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'user-id'),
        slug: 'test-slug',
        res,
        options: { select: { id: true, ownerId: true } },
      });

      expect(result).toBeNull();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'You do not have permission to edit this personality',
        })
      );
    });

    it('should use custom action verb in permission error message', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'pers-id',
        ownerId: 'other-user-id',
      });
      mockPrisma.personalityOwner.findUnique.mockResolvedValue(null);
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'user-id'),
        slug: 'test-slug',
        res,
        options: { select: { id: true, ownerId: true }, action: 'delete' },
      });

      expect(result).toBeNull();
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'You do not have permission to delete this personality',
        })
      );
    });

    it('should return user and personality on success', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'pers-id',
        ownerId: 'user-id',
        name: 'Test',
      });
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'user-id'),
        slug: 'test-slug',
        res,
        options: { select: { id: true, ownerId: true, name: true } },
      });

      expect(result).not.toBeNull();
      expect(result!.personality).toEqual({ id: 'pers-id', ownerId: 'user-id', name: 'Test' });
      expect(res.status).not.toHaveBeenCalled();
    });

    it('uses provisionedUserId from req as the authoritative user id', async () => {
      // Post-Identity-Hardening: there is no shell fallback. The middleware
      // attaches provisionedUserId or 400s. This test documents the new
      // single-source-of-truth contract.
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'pers-id',
        ownerId: 'provisioned-id',
      });
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'provisioned-id'),
        slug: 'test-slug',
        res,
        options: { select: { id: true, ownerId: true } },
      });

      expect(result).not.toBeNull();
      expect(result!.personality).toEqual({ id: 'pers-id', ownerId: 'provisioned-id' });
    });

    it('fetches the personality row exactly once on the happy path', async () => {
      mockPrisma.personality.findUnique.mockResolvedValue({
        id: 'pers-id',
        ownerId: 'user-id',
      });
      const res = createMockRes();

      const result = await resolvePersonalityForEdit({
        prisma: mockPrisma as unknown as PrismaClient,
        req: createMockReq('discord-123', 'user-id'),
        slug: 'test-slug',
        res,
        options: { select: { id: true, ownerId: true } },
      });

      expect(result).not.toBeNull();
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledTimes(1);
      expect(mockPrisma.personality.findUnique).toHaveBeenCalledWith({
        where: { slug: 'test-slug' },
        select: { id: true, ownerId: true },
      });
    });
  });
});
