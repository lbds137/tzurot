/**
 * Tests for Cleanup Job Results
 *
 * Which rows the sweep removes is pinned against a real database in
 * CleanupJobResults.component.test.ts; this covers the returned counts and
 * error propagation.
 */

import { describe, it, expect, vi } from 'vitest';
import { cleanupJobResults } from './CleanupJobResults.js';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  };
});

function prismaWith(deleteMany: ReturnType<typeof vi.fn>): PrismaClient {
  return { jobResult: { deleteMany } } as unknown as PrismaClient;
}

describe('cleanupJobResults', () => {
  it('returns how many rows were deleted', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 4 });

    const result = await cleanupJobResults(prismaWith(deleteMany));

    expect(result.deletedCount).toBe(4);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('returns a zero count when nothing is due', async () => {
    const deleteMany = vi.fn().mockResolvedValue({ count: 0 });

    const result = await cleanupJobResults(prismaWith(deleteMany));

    expect(result.deletedCount).toBe(0);
  });

  it('rethrows a delete failure', async () => {
    const deleteMany = vi.fn().mockRejectedValue(new Error('Delete failed'));

    await expect(cleanupJobResults(prismaWith(deleteMany))).rejects.toThrow('Delete failed');
  });
});
