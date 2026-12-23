/**
 * Tests for memoryBatchHelpers.
 *
 * The three exports are exercised by the handler-level tests in
 * memoryBatch.test.ts; this file covers their edge-cases in isolation.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { RouteDeps } from '../routeDeps.js';
const { mockWarn } = vi.hoisted(() => ({ mockWarn: vi.fn() }));
vi.mock('@tzurot/common-types/utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: mockWarn, error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('./memoryHelpers.js', () => ({
  parseTimeframeFilter: vi.fn(),
  getOwnedPersonaIds: vi.fn(),
}));
vi.mock('@tzurot/conversation-history', async importOriginal => {
  const actual = await importOriginal<typeof import('@tzurot/conversation-history')>();
  return {
    deletePendings: actual.deletePendings,
    retireMemories: actual.retireMemories,
    pinnedGroupsWithin: actual.pinnedGroupsWithin,
    keepPinnedGroups: actual.keepPinnedGroups,
    propagateDeletionToFacts: vi.fn(),
  };
});

import { stubRouteResolvers } from '../../test/shared-route-test-utils.js';
import { propagateDeletionToFacts } from '@tzurot/conversation-history';
import {
  requireRedis,
  resolvePersonaIdsForBatch,
  executeBatchDelete,
} from './memoryBatchHelpers.js';
import { getOwnedPersonaIds } from './memoryHelpers.js';

const mockPropagateDeletionToFacts = vi.mocked(propagateDeletionToFacts);
const mockGetOwnedPersonaIds = vi.mocked(getOwnedPersonaIds);

function createMockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
}

describe('requireRedis', () => {
  it('returns the Redis client when deps.redis is configured', () => {
    const redis = {} as Redis;
    const deps: RouteDeps = {
      ...stubRouteResolvers(),
      prisma: {} as PrismaClient,
      redis,
    };
    const res = createMockRes();

    const result = requireRedis(deps, res);

    expect(result).toBe(redis);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('sends 503 and returns null when deps.redis is undefined', () => {
    const deps: RouteDeps = {
      ...stubRouteResolvers(),
      prisma: {} as PrismaClient,
    };
    const res = createMockRes();

    const result = requireRedis(deps, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'SERVICE_UNAVAILABLE',
        message: expect.stringContaining('Redis'),
      })
    );
  });
});

describe('resolvePersonaIdsForBatch', () => {
  const TEST_USER_ID = 'user-123';
  const TEST_PERSONA_ID = 'persona-456';

  function createMockPrisma(personaResult: { id: string; ownerId: string } | null) {
    return {
      persona: {
        findUnique: vi.fn().mockResolvedValue(personaResult),
      },
    } as unknown as PrismaClient;
  }

  it('returns the supplied persona ID when ownership checks out', async () => {
    const prisma = createMockPrisma({ id: TEST_PERSONA_ID, ownerId: TEST_USER_ID });
    const res = createMockRes();
    mockGetOwnedPersonaIds.mockClear();

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, TEST_PERSONA_ID, res);

    expect(result).toEqual([TEST_PERSONA_ID]);
    expect(mockGetOwnedPersonaIds).not.toHaveBeenCalled();
  });

  it('scopes to every owned persona when requested ID is undefined', async () => {
    const prisma = createMockPrisma(null);
    const res = createMockRes();
    mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID, 'persona-sibling']);

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, undefined, res);

    expect(result).toEqual([TEST_PERSONA_ID, 'persona-sibling']);
    expect(mockGetOwnedPersonaIds).toHaveBeenCalledWith(prisma, TEST_USER_ID);
  });

  it('scopes to every owned persona when requested ID is empty string', async () => {
    const prisma = createMockPrisma(null);
    const res = createMockRes();
    mockGetOwnedPersonaIds.mockResolvedValue([TEST_PERSONA_ID]);

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, '', res);

    expect(result).toEqual([TEST_PERSONA_ID]);
  });

  it('sends 400 when the user owns no persona', async () => {
    const prisma = createMockPrisma(null);
    const res = createMockRes();
    mockGetOwnedPersonaIds.mockResolvedValue([]);

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, undefined, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it('sends 403 when persona belongs to a different user', async () => {
    const prisma = createMockPrisma({ id: TEST_PERSONA_ID, ownerId: 'different-user' });
    const res = createMockRes();

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, TEST_PERSONA_ID, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('sends 403 when persona lookup returns null (not found)', async () => {
    const prisma = createMockPrisma(null);
    const res = createMockRes();

    const result = await resolvePersonaIdsForBatch(prisma, TEST_USER_ID, TEST_PERSONA_ID, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(403);
  });
});

describe('executeBatchDelete', () => {
  // The body is exhaustively covered by handler-level tests in
  // memoryBatch.test.ts (counts, soft-delete, locked-skipped messaging,
  // zero-exit short-circuit). One smoke test here confirms the function
  // is callable in isolation; deeper behavior is exercised through the
  // handler suite.

  it('is callable with a minimal valid params object', async () => {
    const { parseTimeframeFilter } = await import('./memoryHelpers.js');
    vi.mocked(parseTimeframeFilter).mockReturnValue({ filter: null });

    const prisma = {
      pendingMemory: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
      memory: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
      },
    } as unknown as PrismaClient;
    const res = createMockRes();

    await executeBatchDelete({
      prisma,
      res,
      discordUserId: 'discord-123',
      personalityId: 'p1',
      personalityName: 'Test',
      personaIds: ['persona-abc', 'persona-def'],
      timeframe: undefined,
    });

    // count==0 path: zero-exit response, no updateMany call, no fact cascade
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ deletedCount: 0, skippedLocked: 0 })
    );
    expect(prisma.memory.updateMany).not.toHaveBeenCalled();
    expect(mockPropagateDeletionToFacts).not.toHaveBeenCalled();
  });

  async function runBatchDelete(prisma: unknown): Promise<void> {
    const { parseTimeframeFilter } = await import('./memoryHelpers.js');
    vi.mocked(parseTimeframeFilter).mockReturnValue({ filter: null });
    await executeBatchDelete({
      prisma: prisma as PrismaClient,
      res: createMockRes(),
      discordUserId: 'discord-123',
      personalityId: 'p1',
      personalityName: 'Test',
      personaIds: ['persona-abc'],
      timeframe: undefined,
    });
  }

  it('deletes the pending rows before the memory update', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });

    await runBatchDelete({
      pendingMemory: { deleteMany },
      memory: {
        count: vi.fn().mockResolvedValue(1),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany,
      },
    });

    expect(deleteMany).toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalled();
    expect(deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
      updateMany.mock.invocationCallOrder[0]
    );
  });

  it('logs the pending count when no stored memory matched', async () => {
    mockWarn.mockClear();

    await runBatchDelete({
      pendingMemory: { deleteMany: vi.fn().mockResolvedValue({ count: 2 }) },
      memory: {
        count: vi.fn().mockResolvedValue(0),
        findMany: vi.fn().mockResolvedValue([]),
        updateMany: vi.fn(),
      },
    });

    expect(mockWarn).toHaveBeenCalledWith(
      {
        discordUserId: 'discord-123',
        personalityId: 'p1',
        personaCount: 1,
        timeframe: 'all',
        pendingDeleted: 2,
      },
      '[Memory] Batch delete removed pending memories only'
    );
  });
});
