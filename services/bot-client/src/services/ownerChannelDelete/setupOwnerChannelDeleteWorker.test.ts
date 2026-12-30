/**
 * Tests for the owner-channel delete worker: schema validation, unset channel
 * skip, message deletion, 10008 already-gone handling, permanent error skip,
 * and transient error retry throwing.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DiscordAPIError, type Client } from 'discord.js';
import type { Job } from 'bullmq';
import { JobType, OWNER_CHANNEL_DELETE_QUEUE_NAME } from '@tzurot/common-types/constants/queue';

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

const configOverrides = vi.hoisted(() => ({
  feedbackChannelId: '900000000000000099' as string | undefined,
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

const { createOwnerChannelDeleteProcessor, setupOwnerChannelDeleteWorker } =
  await import('./setupOwnerChannelDeleteWorker.js');

const MSG_1 = '830000000000000001';
const MSG_2 = '830000000000000002';

const PAYLOAD = {
  requestId: 'req-del-1',
  jobType: JobType.OwnerChannelDelete,
  responseDestination: { type: 'api' },
  messageIds: [MSG_1, MSG_2],
};

function asJob(data: unknown): Job {
  return { id: 'job-del-1', data } as unknown as Job;
}

function makeDiscordApiError(code: number, status = 400): DiscordAPIError {
  return new DiscordAPIError(
    { code, message: `Discord error ${code}` },
    code,
    status,
    'DELETE',
    'https://discord.com/api/v10/channels/1/messages/2',
    {}
  );
}

function makeClient(channel: unknown, rejectWith?: unknown): Client {
  return {
    channels: {
      fetch:
        rejectWith !== undefined
          ? vi.fn().mockRejectedValue(rejectWith)
          : vi.fn().mockResolvedValue(channel),
    },
  } as unknown as Client;
}

describe('createOwnerChannelDeleteProcessor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configOverrides.feedbackChannelId = '900000000000000099';
  });

  it('deletes every message ID in the batch and returns counts', async () => {
    const deleteFn = vi.fn().mockResolvedValue(undefined);
    const client = makeClient({ isTextBased: () => true, messages: { delete: deleteFn } });

    const result = await createOwnerChannelDeleteProcessor({ client })(asJob(PAYLOAD));

    expect(deleteFn).toHaveBeenCalledTimes(2);
    expect(deleteFn).toHaveBeenNthCalledWith(1, MSG_1);
    expect(deleteFn).toHaveBeenNthCalledWith(2, MSG_2);
    expect(result).toEqual({
      deleted: 2,
      alreadyGone: 0,
      permanentFailed: 0,
      skippedNoChannel: false,
    });
  });

  it('skips a malformed payload without throwing or fetching the channel', async () => {
    const client = makeClient(null);

    const result = await createOwnerChannelDeleteProcessor({ client })(
      asJob({ jobType: JobType.OwnerChannelDelete, messageIds: [] })
    );

    expect(result).toEqual({
      deleted: 0,
      alreadyGone: 0,
      permanentFailed: 0,
      skippedNoChannel: false,
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
    expect(mockLogger.error).toHaveBeenCalled();
  });

  it('is a silent no-op when FEEDBACK_CHANNEL_ID is unset', async () => {
    configOverrides.feedbackChannelId = undefined;
    const client = makeClient(null);

    const result = await createOwnerChannelDeleteProcessor({ client })(asJob(PAYLOAD));

    expect(result).toEqual({
      deleted: 0,
      alreadyGone: 0,
      permanentFailed: 0,
      skippedNoChannel: true,
    });
    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it('treats Discord 10008 (Unknown Message) as alreadyGone and permanent codes as permanentFailed', async () => {
    const deleteFn = vi
      .fn()
      .mockRejectedValueOnce(makeDiscordApiError(10008, 404))
      .mockRejectedValueOnce(makeDiscordApiError(50013, 403));
    const client = makeClient({ isTextBased: () => true, messages: { delete: deleteFn } });

    const result = await createOwnerChannelDeleteProcessor({ client })(asJob(PAYLOAD));

    expect(result).toEqual({
      deleted: 0,
      alreadyGone: 1,
      permanentFailed: 1,
      skippedNoChannel: false,
    });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { channelId: '900000000000000099', messageId: MSG_2, code: 50013 },
      'Permanent error deleting owner-channel message'
    );
  });

  it('continues past a transient delete error and throws afterward so BullMQ retries', async () => {
    const deleteFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('503 Service Unavailable'))
      .mockResolvedValueOnce(undefined);
    const client = makeClient({ isTextBased: () => true, messages: { delete: deleteFn } });

    await expect(createOwnerChannelDeleteProcessor({ client })(asJob(PAYLOAD))).rejects.toThrow(
      'Owner channel delete failed transiently for 1 message(s)'
    );

    expect(deleteFn).toHaveBeenCalledTimes(2);
    expect(deleteFn).toHaveBeenNthCalledWith(2, MSG_2);
  });

  it('returns permanentFailed without retry when fetching the channel fails permanently or is non-text', async () => {
    const clientPerm = makeClient(null, makeDiscordApiError(10003, 404));
    await expect(
      createOwnerChannelDeleteProcessor({ client: clientPerm })(asJob(PAYLOAD))
    ).resolves.toEqual({
      deleted: 0,
      alreadyGone: 0,
      permanentFailed: 2,
      skippedNoChannel: false,
    });

    const clientNonText = makeClient({ isTextBased: () => false });
    await expect(
      createOwnerChannelDeleteProcessor({ client: clientNonText })(asJob(PAYLOAD))
    ).resolves.toEqual({
      deleted: 0,
      alreadyGone: 0,
      permanentFailed: 2,
      skippedNoChannel: false,
    });
  });

  it('rethrows transient channel-fetch errors so BullMQ retries', async () => {
    const client = makeClient(null, new Error('socket hang up'));

    await expect(createOwnerChannelDeleteProcessor({ client })(asJob(PAYLOAD))).rejects.toThrow(
      'socket hang up'
    );
  });
});

describe('setupOwnerChannelDeleteWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorkerCtor.mockImplementation(function () {
      return { on: vi.fn() };
    });
  });

  it('wires OWNER_CHANNEL_DELETE_QUEUE_NAME and constructs the worker not running', () => {
    setupOwnerChannelDeleteWorker({ client: {} as unknown as Client });

    const [queueName, , options] = WorkerCtor.mock.calls[0] as [string, unknown, unknown];
    expect(queueName).toBe(OWNER_CHANNEL_DELETE_QUEUE_NAME);
    expect(options).toEqual(expect.objectContaining({ autorun: false }));
  });
});
