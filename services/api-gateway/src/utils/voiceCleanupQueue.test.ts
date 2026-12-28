/**
 * enqueueVoiceCleanup unit tests
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Queue } from 'bullmq';
import { JOB_PREFIXES, JobType } from '@tzurot/common-types/constants/queue';
import { enqueueVoiceCleanup } from './voiceCleanupQueue.js';

function makeQueue(add: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({ id: 'job-1' })) {
  return { add } as unknown as Queue & { add: ReturnType<typeof vi.fn> };
}

describe('enqueueVoiceCleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns true without adding a job when there are no slugs', async () => {
    const queue = makeQueue();

    const result = await enqueueVoiceCleanup(queue, []);

    expect(result).toBe(true);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('returns false when no queue is available', async () => {
    const result = await enqueueVoiceCleanup(undefined, ['alpha']);

    expect(result).toBe(false);
  });

  it('adds one voice-cleanup job carrying the slugs and no key or user data', async () => {
    const queue = makeQueue();

    const result = await enqueueVoiceCleanup(queue, ['alpha', 'beta']);

    expect(result).toBe(true);
    expect(queue.add).toHaveBeenCalledTimes(1);
    const [name, data] = queue.add.mock.calls[0] as [string, Record<string, unknown>];
    expect(name).toBe(JobType.VoiceCleanup);
    expect(data).toMatchObject({
      jobType: JobType.VoiceCleanup,
      slugs: ['alpha', 'beta'],
      responseDestination: { type: 'api' },
    });
    expect(data).not.toHaveProperty('version');
    expect(data).not.toHaveProperty('userId');
  });

  it('sets the per-job attempts, backoff and first-run delay', async () => {
    const queue = makeQueue();

    await enqueueVoiceCleanup(queue, ['alpha']);

    const opts = queue.add.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts).toMatchObject({
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
      delay: 60_000,
    });
  });

  it('mints a prefixed job id that never contains a colon or the slug', async () => {
    const queue = makeQueue();

    await enqueueVoiceCleanup(queue, ['alpha']);

    const jobId = (queue.add.mock.calls[0]?.[2] as { jobId: string }).jobId;
    expect(jobId.startsWith(JOB_PREFIXES.VOICE_CLEANUP)).toBe(true);
    expect(jobId).not.toContain(':');
    expect(jobId).not.toContain('alpha');
  });

  it('gives a second event for the same slug a different job id', async () => {
    const queue = makeQueue();

    await enqueueVoiceCleanup(queue, ['alpha']);
    await enqueueVoiceCleanup(queue, ['alpha']);

    const first = (queue.add.mock.calls[0]?.[2] as { jobId: string }).jobId;
    const second = (queue.add.mock.calls[1]?.[2] as { jobId: string }).jobId;
    expect(first).not.toBe(second);
  });

  it('returns false and does not throw when the queue add rejects', async () => {
    const queue = makeQueue(vi.fn().mockRejectedValue(new Error('redis down')));

    await expect(enqueueVoiceCleanup(queue, ['alpha'])).resolves.toBe(false);
  });

  describe('retry option', () => {
    it('with retry, a first add that rejects and a second that lands is true, under one jobId and payload', async () => {
      const add = vi
        .fn()
        .mockRejectedValueOnce(new Error('timed out'))
        .mockResolvedValue({ id: 'job-1' });
      const queue = makeQueue(add);

      const pending = enqueueVoiceCleanup(queue, ['alpha'], { retry: true });
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toBe(true);
      expect(add).toHaveBeenCalledTimes(2);
      const [firstOpts, secondOpts] = add.mock.calls.map(call => call[2] as { jobId: string });
      expect(secondOpts.jobId).toBe(firstOpts.jobId);
      expect(add.mock.calls[1]?.[1]).toEqual(add.mock.calls[0]?.[1]);
    });

    it('with retry, three rejects give false after three adds, 1 s then 3 s apart', async () => {
      const add = vi.fn().mockRejectedValue(new Error('redis down'));
      const queue = makeQueue(add);

      const pending = enqueueVoiceCleanup(queue, ['alpha'], { retry: true });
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

    it('without the option, a rejected add is tried once and gives false', async () => {
      const add = vi.fn().mockRejectedValue(new Error('redis down'));
      const queue = makeQueue(add);

      await expect(enqueueVoiceCleanup(queue, ['alpha'])).resolves.toBe(false);
      expect(add).toHaveBeenCalledTimes(1);
    });
  });
});
