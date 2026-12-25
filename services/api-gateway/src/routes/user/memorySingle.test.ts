/**
 * Tests for /user/memory/:id single memory operations
 *
 * Tests CRUD operations for individual memories:
 * - GET /:id - Get a single memory
 * - PATCH /:id - Update memory content
 * - POST /:id/lock - Toggle lock status
 * - DELETE /:id - Soft delete memory
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock logger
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

// Mock memory helpers
vi.mock('./memoryHelpers.js', () => ({
  getOwnedPersonaIds: vi.fn(),
}));

// Mock resolveProvisionedUserId
vi.mock('../../utils/resolveProvisionedUserId.js', () => ({
  resolveProvisionedUserId: vi.fn(),
}));

vi.mock('../../services/EmbeddingService.js', () => ({
  isEmbeddingServiceAvailable: vi.fn(),
  generateEmbedding: vi.fn(),
  formatAsVector: (embedding: number[]) => `[${embedding.join(',')}]`,
}));

vi.mock('@tzurot/conversation-history', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/conversation-history')>();
  return {
    pendingsLeft: actual.pendingsLeft,
    retireMemories: actual.retireMemories,
    propagateDeletionToFacts: vi.fn(),
  };
});

import {
  handleGetMemory,
  handleUpdateMemory,
  handleSetMemoryLock,
  handleDeleteMemory,
  writeMemoryContent,
  writeMemoryContentIfUnlocked,
} from './memorySingle.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { isEmbeddingServiceAvailable, generateEmbedding } from '../../services/EmbeddingService.js';
import { propagateDeletionToFacts } from '@tzurot/conversation-history';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

// Test constants
const TEST_USER_ID = '00000000-0000-0000-0000-000000000001';
const TEST_PERSONA_ID = '00000000-0000-0000-0000-000000000002';
const TEST_PERSONALITY_ID = '00000000-0000-0000-0000-000000000003';
const TEST_MEMORY_ID = '00000000-0000-0000-0000-000000000004';
const TEST_DISCORD_USER_ID = 'discord-user-123';

// Mock Prisma
const mockPrisma = {
  memory: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
};

const mockIsEmbeddingAvailable = vi.mocked(isEmbeddingServiceAvailable);
const mockGenerateEmbedding = vi.mocked(generateEmbedding);

const mockResolveProvisionedUserId = vi.mocked(resolveProvisionedUserId);
const mockGetOwnedPersonaIds = vi.mocked(getOwnedPersonaIds);
const SIBLING_PERSONA_ID = '00000000-0000-0000-0000-000000000003';
const mockPropagateDeletionToFacts = vi.mocked(propagateDeletionToFacts);

/** Shared deps for the new (deps) => RequestHandler signature. */
function deps(): RouteDeps {
  return { prisma: mockPrisma as unknown as PrismaClient, ...stubRouteResolvers() };
}

