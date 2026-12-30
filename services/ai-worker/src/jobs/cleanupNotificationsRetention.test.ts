/**
 * Tests for the notifications/feedback retention cleanup.
 *
 * The WHERE shapes are the whole job: the handled-only feedback filter and the
 * standing-DM / pending carve-outs are pinned exactly, alongside the best-effort
 * owner-channel deletion trigger.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import { CLEANUP_DEFAULTS } from '@tzurot/common-types/constants/timing';

const configOverrides = vi.hoisted(() => ({
  gatewayUrl: 'http://gateway.internal' as string | undefined,
  serviceSecret: 'test-internal-secret' as string | undefined,
}));

vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () =>
      actual.createTestConfig({
        GATEWAY_URL: configOverrides.gatewayUrl,
        INTERNAL_SERVICE_SECRET: configOverrides.serviceSecret,
      }),
  };
});

import { cleanupNotificationsRetention } from './cleanupNotificationsRetention.js';

const NOW = new Date('2026-07-16T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;

function makePrisma(
  feedbackRows: { id: string; ownerChannelMessageId: string | null }[] = [
    { id: 'fb-1', ownerChannelMessageId: '830000000000000001' },
    { id: 'fb-2', ownerChannelMessageId: null },
  ]
) {
  return {
    userFeedback: {
      findMany: vi.fn().mockResolvedValue(feedbackRows),
      deleteMany: vi.fn().mockResolvedValue({ count: feedbackRows.length }),
    },
    releaseDeliveryLog: { deleteMany: vi.fn().mockResolvedValue({ count: 7 }) },
  };
}

describe('cleanupNotificationsRetention', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    configOverrides.gatewayUrl = 'http://gateway.internal';
    configOverrides.serviceSecret = 'test-internal-secret';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('purges only HANDLED feedback older than the window (new rows kept forever) and queues non-null message IDs', async () => {
    const prisma = makePrisma();
    const deleteOwnerMessages = vi.fn().mockResolvedValue(true);

    const result = await cleanupNotificationsRetention(prisma as unknown as PrismaClient, {
      deleteOwnerMessages,
    });

    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith({
      where: {
        status: { in: ['read', 'archived'] },
        createdAt: {
          lt: new Date(NOW.getTime() - CLEANUP_DEFAULTS.DAYS_TO_KEEP_HANDLED_FEEDBACK * DAY_MS),
        },
      },
      select: { id: true, ownerChannelMessageId: true },
      orderBy: { id: 'asc' },
      take: 500,
    });
    expect(prisma.userFeedback.deleteMany).toHaveBeenCalledWith({
      where: { id: { in: ['fb-1', 'fb-2'] } },
    });
    expect(deleteOwnerMessages).toHaveBeenCalledTimes(1);
    expect(deleteOwnerMessages).toHaveBeenCalledWith(['830000000000000001']);
    expect(result).toEqual({
      feedbackDeleted: 2,
      feedbackMessagesQueued: 1,
      feedbackMessagesQueueFailed: 0,
      deliveriesDeleted: 7,
    });
  });

  it('skips deleteOwnerMessages when every deleted feedback row has null ownerChannelMessageId', async () => {
    const prisma = makePrisma([{ id: 'fb-null', ownerChannelMessageId: null }]);
    const deleteOwnerMessages = vi.fn().mockResolvedValue(true);

    const result = await cleanupNotificationsRetention(prisma as unknown as PrismaClient, {
      deleteOwnerMessages,
    });

    expect(deleteOwnerMessages).not.toHaveBeenCalled();
    expect(result).toEqual({
      feedbackDeleted: 1,
      feedbackMessagesQueued: 0,
      feedbackMessagesQueueFailed: 0,
      deliveriesDeleted: 7,
    });
  });

  it('logs and counts failures without throwing or blocking releaseDeliveryLog purge', async () => {
    const prisma = makePrisma([
      { id: 'fb-1', ownerChannelMessageId: '830000000000000001' },
      { id: 'fb-2', ownerChannelMessageId: '830000000000000002' },
    ]);
    const deleteOwnerMessages = vi.fn().mockResolvedValue(false);

    const result = await cleanupNotificationsRetention(prisma as unknown as PrismaClient, {
      deleteOwnerMessages,
    });

    expect(result).toEqual({
      feedbackDeleted: 2,
      feedbackMessagesQueued: 0,
      feedbackMessagesQueueFailed: 2,
      deliveriesDeleted: 7,
    });
    expect(prisma.releaseDeliveryLog.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('purges only SETTLED delivery rows — standing DMs and pending rows exempt', async () => {
    const prisma = makePrisma([]);
    await cleanupNotificationsRetention(prisma as unknown as PrismaClient, {
      deleteOwnerMessages: vi.fn(),
    });

    expect(prisma.releaseDeliveryLog.deleteMany).toHaveBeenCalledWith({
      where: {
        createdAt: {
          lt: new Date(NOW.getTime() - CLEANUP_DEFAULTS.DAYS_TO_KEEP_SETTLED_DELIVERIES * DAY_MS),
        },
        status: { not: 'pending' },
        NOT: { sentMessageId: { not: null }, messageDeletedAt: null },
      },
    });
  });

  it('default trigger POSTs to /api/internal/feedback/delete-owner-messages with service auth and degrades safely on failure', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ enqueued: true, count: 1 }), { status: 200 })
      );
    vi.stubGlobal('fetch', fetchMock);
    const prisma = makePrisma([{ id: 'fb-1', ownerChannelMessageId: '830000000000000001' }]);

    const okResult = await cleanupNotificationsRetention(prisma as unknown as PrismaClient);

    expect(fetchMock).toHaveBeenCalledWith(
      'http://gateway.internal/api/internal/feedback/delete-owner-messages',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'X-Service-Auth': 'test-internal-secret',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ messageIds: ['830000000000000001'] }),
      })
    );
    expect(okResult.feedbackMessagesQueued).toBe(1);
    expect(okResult.feedbackMessagesQueueFailed).toBe(0);

    fetchMock.mockRejectedValueOnce(new Error('network down'));
    const failResult = await cleanupNotificationsRetention(prisma as unknown as PrismaClient);
    expect(failResult.feedbackMessagesQueued).toBe(0);
    expect(failResult.feedbackMessagesQueueFailed).toBe(1);
    expect(failResult.deliveriesDeleted).toBe(7);
  });
});
