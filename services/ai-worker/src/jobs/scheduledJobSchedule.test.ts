import { describe, it, expect, vi } from 'vitest';
import type { Queue } from 'bullmq';
import {
  SCHEDULED_JOBS,
  REPEATABLE_JOB_SCHEDULE,
} from '@tzurot/common-types/constants/scheduledJobs';
import { registerRepeatableJobs } from './scheduledJobSchedule.js';

interface FakeRepeatable {
  name: string;
  pattern: string | null;
  key: string;
}

/** Fake of the two BullMQ queue methods registration touches. */
function createFakeQueue(existing: FakeRepeatable[] = []) {
  const add = vi.fn().mockResolvedValue({});
  const getRepeatableJobs = vi.fn().mockResolvedValue(existing);
  const removeRepeatableByKey = vi.fn().mockResolvedValue(true);
  const queue = { add, getRepeatableJobs, removeRepeatableByKey } as unknown as Queue;
  return { queue, add, removeRepeatableByKey };
}

describe('registerRepeatableJobs', () => {
  it('adds every schedule row with its pattern and jobId', async () => {
    const { queue, add } = createFakeQueue();

    await registerRepeatableJobs(queue);

    expect(add).toHaveBeenCalledTimes(REPEATABLE_JOB_SCHEDULE.length);
    for (const { name, pattern } of REPEATABLE_JOB_SCHEDULE) {
      expect(add).toHaveBeenCalledWith(name, {}, { repeat: { pattern }, jobId: name });
    }
  });

  it('removes an entry whose name has left the schedule, by its key', async () => {
    const { queue, removeRepeatableByKey } = createFakeQueue([
      { name: 'cleanup-stuck-imports', pattern: '*/15 * * * *', key: 'key-stuck-imports' },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeRepeatableByKey).toHaveBeenCalledWith('key-stuck-imports');
  });

  it('removes an entry with a current name but an old pattern', async () => {
    const { queue, removeRepeatableByKey } = createFakeQueue([
      { name: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS, pattern: '5 * * * *', key: 'key-old-cron' },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeRepeatableByKey).toHaveBeenCalledWith('key-old-cron');
  });

  it('keeps an entry that matches both its name and its pattern', async () => {
    const { queue, removeRepeatableByKey } = createFakeQueue([
      { name: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS, pattern: '0 * * * *', key: 'key-current' },
    ]);

    await registerRepeatableJobs(queue);

    expect(removeRepeatableByKey).not.toHaveBeenCalled();
  });
});
