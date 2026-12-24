import { describe, it, expect, vi } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { SCHEDULED_JOBS } from '@tzurot/common-types/constants/scheduledJobs';
import { createOwnerAlertPublisher } from './ownerAlertPublisher.js';
import { runScheduledJob, type ScheduledJobRunDeps } from './scheduledJobRun.js';
import { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import { runPendingMemorySweep } from './pendingMemorySweep.js';
import type { PgvectorMemoryAdapter } from '../services/PgvectorMemoryAdapter.js';
import type { ScheduledJobHandler } from './scheduledJobDispatch.js';
import {
  createFakeOwnerAlertQueue,
  createFakeOwnerAlertRedis,
} from '../test/mocks/OwnerAlertFakes.mock.js';
import { createFakePendingMemoryPrisma } from '../test/mocks/PendingMemoryPrisma.mock.js';

const NOW = new Date('2030-06-15T12:00:00.000Z');
const JOB = SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS;
const HEALTH_KEY = `scheduled-job:health:${JOB}`;

/** Real publisher over fakes: the dedup window is part of what is tested. */
function setup(handler: ScheduledJobHandler) {
  const fakeRedis = createFakeOwnerAlertRedis();
  const fakeQueue = createFakeOwnerAlertQueue();
  const redis = fakeRedis.redis as unknown as Redis;
  const deps: ScheduledJobRunDeps = {
    handlers: { [JOB]: handler } as unknown as ScheduledJobRunDeps['handlers'],
    redis,
    ownerAlerts: createOwnerAlertPublisher({
      redis,
      queue: fakeQueue.queue as unknown as Queue,
      now: () => NOW,
    }),
    now: () => NOW,
  };
  return { deps, fakeRedis, added: fakeQueue.added };
}

async function runExpectingFailure(deps: ScheduledJobRunDeps, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await expect(runScheduledJob(deps, JOB)).rejects.toThrow('boom');
  }
}

const failing: ScheduledJobHandler = () => Promise.reject(new TypeError('boom secret-detail'));

describe('runScheduledJob', () => {
  it('alerts once after two failures in a row', async () => {
    const { deps, added } = setup(failing);

    await runExpectingFailure(deps, 1);
    expect(added).toHaveLength(0);
    await runExpectingFailure(deps, 1);

    expect(added).toHaveLength(1);
    expect(added[0].data).toMatchObject({
      alertKey: `scheduled-job:${JOB}`,
      fields: [
        { name: 'Failures in a row', value: '2' },
        { name: 'Error', value: 'TypeError' },
      ],
    });
    expect(JSON.stringify(added[0].data)).not.toContain('secret-detail');
  });

  it('does not alert for fail, succeed, fail', async () => {
    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce('ok')
      .mockRejectedValueOnce(new Error('boom'));
    const { deps, added } = setup(handler);

    await runExpectingFailure(deps, 1);
    await runScheduledJob(deps, JOB);
    await runExpectingFailure(deps, 1);

    expect(added).toHaveLength(0);
  });

  it('still alerts only once after ten failures in a row', async () => {
    const { deps, added } = setup(failing);

    await runExpectingFailure(deps, 10);

    expect(added).toHaveLength(1);
  });

  it('records a success and returns the handler result unchanged', async () => {
    const result = { swept: 3 };
    const { deps, fakeRedis } = setup(() => Promise.resolve(result));

    await expect(runScheduledJob(deps, JOB)).resolves.toBe(result);

    expect(fakeRedis.hashes.get(HEALTH_KEY)).toEqual({
      lastSuccessAt: String(NOW.getTime()),
      failStreak: '0',
    });
  });

  it('rethrows the original error', async () => {
    const original = new Error('boom');
    const { deps } = setup(() => Promise.reject(original));

    await expect(runScheduledJob(deps, JOB)).rejects.toBe(original);
  });

  it('records nothing for a job name with no handler', async () => {
    const { deps, fakeRedis } = setup(failing);

    await expect(runScheduledJob(deps, 'not-a-job')).resolves.toBeNull();

    expect(fakeRedis.hashes.size).toBe(0);
  });

  it('leaves the job outcome unchanged when Redis is down', async () => {
    const original = new Error('boom');
    const handler = vi.fn().mockResolvedValueOnce('ok').mockRejectedValueOnce(original);
    const { deps, fakeRedis, added } = setup(handler);
    fakeRedis.redis.hset.mockRejectedValue(new Error('redis down'));
    fakeRedis.redis.hincrby.mockRejectedValue(new Error('redis down'));

    await expect(runScheduledJob(deps, JOB)).resolves.toBe('ok');
    await expect(runScheduledJob(deps, JOB)).rejects.toBe(original);
    expect(added).toHaveLength(0);
  });

  it('names the cause class for a generic Error wrapping a TypeError, never a message', async () => {
    const wrapped = () =>
      Promise.reject(new Error('outer row text', { cause: new TypeError('inner row text') }));
    const { deps, added } = setup(wrapped);

    await expect(runScheduledJob(deps, JOB)).rejects.toThrow('outer row text');
    await expect(runScheduledJob(deps, JOB)).rejects.toThrow('outer row text');

    expect(added).toHaveLength(1);
    expect(added[0].data).toMatchObject({
      fields: [
        { name: 'Failures in a row', value: '2' },
        { name: 'Error', value: 'TypeError' },
      ],
    });
    const serialized = JSON.stringify(added[0].data);
    expect(serialized).not.toContain('outer row text');
    expect(serialized).not.toContain('inner row text');
  });

  it('keeps a specific error class as the alert name even when it has a cause', async () => {
    const specific = () =>
      Promise.reject(new RangeError('range row text', { cause: new TypeError('inner row text') }));
    const { deps, added } = setup(specific);

    await expect(runScheduledJob(deps, JOB)).rejects.toThrow('range row text');
    await expect(runScheduledJob(deps, JOB)).rejects.toThrow('range row text');

    expect(added).toHaveLength(1);
    expect(added[0].data).toMatchObject({
      fields: [
        { name: 'Failures in a row', value: '2' },
        { name: 'Error', value: 'RangeError' },
      ],
    });
  });
});

