/**
 * enqueueOwnerChannelDelete unit tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import { JOB_PREFIXES, JobType } from '@tzurot/common-types/constants/queue';
import { enqueueOwnerChannelDelete } from './ownerChannelDeleteQueue.js';

function makeQueue(add: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({ id: 'job-1' })) {
  return { add } as unknown as Queue & { add: ReturnType<typeof vi.fn> };
}

const MSG_1 = '830000000000000001';
const MSG_2 = '830000000000000002';

describe('enqueueOwnerChannelDelete', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns true without adding a job when messageIds is empty', async () => {
    const queue = makeQueue();

    const result = await enqueueOwnerChannelDelete(queue, []);

    expect(result).toBe(true);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('returns false when no queue is available', async () => {
    const result = await enqueueOwnerChannelDelete(undefined, [MSG_1]);

    expect(result).toBe(false);
  });

  it('deduplicates messageIds and adds one validated job carrying the snowflakes', async () => {
    const queue = makeQueue();

    const result = await enqueueOwnerChannelDelete(queue, [MSG_1, MSG_2, MSG_1]);

    expect(result).toBe(true);
    expect(queue.add).toHaveBeenCalledTimes(1);
    const [name, data, opts] = queue.add.mock.calls[0] as [
      string,
      Record<string, unknown>,
      { jobId: string; attempts: number; backoff: { type: string; delay: number } },
    ];
    expect(name).toBe(JobType.OwnerChannelDelete);
    expect(data).toMatchObject({
      jobType: JobType.OwnerChannelDelete,
      messageIds: [MSG_1, MSG_2],
      responseDestination: { type: 'api' },
    });
    expect(opts.jobId.startsWith(JOB_PREFIXES.OWNER_CHANNEL_DELETE)).toBe(true);
    expect(opts.jobId).not.toContain(':');
    expect(opts).toMatchObject({
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
    });
  });

  it('chunks batches larger than 500 into multiple jobs', async () => {
    const queue = makeQueue();
    const ids = Array.from(
      { length: 501 },
      (_, i) => `83000000000000${String(i).padStart(4, '0')}`
    );

    const result = await enqueueOwnerChannelDelete(queue, ids);

    expect(result).toBe(true);
    expect(queue.add).toHaveBeenCalledTimes(2);
    expect((queue.add.mock.calls[0]?.[1] as { messageIds: string[] }).messageIds).toHaveLength(500);
    expect((queue.add.mock.calls[1]?.[1] as { messageIds: string[] }).messageIds).toHaveLength(1);
  });

  it('returns false and does not throw when queue.add rejects', async () => {
    const queue = makeQueue(vi.fn().mockRejectedValue(new Error('redis down')));

    await expect(enqueueOwnerChannelDelete(queue, [MSG_1])).resolves.toBe(false);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('returns false when one of multiple chunks fails but still attempts remaining chunks', async () => {
    const add = vi
      .fn()
      .mockRejectedValueOnce(new Error('redis blip'))
      .mockResolvedValueOnce({ id: 'job-2' });
    const queue = makeQueue(add);
    const ids = Array.from(
      { length: 501 },
      (_, i) => `83000000000000${String(i).padStart(4, '0')}`
    );

    const result = await enqueueOwnerChannelDelete(queue, ids);

    expect(result).toBe(false);
    expect(add).toHaveBeenCalledTimes(2);
  });

  describe('retry option', () => {
    it('retries with the same jobId and requestId and returns true when a retry succeeds', async () => {
      const add = vi
        .fn()
        .mockRejectedValueOnce(new Error('timed out'))
        .mockResolvedValue({ id: 'job-1' });
      const queue = makeQueue(add);

      const pending = enqueueOwnerChannelDelete(queue, [MSG_1], { retry: true });
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toBe(true);
      expect(add).toHaveBeenCalledTimes(2);
      const [firstOpts, secondOpts] = add.mock.calls.map(call => call[2] as { jobId: string });
      expect(secondOpts.jobId).toBe(firstOpts.jobId);
      expect(add.mock.calls[1]?.[1]).toEqual(add.mock.calls[0]?.[1]);
    });

    it('gives up after 3 tries spaced 1 s then 3 s apart and returns false', async () => {
      const add = vi.fn().mockRejectedValue(new Error('redis down'));
      const queue = makeQueue(add);

      const pending = enqueueOwnerChannelDelete(queue, [MSG_1], { retry: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(add).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(999);
      expect(add).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(add).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(2999);
      expect(add).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toBe(false);
      expect(add).toHaveBeenCalledTimes(3);
    });
  });
});
