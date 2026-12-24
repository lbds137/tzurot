/**
 * Component Test: which job results the hourly cleanup removes
 *
 * REAL: Prisma over PGLite. The windows are the shipped defaults.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@tzurot/common-types/services/prisma';
import { createTestPGlite, loadPGliteSchema } from '@tzurot/test-utils';
import { cleanupJobResults } from './CleanupJobResults.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const ago = (ms: number): Date => new Date(Date.now() - ms);

describe('cleanupJobResults (component, PGLite)', () => {
  let prisma: PrismaClient;
  let pglite: PGlite;

  beforeAll(async () => {
    pglite = createTestPGlite();
    await pglite.exec(loadPGliteSchema());
    prisma = new PrismaClient({ adapter: new PrismaPGlite(pglite) }) as PrismaClient;
  }, 30000);

  beforeEach(async () => {
    await prisma.jobResult.deleteMany({});
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await pglite.close();
  }, 30000);

  async function seed(row: {
    jobId?: string;
    status: 'PENDING_DELIVERY' | 'DELIVERED';
    createdAt: Date;
    deliveredAt?: Date;
  }): Promise<void> {
    await prisma.jobResult.create({
      data: { jobId: 'job', requestId: 'req', result: {}, ...row },
    });
  }

  it('counts the never-delivered rows apart from the delivered ones it removes', async () => {
    await seed({ jobId: 'old-pending-1', status: 'PENDING_DELIVERY', createdAt: ago(8 * DAY_MS) });
    await seed({ jobId: 'old-pending-2', status: 'PENDING_DELIVERY', createdAt: ago(9 * DAY_MS) });
    // Old enough to fall under the max-age window too, so only the status
    // filter stops the undelivered sweep from counting it.
    await seed({
      jobId: 'old-delivered',
      status: 'DELIVERED',
      createdAt: ago(9 * DAY_MS),
      deliveredAt: ago(8 * DAY_MS),
    });
    await seed({ jobId: 'fresh-pending', status: 'PENDING_DELIVERY', createdAt: ago(HOUR_MS) });

    const result = await cleanupJobResults(prisma);

    expect(result.undeliveredCount).toBe(2);
    expect(result.deletedCount).toBe(3);
    const survivors = await prisma.jobResult.findMany({ select: { jobId: true } });
    expect(survivors.map(row => row.jobId)).toEqual(['fresh-pending']);
  });

  it.each([
    {
      label: 'a result delivered 25 hours ago',
      status: 'DELIVERED' as const,
      createdAge: 26 * HOUR_MS,
      deliveredAge: 25 * HOUR_MS,
      survives: false,
    },
    {
      label: 'a result delivered 23 hours ago',
      status: 'DELIVERED' as const,
      createdAge: 24 * HOUR_MS,
      deliveredAge: 23 * HOUR_MS,
      survives: true,
    },
    {
      label: 'an undelivered result 8 days old',
      status: 'PENDING_DELIVERY' as const,
      createdAge: 8 * DAY_MS,
      deliveredAge: undefined,
      survives: false,
    },
    {
      label: 'an undelivered result 6 days old',
      status: 'PENDING_DELIVERY' as const,
      createdAge: 6 * DAY_MS,
      deliveredAge: undefined,
      survives: true,
    },
  ])('$label survives: $survives', async ({ status, createdAge, deliveredAge, survives }) => {
    await seed({
      status,
      createdAt: ago(createdAge),
      deliveredAt: deliveredAge === undefined ? undefined : ago(deliveredAge),
    });

    const result = await cleanupJobResults(prisma);

    expect(await prisma.jobResult.count()).toBe(survives ? 1 : 0);
    expect(result.deletedCount).toBe(survives ? 0 : 1);
  });
});
