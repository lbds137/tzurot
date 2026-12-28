/**
 * Tests for the release-broadcast supersession helpers.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import {
  NON_DELIVERY_ERROR_CODES,
  SUPERSEDED_ERROR_CODE,
  notSupersededDeliveryFilter,
  reopenSupersededSafeDeliveries,
  terminalizeSupersededRows,
  type PendingRecipientRow,
} from './releaseSupersession.js';

const NOW = new Date('2026-07-15T12:00:00Z');
const RELEASE_CREATED_AT = new Date('2026-07-15T07:00:00Z');
const OLDER_RELEASE_CREATED_AT = new Date('2026-07-15T04:00:00Z');

describe('releaseSupersession constants', () => {
  it('includes opted_out and superseded in NON_DELIVERY_ERROR_CODES', () => {
    expect(SUPERSEDED_ERROR_CODE).toBe('superseded');
    expect(NON_DELIVERY_ERROR_CODES).toEqual(['opted_out', 'superseded']);
  });
});

describe('notSupersededDeliveryFilter', () => {
  it('excludes users with any delivery row on a release created strictly after releaseCreatedAt', () => {
    expect(notSupersededDeliveryFilter(RELEASE_CREATED_AT)).toEqual({
      user: {
        releaseDeliveries: {
          none: {
            release: { createdAt: { gt: RELEASE_CREATED_AT } },
          },
        },
      },
    });
  });
});

describe('reopenSupersededSafeDeliveries', () => {
  function makePrisma(overrides: {
    candidates?: { id: string; createdAt: Date }[];
    announcementCounts?: number[];
    rowCounts?: number[];
  }) {
    const announcementUpdate = vi.fn();
    for (const count of overrides.announcementCounts ?? [1]) {
      announcementUpdate.mockResolvedValueOnce({ count });
    }
    const rowUpdate = vi.fn();
    for (const count of overrides.rowCounts ?? [1]) {
      rowUpdate.mockResolvedValueOnce({ count });
    }
    return {
      releaseAnnouncement: {
        findMany: vi
          .fn()
          .mockResolvedValue(
            overrides.candidates ?? [{ id: 'release-1', createdAt: RELEASE_CREATED_AT }]
          ),
        updateMany: announcementUpdate,
      },
      releaseDeliveryLog: {
        updateMany: rowUpdate,
      },
    };
  }

  it('returns zero counts and skips updateMany when there are no candidate releases', async () => {
    const prisma = makePrisma({ candidates: [] });
    const candidateWhere = { createdAt: { lt: NOW } };

    const result = await reopenSupersededSafeDeliveries(prisma as unknown as PrismaClient, {
      candidateWhere,
      owed: { status: 'failed_transient' },
      rowUpdateData: { status: 'pending', errorCode: null },
      take: 10,
    });

    expect(result).toEqual({ announcementsReopened: 0, rowsReopened: 0 });
    expect(prisma.releaseAnnouncement.findMany).toHaveBeenCalledWith({
      where: candidateWhere,
      select: { id: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    expect(prisma.releaseAnnouncement.updateMany).not.toHaveBeenCalled();
    expect(prisma.releaseDeliveryLog.updateMany).not.toHaveBeenCalled();
  });

  it('updates announcement before rows and applies each candidate createdAt independently', async () => {
    const prisma = makePrisma({
      candidates: [
        { id: 'release-newer', createdAt: RELEASE_CREATED_AT },
        { id: 'release-older', createdAt: OLDER_RELEASE_CREATED_AT },
      ],
      announcementCounts: [1, 0],
      rowCounts: [2, 1],
    });
    const owed = { status: 'failed_transient' as const };
    const rowUpdateData = { status: 'pending' as const, errorCode: null };

    const result = await reopenSupersededSafeDeliveries(prisma as unknown as PrismaClient, {
      candidateWhere: { deliveries: { some: owed } },
      owed,
      rowUpdateData,
      take: 5,
    });

    expect(result).toEqual({ announcementsReopened: 1, rowsReopened: 3 });

    // Crash ordering: announcement update always precedes its row update.
    expect(prisma.releaseAnnouncement.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.releaseDeliveryLog.updateMany.mock.invocationCallOrder[0]
    );
    expect(prisma.releaseAnnouncement.updateMany.mock.invocationCallOrder[1]).toBeLessThan(
      prisma.releaseDeliveryLog.updateMany.mock.invocationCallOrder[1]
    );

    expect(prisma.releaseAnnouncement.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        id: 'release-newer',
        completedAt: { not: null },
        deliveries: { some: { ...owed, ...notSupersededDeliveryFilter(RELEASE_CREATED_AT) } },
      },
      data: { completedAt: null },
    });
    expect(prisma.releaseDeliveryLog.updateMany).toHaveBeenNthCalledWith(1, {
      where: {
        releaseId: 'release-newer',
        ...owed,
        ...notSupersededDeliveryFilter(RELEASE_CREATED_AT),
      },
      data: rowUpdateData,
    });

    // Second candidate uses its own createdAt, and still updates rows even when
    // the announcement update returns 0 (already incomplete).
    expect(prisma.releaseAnnouncement.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        id: 'release-older',
        completedAt: { not: null },
        deliveries: { some: { ...owed, ...notSupersededDeliveryFilter(OLDER_RELEASE_CREATED_AT) } },
      },
      data: { completedAt: null },
    });
    expect(prisma.releaseDeliveryLog.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        releaseId: 'release-older',
        ...owed,
        ...notSupersededDeliveryFilter(OLDER_RELEASE_CREATED_AT),
      },
      data: rowUpdateData,
    });
  });
});

describe('terminalizeSupersededRows', () => {
  const PENDING_ROWS: PendingRecipientRow[] = [
    { id: 'row-a', userId: 'user-a', user: { discordId: '111' } },
    { id: 'row-b', userId: 'user-b', user: { discordId: '222' } },
  ];

  function makePrisma(overrides: { supersededUserIds?: string[]; updateCount?: number }) {
    return {
      releaseDeliveryLog: {
        findMany: vi
          .fn()
          .mockResolvedValue((overrides.supersededUserIds ?? []).map(userId => ({ userId }))),
        updateMany: vi.fn().mockResolvedValue({ count: overrides.updateCount ?? 0 }),
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns empty without querying Prisma when pendingRows is empty', async () => {
    const prisma = makePrisma({});

    const result = await terminalizeSupersededRows(
      prisma as unknown as PrismaClient,
      RELEASE_CREATED_AT,
      []
    );

    expect(result).toEqual({ stillEligible: [], supersededCount: 0 });
    expect(prisma.releaseDeliveryLog.findMany).not.toHaveBeenCalled();
    expect(prisma.releaseDeliveryLog.updateMany).not.toHaveBeenCalled();
  });

  it('leaves all rows eligible and skips updateMany when no user has a newer release row', async () => {
    const prisma = makePrisma({ supersededUserIds: [] });

    const result = await terminalizeSupersededRows(
      prisma as unknown as PrismaClient,
      RELEASE_CREATED_AT,
      PENDING_ROWS
    );

    expect(result).toEqual({ stillEligible: PENDING_ROWS, supersededCount: 0 });
    expect(prisma.releaseDeliveryLog.findMany).toHaveBeenCalledWith({
      where: {
        userId: { in: ['user-a', 'user-b'] },
        release: { createdAt: { gt: RELEASE_CREATED_AT } },
      },
      select: { userId: true },
      distinct: ['userId'],
      take: 2,
    });
    expect(prisma.releaseDeliveryLog.updateMany).not.toHaveBeenCalled();
  });

  it('terminalizes only superseded rows with a pending guard and reports the real update count', async () => {
    const prisma = makePrisma({ supersededUserIds: ['user-b'], updateCount: 1 });

    const result = await terminalizeSupersededRows(
      prisma as unknown as PrismaClient,
      RELEASE_CREATED_AT,
      PENDING_ROWS
    );

    expect(result).toEqual({ stillEligible: [PENDING_ROWS[0]], supersededCount: 1 });
    expect(prisma.releaseDeliveryLog.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-b'] }, status: 'pending' },
      data: {
        status: 'failed_permanent',
        errorCode: SUPERSEDED_ERROR_CODE,
        attemptedAt: NOW,
      },
    });
  });

  it('reports the real UPDATE count when a live worker transitions a row before terminalization', async () => {
    const prisma = makePrisma({ supersededUserIds: ['user-b'], updateCount: 0 });

    const result = await terminalizeSupersededRows(
      prisma as unknown as PrismaClient,
      RELEASE_CREATED_AT,
      PENDING_ROWS
    );

    expect(result).toEqual({ stillEligible: [PENDING_ROWS[0]], supersededCount: 0 });
  });
});
