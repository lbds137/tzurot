/**
 * Tests for resolveRetireScope. The real pin helpers run against a mock
 * Prisma: the pin read is the `memory.findMany` call, so its `where` is what
 * these tests inspect.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { resolveRetireScope } from './memoryRetireScope.js';

const PERSONA_IDS = ['persona-a', 'persona-b'];
const PERSONALITY_ID = 'personality-1';
const WINDOW = { gte: new Date('2026-01-15T11:45:00.000Z') };

const mockFindMany = vi.fn();
const prisma = { memory: { findMany: mockFindMany } } as unknown as Pick<PrismaClient, 'memory'>;

/** The `where` of the pin read: the first `memory.findMany` call. */
function pinReadWhere(): Record<string, unknown> {
  return mockFindMany.mock.calls[0][0].where as Record<string, unknown>;
}

describe('resolveRetireScope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindMany.mockResolvedValue([]);
  });

  it('scopes deletable and kept to the owner filters', async () => {
    const scope = await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
    });

    expect(scope.deletable).toMatchObject({
      personaId: { in: PERSONA_IDS },
      personalityId: PERSONALITY_ID,
      visibility: 'normal',
    });
    expect(scope.kept).toMatchObject({
      personaId: { in: PERSONA_IDS },
      personalityId: PERSONALITY_ID,
      visibility: 'normal',
    });
  });

  it('reads the pinned groups with the owner scope and no time window', async () => {
    await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
      createdAt: WINDOW,
    });

    expect(mockFindMany).toHaveBeenCalledTimes(1);
    const where = pinReadWhere();
    expect(where).toMatchObject({
      personaId: { in: PERSONA_IDS },
      personalityId: PERSONALITY_ID,
    });
    expect(where).not.toHaveProperty('createdAt');
  });

  it('applies the time window to both filters when one is given', async () => {
    const scope = await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
      createdAt: WINDOW,
    });

    expect(scope.deletable).toMatchObject({ createdAt: WINDOW });
    expect(scope.kept).toMatchObject({ createdAt: WINDOW });
  });

  it('leaves the window out of both filters when none is given', async () => {
    const scope = await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
    });

    expect(scope.deletable).not.toHaveProperty('createdAt');
    expect(scope.kept).not.toHaveProperty('createdAt');
  });

  it('keeps unlocked memories with no pinned group in deletable', async () => {
    const scope = await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
    });

    expect(scope.deletable).toMatchObject({
      isLocked: false,
      AND: [{ OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: [] } }] }],
    });
    expect(scope.kept).toMatchObject({
      OR: [{ isLocked: true }, { chunkGroupId: { in: [] } }],
    });
  });

  it('moves every chunk of a pinned group from deletable to kept', async () => {
    mockFindMany.mockResolvedValue([{ chunkGroupId: 'group-1' }]);

    const scope = await resolveRetireScope(prisma, {
      personaIds: PERSONA_IDS,
      personalityId: PERSONALITY_ID,
    });

    expect(scope.deletable).toMatchObject({
      isLocked: false,
      AND: [{ OR: [{ chunkGroupId: null }, { chunkGroupId: { notIn: ['group-1'] } }] }],
    });
    expect(scope.kept).toMatchObject({
      OR: [{ isLocked: true }, { chunkGroupId: { in: ['group-1'] } }],
    });
  });
});
