/**
 * Tests for the owner-alert worker: schema gate -> ONE owner-channel embed,
 * escaped and clamped to Discord's caps, with the post-or-throw delivery rule.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client } from 'discord.js';
import type { Job } from 'bullmq';
import { JobType, OWNER_ALERT_QUEUE_NAME } from '@tzurot/common-types/constants/queue';
import type { OwnerAlertJobData } from '@tzurot/common-types/types/jobs';

const mockLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return { ...actual, createLogger: () => mockLogger };
});

const postOwnerChannelEmbedMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ownerChannel.js', () => ({
  postOwnerChannelEmbed: postOwnerChannelEmbedMock,
}));

const configOverrides = vi.hoisted(() => ({
  feedbackChannelId: undefined as string | undefined,
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () =>
      actual.createTestConfig({
        REDIS_URL: 'redis://localhost:6379',
        FEEDBACK_CHANNEL_ID: configOverrides.feedbackChannelId,
      }),
  };
});

const WorkerCtor = vi.hoisted(() => vi.fn());
vi.mock('bullmq', () => ({ Worker: WorkerCtor }));

const { buildOwnerAlertEmbed, createOwnerAlertProcessor, setupOwnerAlertWorker } =
  await import('./setupOwnerAlertWorker.js');

const PAYLOAD = {
  requestId: 'owner-alert-pending-memories-stuck-1',
  jobType: JobType.OwnerAlert,
  responseDestination: { type: 'api' },
  alertKey: 'pending-memories-stuck',
  title: 'Failed memory stores are stuck',
  description: 'Some memories could not be stored.',
  fields: [{ name: 'Stuck rows', value: '3' }],
} satisfies Record<string, unknown>;

function asJob(data: unknown): Job {
  return { id: 'job-1', data } as unknown as Job;
}

describe('createOwnerAlertProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configOverrides.feedbackChannelId = undefined;
    postOwnerChannelEmbedMock.mockResolvedValue(true);
  });

  it('posts ONE embed carrying the alert title, description and fields', async () => {
    const client = {} as unknown as Client;
    const result = await createOwnerAlertProcessor({ client })(asJob(PAYLOAD));

    expect(result).toEqual({ posted: true, alertKey: 'pending-memories-stuck' });
    expect(postOwnerChannelEmbedMock).toHaveBeenCalledTimes(1);
    expect(postOwnerChannelEmbedMock.mock.calls[0][0]).toBe(client);
    const json = (
      postOwnerChannelEmbedMock.mock.calls[0][1] as {
        toJSON: () => { title?: string; description?: string; fields?: unknown[] };
      }
    ).toJSON();
    expect(json.title).toContain('Failed memory stores are stuck');
    expect(json.description).toBe('Some memories could not be stored.');
    expect(json.fields).toEqual([{ name: 'Stuck rows', value: '3', inline: false }]);
  });

  it('skips a malformed payload without posting', async () => {
    const result = await createOwnerAlertProcessor({ client: {} as unknown as Client })(
      asJob({ requestId: 'x', alertKey: 42 })
    );

    expect(postOwnerChannelEmbedMock).not.toHaveBeenCalled();
    expect(result).toEqual({ posted: false, alertKey: null });
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('throws when the post fails and FEEDBACK_CHANNEL_ID is set', async () => {
    configOverrides.feedbackChannelId = '123456789012345678';
    postOwnerChannelEmbedMock.mockResolvedValue(false);

    await expect(
      createOwnerAlertProcessor({ client: {} as unknown as Client })(asJob(PAYLOAD))
    ).rejects.toThrow('Owner alert post failed');
  });

  it('resolves when the post fails and no channel is configured', async () => {
    postOwnerChannelEmbedMock.mockResolvedValue(false);

    const result = await createOwnerAlertProcessor({ client: {} as unknown as Client })(
      asJob(PAYLOAD)
    );

    expect(result).toEqual({ posted: false, alertKey: 'pending-memories-stuck' });
  });
});

describe('buildOwnerAlertEmbed', () => {
  const base: Pick<OwnerAlertJobData, 'title' | 'description' | 'fields'> = {
    title: 'T',
    description: 'D',
    fields: [],
  };

  it('escapes markdown in every text', () => {
    const json = buildOwnerAlertEmbed({
      ...base,
      title: '*bold*',
      description: '_it_',
      fields: [{ name: '`n`', value: '**v**' }],
    }).toJSON();

    expect(json.title).toContain('\\*bold\\*');
    expect(json.description).toBe('\\_it\\_');
    expect(json.fields?.[0]).toEqual({ name: '\\`n\\`', value: '\\*\\*v\\*\\*', inline: false });
  });

  it('clamps title, description and field texts to the Discord caps', () => {
    const json = buildOwnerAlertEmbed({
      ...base,
      title: 't'.repeat(500),
      description: 'd'.repeat(5000),
      fields: [{ name: 'n'.repeat(400), value: 'v'.repeat(2000) }],
    }).toJSON();

    expect(json.title).toHaveLength(256);
    expect(json.description).toHaveLength(4096);
    expect(json.fields?.[0].name).toHaveLength(256);
    expect(json.fields?.[0].value).toHaveLength(1024);
  });
});

describe('setupOwnerAlertWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorkerCtor.mockImplementation(function () {
      return { on: vi.fn() };
    });
  });

  it('wires OWNER_ALERT_QUEUE_NAME and constructs the worker not running', () => {
    setupOwnerAlertWorker({ client: {} as unknown as Client });

    const [queueName, , options] = WorkerCtor.mock.calls[0] as [string, unknown, unknown];
    expect(queueName).toBe(OWNER_ALERT_QUEUE_NAME);
    expect(options).toEqual(expect.objectContaining({ autorun: false }));
  });
});
