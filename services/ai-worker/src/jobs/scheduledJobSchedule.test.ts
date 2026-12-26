import { describe, it, expect, vi } from 'vitest';
import type { JobSchedulerJson, Queue } from 'bullmq';
import {
  SCHEDULED_JOBS,
  REPEATABLE_JOB_SCHEDULE,
} from '@tzurot/common-types/constants/scheduledJobs';
import { registerRepeatableJobs } from './scheduledJobSchedule.js';

type FakeScheduler = Pick<JobSchedulerJson, 'key' | 'name' | 'pattern'>;

/** Fake of the three BullMQ queue methods job-scheduler registration touches. */
function createFakeQueue(existing: FakeScheduler[] = []) {
  const upsertJobScheduler = vi.fn().mockResolvedValue({});
  const getJobSchedulers = vi.fn().mockResolvedValue(existing);
  const removeJobScheduler = vi.fn().mockResolvedValue(true);
  const queue = {
    upsertJobScheduler,
    getJobSchedulers,
    removeJobScheduler,
  } as unknown as Queue;
  return { queue, upsertJobScheduler, getJobSchedulers, removeJobScheduler };
}

describe('registerRepeatableJobs', () => {
  it('upserts every schedule row with its id, pattern, UTC tz, and job template', async () => {
    const { queue, upsertJobScheduler } = createFakeQueue();

    await registerRepeatableJobs(queue);

    expect(upsertJobScheduler).toHaveBeenCalledTimes(REPEATABLE_JOB_SCHEDULE.length);
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      expect(upsertJobScheduler).toHaveBeenCalledWith(
        name,
        { pattern, tz: 'UTC' },
        { name, data: {} }
      );
    }
  });

  it('removes an entry whose key is not a schedule name, by its key', async () => {
    const { queue, removeJobScheduler } = createFakeQueue([
      {
        key: 'cleanup-stuck-imports',
        name: 'cleanup-stuck-imports',
        pattern: '*/15 * * * *',
      },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeJobScheduler).toHaveBeenCalledTimes(1);
    expect(removeJobScheduler).toHaveBeenCalledWith('cleanup-stuck-imports');
  });

  it('removes an old hash-key entry even when it carries a current schedule name and pattern', async () => {
    const legacyHashKey = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const { queue, removeJobScheduler } = createFakeQueue([
      {
        key: legacyHashKey,
        name: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS,
        pattern: '0 * * * *',
      },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeJobScheduler).toHaveBeenCalledTimes(1);
    expect(removeJobScheduler).toHaveBeenCalledWith(legacyHashKey);
  });

  it('keeps an entry keyed by a current schedule name', async () => {
    const { queue, removeJobScheduler } = createFakeQueue([
      {
        key: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS,
        name: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS,
        pattern: '0 * * * *',
      },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeJobScheduler).not.toHaveBeenCalled();
  });

  it('completes all upserts before the first removal', async () => {
    const { queue, upsertJobScheduler, getJobSchedulers, removeJobScheduler } = createFakeQueue([
      {
        key: 'stale-scheduler-key',
        name: 'stale-scheduler-key',
        pattern: '*/5 * * * *',
      },
    ]);

    await registerRepeatableJobs(queue);

    expect(upsertJobScheduler).toHaveBeenCalledTimes(REPEATABLE_JOB_SCHEDULE.length);
    expect(removeJobScheduler).toHaveBeenCalledTimes(1);
    const lastUpsertOrder = Math.max(...upsertJobScheduler.mock.invocationCallOrder);
    const getOrder = getJobSchedulers.mock.invocationCallOrder[0];
    const firstRemoveOrder = Math.min(...removeJobScheduler.mock.invocationCallOrder);
    expect(lastUpsertOrder).toBeLessThan(getOrder);
    expect(lastUpsertOrder).toBeLessThan(firstRemoveOrder);
  });
});
