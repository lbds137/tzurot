/**
 * Tests for the memory-mode route helpers: personality-name lookup (including
 * the global 'all' scope) and the Redis presence guard that sends the 503.
 */

import { describe, it, expect, vi } from 'vitest';
import type { Response } from 'express';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { getPersonalityName, requireModeRedis } from './memoryModeShared.js';

function createMockRes() {
  return {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  } as unknown as Response;
}

function createMockPrisma(findUnique: ReturnType<typeof vi.fn>) {
  return { personality: { findUnique } } as unknown as PrismaClient;
}

describe('getPersonalityName', () => {
  it('returns "all personalities" for the global scope without querying', async () => {
    const findUnique = vi.fn();
    const prisma = createMockPrisma(findUnique);

    const name = await getPersonalityName(prisma, 'all');

    expect(name).toBe('all personalities');
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('returns the personality name and queries by id for a known id', async () => {
    const personalityId = '550e8400-e29b-41d4-a716-446655440002';
    const findUnique = vi.fn().mockResolvedValue({ name: 'Lilith' });
    const prisma = createMockPrisma(findUnique);

    const name = await getPersonalityName(prisma, personalityId);

    expect(name).toBe('Lilith');
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: personalityId },
      select: { name: true },
    });
  });

  it('returns null for an unknown personality id', async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const prisma = createMockPrisma(findUnique);

    const name = await getPersonalityName(prisma, '550e8400-e29b-41d4-a716-446655440999');

    expect(name).toBeNull();
    expect(findUnique).toHaveBeenCalledTimes(1);
  });
});

describe('requireModeRedis', () => {
  it('returns the same client and sends nothing when Redis is configured', () => {
    const redis = {} as Redis;
    const res = createMockRes();

    const result = requireModeRedis({ redis }, res);

    expect(result).toBe(redis);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });

  it('sends 503 with the memory-mode message and returns null when Redis is absent', () => {
    const res = createMockRes();

    const result = requireModeRedis({}, res);

    expect(result).toBeNull();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: 'SERVICE_UNAVAILABLE',
        message: 'Redis required for memory modes is not configured',
      })
    );
  });
});
