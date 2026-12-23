import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Client, EmbedBuilder } from 'discord.js';
import type { Redis } from 'ioredis';
import { WATCHED_JOBS } from '@tzurot/common-types/constants/scheduledJobs';
import { recordJobSuccess } from '@tzurot/common-types/utils/scheduledJobHealth';
import { createFakeJobHealthRedis } from '../../test/mocks/jobHealthRedis.mock.js';
import {
  runJobOverdueTick,
  startJobOverdueScheduler,
  stopJobOverdueScheduler,
} from './JobOverdueScheduler.js';

const mockPostOwnerChannelEmbed = vi.fn();
vi.mock('../../utils/ownerChannel.js', () => ({
  postOwnerChannelEmbed: (...args: unknown[]) => mockPostOwnerChannelEmbed(...args),
}));

const client = {} as Client;
const NOW = new Date('2030-06-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const STALE_JOB = 'cleanup-diagnostic-logs';

function postedTitles(): string[] {
  return mockPostOwnerChannelEmbed.mock.calls.map(
    call => (call[1] as EmbedBuilder).toJSON().title ?? ''
  );
}

describe('JobOverdueScheduler', () => {
  let fake: ReturnType<typeof createFakeJobHealthRedis>;
  let redis: Redis;

  /** Stamp every watched job as just succeeded, except the ones named. */
  async function succeedAll(except: string[] = []): Promise<void> {
    for (const { name } of WATCHED_JOBS) {
      if (!except.includes(name)) {
        await recordJobSuccess(redis, name, new Date());
      }
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    mockPostOwnerChannelEmbed.mockResolvedValue(true);
    fake = createFakeJobHealthRedis();
    redis = fake.redis as unknown as Redis;
  });

  afterEach(() => {
    stopJobOverdueScheduler();
    vi.useRealTimers();
  });

  it('posts once for an overdue job, and nothing on the next tick', async () => {
    await succeedAll([STALE_JOB]);
    await recordJobSuccess(redis, STALE_JOB, new Date(NOW.getTime() - 3 * HOUR));

    await runJobOverdueTick(client, redis);
    await runJobOverdueTick(client, redis);

    expect(postedTitles()).toEqual([expect.stringContaining(STALE_JOB)]);
  });

  it('tries again on the next tick when the post is not delivered', async () => {
    await succeedAll([STALE_JOB]);
    await recordJobSuccess(redis, STALE_JOB, new Date(NOW.getTime() - 3 * HOUR));
    mockPostOwnerChannelEmbed.mockResolvedValueOnce(false);

    await runJobOverdueTick(client, redis);
    await runJobOverdueTick(client, redis);
    await runJobOverdueTick(client, redis);

    expect(mockPostOwnerChannelEmbed).toHaveBeenCalledTimes(2);
  });

  it('waits out the limit for a job with no record at all', async () => {
    await succeedAll([STALE_JOB]);

    await runJobOverdueTick(client, redis);
    expect(mockPostOwnerChannelEmbed).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(NOW.getTime() + 2 * HOUR + 1));
    await succeedAll([STALE_JOB]);
    await runJobOverdueTick(client, redis);

    expect(postedTitles()).toEqual([expect.stringContaining(STALE_JOB)]);
  });

  it('carries on past a job whose check throws, and resolves', async () => {
    await succeedAll([STALE_JOB]);
    await recordJobSuccess(redis, STALE_JOB, new Date(NOW.getTime() - 3 * HOUR));
    fake.redis.hsetnx.mockRejectedValueOnce(new Error('redis down'));

    await expect(runJobOverdueTick(client, redis)).resolves.toBeUndefined();

    expect(fake.redis.hsetnx).toHaveBeenCalledTimes(WATCHED_JOBS.length);
    expect(postedTitles()).toEqual([expect.stringContaining(STALE_JOB)]);
  });

  it('first ticks 60 seconds after start, then every 15 minutes', async () => {
    startJobOverdueScheduler(client, redis);

    await vi.advanceTimersByTimeAsync(59_999);
    expect(fake.redis.hgetall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.redis.hgetall).toHaveBeenCalledTimes(WATCHED_JOBS.length);
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
    expect(fake.redis.hgetall).toHaveBeenCalledTimes(2 * WATCHED_JOBS.length);
  });
});
