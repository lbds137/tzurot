import { describe, it, expect, vi } from 'vitest';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { JobType } from '@tzurot/common-types/constants/queue';
import {
  createOwnerAlertPublisher,
  OWNER_ALERT_DEDUP_SECONDS,
  type OwnerAlertInput,
} from './ownerAlertPublisher.js';
import {
  createFakeOwnerAlertQueue,
  createFakeOwnerAlertRedis,
} from '../test/mocks/OwnerAlertFakes.mock.js';

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
  };
});

const NOW = new Date('2030-06-15T12:00:00.000Z');
const WINDOW_START = Math.floor(NOW.getTime() / (OWNER_ALERT_DEDUP_SECONDS * 1000));

const ALERT = {
  alertKey: 'pending-memories-stuck',
  title: 'Failed memory stores are stuck',
  description: 'Some rows are stuck.',
  fields: [{ name: 'Stuck rows', value: '3' }],
} satisfies OwnerAlertInput;

function setup(): {
  publisher: ReturnType<typeof createOwnerAlertPublisher>;
  fakeRedis: ReturnType<typeof createFakeOwnerAlertRedis>;
  fakeQueue: ReturnType<typeof createFakeOwnerAlertQueue>;
} {
  const fakeRedis = createFakeOwnerAlertRedis();
  const fakeQueue = createFakeOwnerAlertQueue();
  const publisher = createOwnerAlertPublisher({
    redis: fakeRedis.redis as unknown as Redis,
    queue: fakeQueue.queue as unknown as Queue,
    now: () => NOW,
  });
  return { publisher, fakeRedis, fakeQueue };
}

describe('createOwnerAlertPublisher', () => {
  it('claims the sentinel with EX and NX, then enqueues the validated payload', async () => {
    const { publisher, fakeRedis, fakeQueue } = setup();

    expect(await publisher.publish(ALERT)).toBe(true);

    expect(fakeRedis.redis.set).toHaveBeenCalledWith(
      'owner-alert:sent:pending-memories-stuck',
      '1',
      'EX',
      86400,
      'NX'
    );
    const jobId = `owner-alert-pending-memories-stuck-${WINDOW_START}`;
    expect(fakeQueue.queue.add).toHaveBeenCalledWith(
      JobType.OwnerAlert,
      {
        requestId: jobId,
        jobType: JobType.OwnerAlert,
        responseDestination: { type: 'api' },
        version: 1,
        alertKey: 'pending-memories-stuck',
        title: 'Failed memory stores are stuck',
        description: 'Some rows are stuck.',
        fields: [{ name: 'Stuck rows', value: '3' }],
      },
      { jobId }
    );
  });

  it('second publish within the window returns false and does not enqueue', async () => {
    const { publisher, fakeQueue } = setup();

    expect(await publisher.publish(ALERT)).toBe(true);
    expect(await publisher.publish(ALERT)).toBe(false);

    expect(fakeQueue.added).toHaveLength(1);
  });

  it('fail-open: redis.set rejects → publish still enqueues', async () => {
    const { publisher, fakeRedis, fakeQueue } = setup();
    fakeRedis.redis.set.mockRejectedValueOnce(new Error('redis down'));

    expect(await publisher.publish(ALERT)).toBe(true);

    const jobId = `owner-alert-pending-memories-stuck-${WINDOW_START}`;
    expect(fakeQueue.queue.add).toHaveBeenCalledWith(
      JobType.OwnerAlert,
      expect.objectContaining({ alertKey: 'pending-memories-stuck', requestId: jobId }),
      { jobId }
    );
  });

  it('invalid payload (empty title) is not enqueued and releases the sentinel', async () => {
    const { publisher, fakeRedis, fakeQueue } = setup();

    expect(await publisher.publish({ ...ALERT, title: '' })).toBe(false);

    expect(fakeQueue.queue.add).not.toHaveBeenCalled();
    expect(fakeRedis.redis.del).toHaveBeenCalledWith('owner-alert:sent:pending-memories-stuck');
    expect(fakeRedis.store.size).toBe(0);
  });

  it('enqueue failure resolves false (never throws) and releases the sentinel', async () => {
    const { publisher, fakeRedis, fakeQueue } = setup();
    fakeQueue.queue.add.mockRejectedValueOnce(new Error('queue down'));

    expect(await publisher.publish(ALERT)).toBe(false);

    expect(fakeRedis.store.size).toBe(0);
    expect(await publisher.publish(ALERT)).toBe(true);
  });

  it('keeps colons in the alert key out of the job id', async () => {
    const { publisher, fakeQueue } = setup();

    await publisher.publish({ ...ALERT, alertKey: 'a:b' });

    expect(fakeQueue.queue.add).toHaveBeenCalledWith(JobType.OwnerAlert, expect.anything(), {
      jobId: `owner-alert-a-b-${WINDOW_START}`,
    });
  });

  it('defaults fields to an empty array', async () => {
    const { publisher, fakeQueue } = setup();
    const { fields: _fields, ...withoutFields } = ALERT;

    await publisher.publish(withoutFields);

    expect(fakeQueue.added[0]?.data).toEqual(expect.objectContaining({ fields: [] }));
  });
});
