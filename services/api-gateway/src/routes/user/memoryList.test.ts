/**
 * Tests for Memory List Handler
 *
 * Tests pagination, sorting, filtering, and edge cases
 * for the GET /user/memory/list endpoint.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Response } from 'express';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { ProvisionedRequest } from '../../types.js';
import type { RouteDeps } from '../routeDeps.js';

// Mock common-types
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

import { handleList } from './memoryList.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';
import { resolveProvisionedUserId } from '../../utils/resolveProvisionedUserId.js';
import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';

const mockResolveProvisionedUserId = vi.mocked(resolveProvisionedUserId);
const mockGetOwnedPersonaIds = vi.mocked(getOwnedPersonaIds);

// Mock Prisma
const mockPrisma = {
  memory: {
    count: vi.fn(),
    findMany: vi.fn(),
  },
} as unknown as PrismaClient;

function deps(): RouteDeps {
  return { prisma: mockPrisma, ...stubRouteResolvers() };
}

function createMockReqRes(query: Record<string, string> = {}) {
  const req = {
    query,
    params: {},
    userId: 'discord-user-123',
    provisionedUserId: 'user-uuid-123',
    provisionedDefaultPersonaId: 'persona-uuid-default',
  } as unknown as ProvisionedRequest;

  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;

  return { req, res };
}

const now = new Date('2025-01-15T10:00:00Z');

function createMockMemory(
  overrides: Partial<{
    id: string;
    content: string;
    isLocked: boolean;
    personalityId: string;
    personalityName: string;
  }> = {}
) {
  return {
    id: overrides.id ?? 'mem-1',
    content: overrides.content ?? 'Test memory content',
    createdAt: now,
    updatedAt: now,
    personalityId: overrides.personalityId ?? 'personality-1',
    isLocked: overrides.isLocked ?? false,
    personality: {
      name: 'test-personality',
      displayName: overrides.personalityName ?? 'Test Personality',
    },
  };
}

describe('handleList', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveProvisionedUserId.mockReturnValue('user-uuid-123');
    mockGetOwnedPersonaIds.mockResolvedValue(['persona-uuid-456']);
    (mockPrisma.memory.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    (mockPrisma.memory.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
  });

  it('should return empty list when no memories exist', async () => {
    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      memories: [],
      total: 0,
      limit: 15,
      offset: 0,
      hasMore: false,
    });
  });

  it('should return memories with correct formatting', async () => {
    const memory = createMockMemory({ id: 'mem-abc', content: 'Important fact' });
    (mockPrisma.memory.count as ReturnType<typeof vi.fn>).mockResolvedValue(1);
    (mockPrisma.memory.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([memory]);

    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      memories: [
        {
          id: 'mem-abc',
          content: 'Important fact',
          createdAt: now.toISOString(),
          updatedAt: now.toISOString(),
          personalityId: 'personality-1',
          personalityName: 'Test Personality',
          isLocked: false,
        },
      ],
      total: 1,
      limit: 15,
      offset: 0,
      hasMore: false,
    });
  });

  it('should respect custom limit and offset', async () => {
    (mockPrisma.memory.count as ReturnType<typeof vi.fn>).mockResolvedValue(0);
    const { req, res } = createMockReqRes({ limit: '5', offset: '10' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 10,
        take: 5,
      })
    );
  });

  it('should clamp limit to max 50', async () => {
    const { req, res } = createMockReqRes({ limit: '100' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 50 }));
  });

  it('should clamp limit to min 1', async () => {
    const { req, res } = createMockReqRes({ limit: '-5' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 1 }));
  });

  it('lists memories across all owned personas', async () => {
    mockGetOwnedPersonaIds.mockResolvedValue(['persona-a', 'persona-b']);
    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    const expectedWhere = expect.objectContaining({
      personaId: { in: ['persona-a', 'persona-b'] },
    });
    expect(mockPrisma.memory.count).toHaveBeenCalledWith({ where: expectedWhere });
    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expectedWhere })
    );
  });

  it('should filter by personalityId when provided', async () => {
    const { req, res } = createMockReqRes({ personalityId: 'pers-xyz' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ personalityId: 'pers-xyz' }),
      })
    );
  });

  it('should sort by updatedAt ascending when specified', async () => {
    const { req, res } = createMockReqRes({ sort: 'updatedAt', order: 'asc' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { updatedAt: 'asc' },
      })
    );
  });

  it('should default to createdAt desc sort', async () => {
    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: 'desc' },
      })
    );
  });

  it('should ignore invalid sort field', async () => {
    const { req, res } = createMockReqRes({ sort: 'invalid' });

    await handleList(deps())(req, res, () => undefined);

    expect(mockPrisma.memory.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: { createdAt: 'desc' },
      })
    );
  });

  it('should set hasMore when there are more results', async () => {
    (mockPrisma.memory.count as ReturnType<typeof vi.fn>).mockResolvedValue(20);
    (mockPrisma.memory.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
      Array.from({ length: 5 }, (_, i) => createMockMemory({ id: `mem-${i}` }))
    );

    const { req, res } = createMockReqRes({ limit: '5' });

    await handleList(deps())(req, res, () => undefined);

    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ hasMore: true, total: 20 }));
  });

  it('rejects a repeated personalityId query key with a 400', async () => {
    const { req, res } = createMockReqRes();
    // Express parses ?personalityId=a&personalityId=b as an array; must fail validation.
    (req.query as Record<string, unknown>).personalityId = ['personality-a', 'personality-b'];

    await handleList(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(400);
    expect(mockGetOwnedPersonaIds).not.toHaveBeenCalled();
    expect(mockPrisma.memory.findMany).not.toHaveBeenCalled();
  });

  it('should return early with empty list when user has no persona', async () => {
    mockGetOwnedPersonaIds.mockResolvedValue([]);
    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ memories: [], total: 0 }));
    expect(mockPrisma.memory.findMany).not.toHaveBeenCalled();
  });

  it('should fall back to personality name when displayName is null', async () => {
    const memory = {
      ...createMockMemory(),
      personality: { name: 'fallback-name', displayName: null },
    };
    (mockPrisma.memory.count as ReturnType<typeof vi.fn>).mockResolvedValue(1);
    (mockPrisma.memory.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([memory]);

    const { req, res } = createMockReqRes();

    await handleList(deps())(req, res, () => undefined);

    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        memories: [expect.objectContaining({ personalityName: 'fallback-name' })],
      })
    );
  });
});
