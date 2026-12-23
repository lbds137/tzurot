import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { JobType } from '@tzurot/common-types/constants/queue';
import { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import { createOwnerAlertPublisher, type OwnerAlertPublisher } from './ownerAlertPublisher.js';
import { buildStuckAlert, runPendingMemorySweep } from './pendingMemorySweep.js';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import {
  createFakePendingMemoryPrisma,
  type FakePendingRow,
} from '../test/mocks/PendingMemoryPrisma.mock.js';
import {
  createFakeOwnerAlertQueue,
  createFakeOwnerAlertRedis,
} from '../test/mocks/OwnerAlertFakes.mock.js';

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const NOW = new Date('2030-06-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function row(
  id: string,
  ageDays: number,
  attempts: number,
  lastAttemptAgo: number | null
): FakePendingRow {
  return {
    id,
    text: `SECRET-CONVERSATION-TEXT-${id}`,
    metadata: {
      personaId: 'persona-123',
      personalityId: 'personality-123',
      personalityName: 'Test Personality',
      canonScope: 'global',
      createdAt: NOW.getTime(),
      channelId: 'channel-123',
    },
    attempts,
    createdAt: new Date(NOW.getTime() - ageDays * DAY),
    lastAttemptAt: lastAttemptAgo === null ? null : new Date(NOW.getTime() - lastAttemptAgo),
    error: null,
  };
}

/** An adapter for cases where no row is due for a retry. */
const idleAdapter = { addMemory: vi.fn() } as unknown as PgvectorMemoryAdapter;

describe('pending-memories sweep', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('pending-memories sweep enqueues a stuck alert through the real processor and publisher', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([
      row('stuck-10d', 10, 4, 8 * HOUR),
      row('expired-45d', 45, 4, 8 * HOUR),
      row('fresh-3d', 3, 1, 2 * HOUR),
    ]);
    const adapter = { addMemory: vi.fn().mockRejectedValue(new Error('embedding down')) };
    const fakeRedis = createFakeOwnerAlertRedis();
    const fakeQueue = createFakeOwnerAlertQueue();
    const processor = new PendingMemoryProcessor(
      fakePrisma.prisma,
      adapter as unknown as PgvectorMemoryAdapter
    );
    const ownerAlerts = createOwnerAlertPublisher({
      redis: fakeRedis.redis as unknown as Redis,
      queue: fakeQueue.queue as unknown as Queue,
    });

    const result = await runPendingMemorySweep({ pendingMemoryProcessor: processor, ownerAlerts });

    expect(fakePrisma.rows.map(r => r.id).sort()).toEqual(['fresh-3d', 'stuck-10d']);
    expect(adapter.addMemory).toHaveBeenCalledTimes(1);
    expect(result).toEqual(
      expect.objectContaining({ processed: 1, failed: 1, deleted: 1, stuckCount: 1 })
    );
    const windowStart = Math.floor(NOW.getTime() / (86400 * 1000));
    const jobId = `owner-alert-pending-memories-stuck-${windowStart}`;
    expect(fakeQueue.queue.add).toHaveBeenCalledTimes(1);
    expect(fakeQueue.queue.add).toHaveBeenCalledWith(
      JobType.OwnerAlert,
      {
        requestId: jobId,
        jobType: JobType.OwnerAlert,
        responseDestination: { type: 'api' },
        version: 1,
        alertKey: 'pending-memories-stuck',
        title: 'Failed memory stores are stuck',
        description: expect.stringContaining('1 pending memory has failed to store') as string,
        fields: [
          { name: 'Stuck rows', value: '1' },
          { name: 'Oldest stuck', value: '10 days old' },
        ],
      },
      { jobId }
    );
    expect(JSON.stringify(fakeQueue.added)).not.toContain('SECRET-CONVERSATION-TEXT');
  });

  it('publish failure does not fail the sweep', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([row('stuck-10d', 10, 4, 8 * HOUR)]);
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, idleAdapter);
    const ownerAlerts: OwnerAlertPublisher = {
      publish: vi.fn().mockRejectedValue(new Error('publisher exploded')),
    };

    const result = await runPendingMemorySweep({ pendingMemoryProcessor: processor, ownerAlerts });

    expect(result).toEqual(expect.objectContaining({ stuckCount: 1, deleted: 0 }));
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { stuckCount: 1 },
      'Stuck pending-memories alert failed'
    );
  });

  it('no alert when nothing is stuck', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([row('fresh-3d', 3, 1, 2 * HOUR)]);
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, idleAdapter);
    const publish = vi.fn().mockResolvedValue(true);

    const result = await runPendingMemorySweep({
      pendingMemoryProcessor: processor,
      ownerAlerts: { publish },
    });

    expect(result).toEqual(expect.objectContaining({ stuckCount: 0 }));
    expect(publish).not.toHaveBeenCalled();
  });

  it('deletes expired rows before counting stuck ones, even without a memory adapter', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([row('expired-45d', 45, 4, 8 * HOUR)]);
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, undefined);
    const publish = vi.fn().mockResolvedValue(true);

    await expect(
      runPendingMemorySweep({ pendingMemoryProcessor: processor, ownerAlerts: { publish } })
    ).rejects.toThrow('Pending memory sweep steps failed: process-pending');

    expect(fakePrisma.rows).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it('still publishes the stuck alert when earlier steps throw, then names them', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([row('stuck-10d', 10, 4, 8 * HOUR)]);
    const cause = new Error('query down');
    fakePrisma.delegate.findMany.mockRejectedValue(cause);
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, idleAdapter);
    const publish = vi.fn().mockResolvedValue(true);

    await expect(
      runPendingMemorySweep({ pendingMemoryProcessor: processor, ownerAlerts: { publish } })
    ).rejects.toMatchObject({
      message: 'Pending memory sweep steps failed: delete-expired, process-pending',
      cause,
    });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('a throwing backlog snapshot is a named step failure and still publishes the stuck alert', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([row('stuck-10d', 10, 4, 8 * HOUR)]);
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, idleAdapter);
    const cause = new Error('backlog query down');
    vi.spyOn(processor, 'getStats').mockRejectedValue(cause);
    const publish = vi.fn().mockResolvedValue(true);

    await expect(
      runPendingMemorySweep({ pendingMemoryProcessor: processor, ownerAlerts: { publish } })
    ).rejects.toMatchObject({
      message: 'Pending memory sweep steps failed: backlog-stats',
      cause,
    });
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe('buildStuckAlert', () => {
  it('uses plural wording and whole-day age', () => {
    const alert = buildStuckAlert(3, new Date(NOW.getTime() - 9.9 * DAY), NOW);

    expect(alert.description).toContain('3 pending memories have failed to store');
    expect(alert.description).toContain('retried for 7 days and deleted 30 days after creation');
    expect(alert.fields).toEqual([
      { name: 'Stuck rows', value: '3' },
      { name: 'Oldest stuck', value: '9 days old' },
    ]);
  });
});