// Helper to create mock request/response
function createMockReqRes(params: Record<string, string> = {}, body: Record<string, unknown> = {}) {
  const req = {
    userId: TEST_DISCORD_USER_ID,
    provisionedUserId: TEST_USER_ID,
    provisionedDefaultPersonaId: 'persona-uuid-default',
    params,
    body,
  } as unknown as ProvisionedRequest;

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

// Default memory fixture
const defaultMemory = {
  id: TEST_MEMORY_ID,
  content: 'Test memory content',
  createdAt: new Date('2025-01-01'),
  updatedAt: new Date('2025-01-01'),
  personalityId: TEST_PERSONALITY_ID,
  isLocked: false,
  assistantSummary: null,
  summaryStatus: null,
  thinkingContent: null,
  personality: { name: 'test', displayName: 'Test Personality' },
};

describe('memorySingle handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Default successful mocks
    mockResolveProvisionedUserId.mockReturnValue(TEST_USER_ID);
    mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID, SIBLING_PERSONA_ID]);
    mockPrisma.memory.findFirst.mockResolvedValue(defaultMemory);
    mockPrisma.memory.update.mockResolvedValue(defaultMemory);
    mockPrisma.$executeRaw.mockResolvedValue(1);
    // Array-form $transaction: the operations are already-invoked mock promises.
    mockPrisma.$transaction.mockImplementation(async (ops: Promise<unknown>[]) => Promise.all(ops));
    mockIsEmbeddingAvailable.mockReturnValue(true);
    mockGenerateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
  });

  describe('handleGetMemory', () => {
    it('should reject missing memoryId', async () => {
      const { req, res } = createMockReqRes({ id: '' });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('Memory ID'),
        })
      );
    });

    it('should reject undefined memoryId', async () => {
      const { req, res } = createMockReqRes({});

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('scopes ownership to every owned persona, never an unowned one', async () => {
      mockGetOwnedPersonaIds.mockResolvedValue(['persona-a', 'persona-b']);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      const call = mockPrisma.memory.findFirst.mock.calls[0]?.[0] as {
        where: { personaId: { in: string[] } };
      };
      expect(call.where.personaId).toEqual({ in: ['persona-a', 'persona-b'] });
    });

    it('should return 404 when user has no persona', async () => {
      mockGetOwnedPersonaIds.mockResolvedValue([]);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'NOT_FOUND',
        })
      );
    });

    it('should return 404 when memory not found', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue(null);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockPrisma.memory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: TEST_MEMORY_ID,
            personaId: { in: [TEST_PERSONA_ID, SIBLING_PERSONA_ID] },
            visibility: 'normal',
          },
        })
      );
    });

    it('should return memory successfully', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            id: TEST_MEMORY_ID,
            content: 'Test memory content',
            personalityId: TEST_PERSONALITY_ID,
            personalityName: 'Test Personality',
            isLocked: false,
            thinkingContent: null,
          }),
        })
      );
    });

    it('should use personality name when displayName is null', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        personality: { name: 'fallback-name', displayName: null },
      });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            personalityName: 'fallback-name',
          }),
        })
      );
    });

    it('should include formatted dates in response', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      const response = (res.json as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(response.memory.createdAt).toBe('2025-01-01T00:00:00.000Z');
      expect(response.memory.updatedAt).toBe('2025-01-01T00:00:00.000Z');
    });

    it('MEM-ARCH-025: GET returns the stored summary, status, and thinkingContent', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        assistantSummary: 'A neutral third-person summary.',
        summaryStatus: 'done',
        thinkingContent: 'Considered user mood before replying.',
      });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            assistantSummary: 'A neutral third-person summary.',
            summaryStatus: 'done',
            thinkingContent: 'Considered user mood before replying.',
          }),
        })
      );
    });

    it('MEM-ARCH-025: GET returns null for summary, status, and thinkingContent when absent', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        assistantSummary: null,
        summaryStatus: null,
        thinkingContent: null,
      });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleGetMemory(deps())(req, res, () => undefined);

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            assistantSummary: null,
            summaryStatus: null,
            thinkingContent: null,
          }),
        })
      );
    });
  });

  describe('handleUpdateMemory', () => {
    it('should reject missing memoryId', async () => {
      const { req, res } = createMockReqRes({ id: '' }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Memory ID'),
        })
      );
    });

    it('should reject missing content', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, {});

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'VALIDATION_ERROR',
          message: expect.stringContaining('content'),
        })
      );
    });

    it('should reject empty content (whitespace only)', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: '   ' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('should reject content exceeding max length', async () => {
      const longContent = 'a'.repeat(2001);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: longContent });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('maximum length'),
        })
      );
    });

    it('should accept content at exactly max length', async () => {
      const maxContent = 'a'.repeat(2000);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: maxContent });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should return 404 when user has no persona', async () => {
      mockGetOwnedPersonaIds.mockResolvedValue([]);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when memory not found (ownership check)', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue(null);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });

    it('should update memory successfully', async () => {
      const updatedMemory = {
        ...defaultMemory,
        content: 'Updated content',
        updatedAt: new Date('2025-06-15'),
      };
      mockPrisma.memory.update.mockResolvedValue(updatedMemory);

      const { req, res } = createMockReqRes(
        { id: TEST_MEMORY_ID },
        { content: '  Updated content  ' }
      );

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.update).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID },
        data: expect.objectContaining({
          content: 'Updated content', // Should be trimmed
        }),
        include: {
          personality: {
            select: { name: true, displayName: true },
          },
        },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            content: 'Updated content',
          }),
        })
      );
    });

    it('MEM-ARCH-024: resets every summary column on a content edit', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      // Exact, not `objectContaining`: a summary column added to the reset
      // set — or dropped from it — has to be reflected here, so the reset
      // cannot silently drift away from the schema's summary columns.
      const updateArgs = mockPrisma.memory.update.mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect(updateArgs.data).toEqual({
        content: 'new content',
        updatedAt: expect.any(Date),
        assistantSummary: null,
        summaryStatus: null,
        summaryAttempts: 0,
        summaryModel: null,
        summaryPromptVersion: null,
        sourceContentHash: null,
        summaryRequestedAt: null,
        summaryCompletedAt: null,
        summaryLastError: null,
      });
    });

    it('should update the updatedAt timestamp', async () => {
      const beforeUpdate = Date.now();
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      const updateCall = mockPrisma.memory.update.mock.calls[0][0];
      const updatedAtDate = updateCall.data.updatedAt as Date;
      expect(updatedAtDate.getTime()).toBeGreaterThanOrEqual(beforeUpdate);
    });

    it('should reject editing a locked memory', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({ ...defaultMemory, isLocked: true });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('locked'),
        })
      );
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });

    it('re-embeds the edited content with the new vector', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: ' new content ' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      // The trimmed edited text is what gets embedded — not the raw body.
      expect(mockGenerateEmbedding).toHaveBeenCalledWith('new content');
      // The UPDATE carries the formatted vector and the memory id.
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
      const call = mockPrisma.$executeRaw.mock.calls[0];
      expect(call[0].join('')).toContain('SET embedding =');
      expect(call).toContain('[0.1,0.2,0.3]');
      expect(call).toContain(TEST_MEMORY_ID);
    });

    it('NULLs the embedding when re-embedding fails (stale vector must not survive)', async () => {
      mockGenerateEmbedding.mockRejectedValue(new Error('model down'));
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      const call = mockPrisma.$executeRaw.mock.calls[0];
      expect(call[0].join('')).toContain('SET embedding = NULL');
      expect(res.status).toHaveBeenCalledWith(200); // edit still succeeds
    });

    it('NULLs the embedding when the embedding service is unavailable', async () => {
      mockIsEmbeddingAvailable.mockReturnValue(false);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(mockGenerateEmbedding).not.toHaveBeenCalled();
      const call = mockPrisma.$executeRaw.mock.calls[0];
      expect(call[0].join('')).toContain('SET embedding = NULL');
    });

    it('commits the content update and vector write in one transaction', async () => {
      // A partial commit (content updated, vector write failed) would leave
      // the new text retrievable by its OLD embedding — the exact bug class
      // this route guards against.
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { content: 'new content' });

      await handleUpdateMemory(deps())(req, res, () => undefined);

      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      const ops = mockPrisma.$transaction.mock.calls[0][0] as unknown[];
      expect(ops).toHaveLength(2);
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('handleSetMemoryLock', () => {
    it('should reject missing memoryId', async () => {
      const { req, res } = createMockReqRes({ id: '' }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Memory ID'),
        })
      );
    });

    it('should reject missing locked field in body', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, {});

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });

    it('should reject non-boolean locked field', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: 'yes' });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });

    it('should return 404 when user has no persona', async () => {
      mockGetOwnedPersonaIds.mockResolvedValue([]);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when memory not found', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue(null);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });

    it('should lock an unlocked memory when locked=true', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        isLocked: false,
      });
      mockPrisma.memory.update.mockResolvedValue({
        ...defaultMemory,
        isLocked: true,
      });

      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.update).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID },
        data: expect.objectContaining({
          isLocked: true,
        }),
        include: {
          personality: {
            select: { name: true, displayName: true },
          },
        },
      });
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            isLocked: true,
          }),
        })
      );
    });

    it('should unlock a locked memory when locked=false', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        isLocked: true,
      });
      mockPrisma.memory.update.mockResolvedValue({
        ...defaultMemory,
        isLocked: false,
      });

      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: false });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.update).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID },
        data: expect.objectContaining({
          isLocked: false,
        }),
        include: expect.anything(),
      });
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({
            isLocked: false,
          }),
        })
      );
    });

    it('idempotent: short-circuits when desired state already holds (locked=true on locked memory)', async () => {
      // The idempotency property — caller can retry on network timeout
      // without flipping the state again. handler returns current memory
      // without calling update.
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        isLocked: true,
      });
      mockPrisma.memory.findUnique.mockResolvedValue({
        ...defaultMemory,
        isLocked: true,
      });

      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          memory: expect.objectContaining({ isLocked: true }),
        })
      );
    });

    it('idempotent: short-circuits when desired state already holds (locked=false on unlocked memory)', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        isLocked: false,
      });
      mockPrisma.memory.findUnique.mockResolvedValue({
        ...defaultMemory,
        isLocked: false,
      });

      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: false });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('should update the updatedAt timestamp when state changes', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({
        ...defaultMemory,
        isLocked: false,
      });
      mockPrisma.memory.update.mockResolvedValue({
        ...defaultMemory,
        isLocked: true,
      });

      const beforeToggle = Date.now();
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID }, { locked: true });

      await handleSetMemoryLock(deps())(req, res, () => undefined);

      const updateCall = mockPrisma.memory.update.mock.calls[0][0];
      const updatedAtDate = updateCall.data.updatedAt as Date;
      expect(updatedAtDate.getTime()).toBeGreaterThanOrEqual(beforeToggle);
    });
  });

  describe('handleDeleteMemory', () => {
    it('should reject missing memoryId', async () => {
      const { req, res } = createMockReqRes({ id: '' });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Memory ID'),
        })
      );
    });

    it('should return 404 when user has no persona', async () => {
      mockGetOwnedPersonaIds.mockResolvedValue([]);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
    });

    it('should return 404 when memory not found', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue(null);
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
    });

    it('should soft delete memory by setting visibility', async () => {
      mockPrisma.memory.updateMany.mockResolvedValue({ count: 1 });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.updateMany).toHaveBeenCalledWith({
        where: { id: TEST_MEMORY_ID, isLocked: false },
        data: { visibility: 'deleted' },
      });
      // R8 fact layer rides every memory deletion.
      expect(mockPropagateDeletionToFacts).toHaveBeenCalledWith(mockPrisma);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
        })
      );
    });

    it('should forbid the delete and run no cascade when the write retires nothing', async () => {
      // Locked between the ownership check and the write: the lock guard in the
      // retire keeps the row, so the count is 0.
      mockPrisma.memory.updateMany.mockResolvedValue({ count: 0 });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Cannot delete a locked memory'),
        })
      );
      expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
    });

    it('should verify ownership before delete', async () => {
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(mockPrisma.memory.findFirst).toHaveBeenCalledWith({
        where: {
          id: TEST_MEMORY_ID,
          personaId: { in: [TEST_PERSONA_ID, SIBLING_PERSONA_ID] },
          visibility: 'normal',
        },
      });
    });

    it('should reject deleting a locked memory', async () => {
      mockPrisma.memory.findFirst.mockResolvedValue({ ...defaultMemory, isLocked: true });
      const { req, res } = createMockReqRes({ id: TEST_MEMORY_ID });

      await handleDeleteMemory(deps())(req, res, () => undefined);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('locked'),
        })
      );
      expect(mockPrisma.memory.update).not.toHaveBeenCalled();
    });
  });

  describe('writeMemoryContent', () => {
    it('sets factsExtractedAt to null alongside all 9 summary columns when clearFactsExtractedAt is true', async () => {
      await writeMemoryContent(
        mockPrisma as unknown as PrismaClient,
        TEST_MEMORY_ID,
        'edited content',
        { clearFactsExtractedAt: true }
      );

      const updateArgs = mockPrisma.memory.update.mock.calls[0][0] as {
        data: Record<string, unknown>;
      };
      expect(updateArgs.data).toEqual({
        content: 'edited content',
        updatedAt: expect.any(Date),
        assistantSummary: null,
        summaryStatus: null,
        summaryAttempts: 0,
        summaryModel: null,
        summaryPromptVersion: null,
        sourceContentHash: null,
        summaryRequestedAt: null,
        summaryCompletedAt: null,
        summaryLastError: null,
        factsExtractedAt: null,
      });
    });
  });

  describe('writeMemoryContentIfUnlocked', () => {
    it('returns true and writes content, summary reset, and vector when unlocked', async () => {
      const result = await writeMemoryContentIfUnlocked(
        mockPrisma as unknown as PrismaClient,
        TEST_MEMORY_ID,
        'edited content',
        { clearFactsExtractedAt: true }
      );

      expect(result).toBe(true);
      expect(mockPrisma.memory.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TEST_MEMORY_ID, isLocked: false },
          data: expect.objectContaining({
            content: 'edited content',
            assistantSummary: null,
            factsExtractedAt: null,
          }),
        })
      );
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('returns false when memory is locked (P2025 on isLocked: false guard)', async () => {
      // Simulate a DB row with isLocked = true: an update carrying isLocked: false
      // matches 0 rows and raises P2025, whereas an unguarded update would succeed.
      mockPrisma.memory.update.mockImplementation(
        async (args: { where: { id: string; isLocked?: boolean } }) => {
          if (args.where.isLocked === false) {
            throw Object.assign(new Error('Record to update not found'), { code: 'P2025' });
          }
          return defaultMemory;
        }
      );

      const result = await writeMemoryContentIfUnlocked(
        mockPrisma as unknown as PrismaClient,
        TEST_MEMORY_ID,
        'edited content',
        { clearFactsExtractedAt: true }
      );

      expect(result).toBe(false);
      expect(mockPrisma.memory.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: TEST_MEMORY_ID, isLocked: false },
        })
      );
    });

    it('rethrows non-P2025 database errors', async () => {
      mockPrisma.memory.update.mockRejectedValue(new Error('connection lost'));

      await expect(
        writeMemoryContentIfUnlocked(
          mockPrisma as unknown as PrismaClient,
          TEST_MEMORY_ID,
          'edited content'
        )
      ).rejects.toThrow('connection lost');
    });
  });
});