describe('runScheduledJob over the pending-memories sweep', () => {
  it('alerts once when the sweep main query throws twice', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([]);
    // The retry query is the one with no `select`; the expiry query has one.
    fakePrisma.delegate.findMany.mockImplementation((args: { select?: unknown }) =>
      args.select === undefined ? Promise.reject(new Error('boom')) : Promise.resolve([])
    );
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, {
      addMemory: vi.fn(),
    } as unknown as PgvectorMemoryAdapter);
    const { deps, added } = setup(failing);
    const job = SCHEDULED_JOBS.PROCESS_PENDING_MEMORIES;
    deps.handlers = {
      [job]: () =>
        runPendingMemorySweep({
          pendingMemoryProcessor: processor,
          ownerAlerts: deps.ownerAlerts,
        }),
    } as unknown as ScheduledJobRunDeps['handlers'];

    for (let i = 0; i < 2; i++) {
      await expect(runScheduledJob(deps, job)).rejects.toThrow(
        'Pending memory sweep steps failed: process-pending'
      );
    }

    expect(added.map(a => (a.data as { alertKey: string }).alertKey)).toEqual([
      `scheduled-job:${job}`,
    ]);
  });

  it('names the TypeError class in the alert when the sweep main query throws a TypeError', async () => {
    const fakePrisma = createFakePendingMemoryPrisma([]);
    fakePrisma.delegate.findMany.mockImplementation((args: { select?: unknown }) =>
      args.select === undefined
        ? Promise.reject(new TypeError('boom row text'))
        : Promise.resolve([])
    );
    const processor = new PendingMemoryProcessor(fakePrisma.prisma, {
      addMemory: vi.fn(),
    } as unknown as PgvectorMemoryAdapter);
    const { deps, added } = setup(failing);
    const job = SCHEDULED_JOBS.PROCESS_PENDING_MEMORIES;
    deps.handlers = {
      [job]: () =>
        runPendingMemorySweep({
          pendingMemoryProcessor: processor,
          ownerAlerts: deps.ownerAlerts,
        }),
    } as unknown as ScheduledJobRunDeps['handlers'];

    for (let i = 0; i < 2; i++) {
      await expect(runScheduledJob(deps, job)).rejects.toThrow(
        'Pending memory sweep steps failed: process-pending'
      );
    }

    expect(added).toHaveLength(1);
    expect(added[0].data).toMatchObject({
      fields: [
        { name: 'Failures in a row', value: '2' },
        { name: 'Error', value: 'TypeError' },
      ],
    });
  });
});
