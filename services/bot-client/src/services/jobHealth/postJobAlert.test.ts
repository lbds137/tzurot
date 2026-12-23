import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client, EmbedBuilder } from 'discord.js';
import type { Redis } from 'ioredis';
import { OWNER_ALERT_DEDUP_SECONDS } from '@tzurot/common-types/constants/queue';
import {
  buildJobFailingAlert,
  buildJobOverdueAlert,
} from '@tzurot/common-types/utils/scheduledJobHealth';
import { createFakeJobHealthRedis } from '../../test/mocks/jobHealthRedis.mock.js';
import { postJobAlert } from './postJobAlert.js';

const mockPostOwnerChannelEmbed = vi.fn();
vi.mock('../../utils/ownerChannel.js', () => ({
  postOwnerChannelEmbed: (...args: unknown[]) => mockPostOwnerChannelEmbed(...args),
}));

const client = {} as Client;
const NOW = new Date('2030-06-15T12:00:00.000Z');
const failing = buildJobFailingAlert('a-job', 2, 'TypeError');
const overdue = buildJobOverdueAlert(
  'a-job',
  { firstSeenAt: NOW, lastSuccessAt: null, failStreak: 0 },
  NOW
);

describe('postJobAlert', () => {
  let fake: ReturnType<typeof createFakeJobHealthRedis>;
  let redis: Redis;

  beforeEach(() => {
    vi.clearAllMocks();
    mockPostOwnerChannelEmbed.mockResolvedValue(true);
    fake = createFakeJobHealthRedis();
    redis = fake.redis as unknown as Redis;
  });

  it('posts the alert embed and sets the shared sentinel for the dedup window', async () => {
    await expect(postJobAlert(client, redis, failing)).resolves.toBe(true);

    const embed = mockPostOwnerChannelEmbed.mock.calls[0]?.[1] as EmbedBuilder;
    expect(embed.toJSON().title).toContain('Scheduled job failing: a-job');
    expect(fake.redis.set).toHaveBeenCalledWith(
      'owner-alert:sent:scheduled-job:a-job',
      '1',
      'EX',
      OWNER_ALERT_DEDUP_SECONDS
    );
  });

  it('shares one marker between the failing and the overdue alert for a job', async () => {
    await postJobAlert(client, redis, failing);

    await expect(postJobAlert(client, redis, overdue)).resolves.toBe(false);
    expect(mockPostOwnerChannelEmbed).toHaveBeenCalledTimes(1);
  });

  it('does not set the marker when delivery fails, so the next call tries again', async () => {
    mockPostOwnerChannelEmbed.mockResolvedValueOnce(false);

    await expect(postJobAlert(client, redis, overdue)).resolves.toBe(false);
    expect(fake.store.size).toBe(0);

    await expect(postJobAlert(client, redis, overdue)).resolves.toBe(true);
    expect(mockPostOwnerChannelEmbed).toHaveBeenCalledTimes(2);
  });
});
