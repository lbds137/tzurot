/**
 * Tests for the shared owner-channel alert worker plumbing: the post-or-throw
 * delivery rule and the not-yet-running worker with its failure logging.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Client, EmbedBuilder } from 'discord.js';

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
vi.mock('../utils/ownerChannel.js', () => ({
  postOwnerChannelEmbed: postOwnerChannelEmbedMock,
}));

const configOverrides = vi.hoisted(() => ({
  feedbackChannelId: undefined as string | undefined,
  redisUrl: 'redis://localhost:6379' as string | undefined,
}));
vi.mock('@tzurot/common-types/config/config', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/config/config')>(
    '@tzurot/common-types/config/config'
  );
  return {
    ...actual,
    getConfig: () =>
      actual.createTestConfig({
        REDIS_URL: configOverrides.redisUrl,
        FEEDBACK_CHANNEL_ID: configOverrides.feedbackChannelId,
      }),
  };
});

const WorkerCtor = vi.hoisted(() => vi.fn());
vi.mock('bullmq', () => ({ Worker: WorkerCtor }));

const { buildOwnerChannelAlertWorker, postOwnerChannelEmbedOrThrow } =
  await import('./ownerChannelAlertWorker.js');

type Handler = (...args: unknown[]) => void;

function handlerFor(worker: { on: unknown }, event: string): Handler {
  const calls = (worker.on as { mock: { calls: [string, Handler][] } }).mock.calls;
  return calls.find(([name]) => name === event)![1];
}

describe('postOwnerChannelEmbedOrThrow', () => {
  const client = {} as unknown as Client;
  const embed = {} as unknown as EmbedBuilder;

  beforeEach(() => {
    vi.clearAllMocks();
    configOverrides.feedbackChannelId = undefined;
  });

  it('forwards the client and embed and returns the post result', async () => {
    postOwnerChannelEmbedMock.mockResolvedValue(true);

    await expect(postOwnerChannelEmbedOrThrow(client, embed, 'X alert')).resolves.toBe(true);
    expect(postOwnerChannelEmbedMock).toHaveBeenCalledWith(client, embed);
  });

  it('returns false without throwing when the post fails and no channel is configured', async () => {
    postOwnerChannelEmbedMock.mockResolvedValue(false);

    await expect(postOwnerChannelEmbedOrThrow(client, embed, 'X alert')).resolves.toBe(false);
  });

  it('throws a label-prefixed error when the post fails and a channel is configured', async () => {
    configOverrides.feedbackChannelId = '123456789012345678';
    postOwnerChannelEmbedMock.mockResolvedValue(false);

    await expect(postOwnerChannelEmbedOrThrow(client, embed, 'X alert')).rejects.toThrow(
      'X alert post failed'
    );
  });
});

describe('buildOwnerChannelAlertWorker', () => {
  const processor = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    configOverrides.redisUrl = 'redis://localhost:6379';
    WorkerCtor.mockImplementation(function () {
      return { on: vi.fn() };
    });
  });

  it('passes the queue name and processor and builds a not-running worker', () => {
    buildOwnerChannelAlertWorker({ queueName: 'q-name', label: 'X alert', processor });

    const [queueName, proc, options] = WorkerCtor.mock.calls[0] as [string, unknown, unknown];
    expect(queueName).toBe('q-name');
    expect(proc).toBe(processor);
    expect(options).toEqual(
      expect.objectContaining({ autorun: false, concurrency: 1, maxStalledCount: 1 })
    );
  });

  it('throws when REDIS_URL is missing', () => {
    configOverrides.redisUrl = undefined;

    expect(() =>
      buildOwnerChannelAlertWorker({ queueName: 'q', label: 'X alert', processor })
    ).toThrow('REDIS_URL environment variable is required');
  });

  it('logs an error with the label on the final failed attempt and a warning before it', () => {
    const worker = buildOwnerChannelAlertWorker({ queueName: 'q', label: 'X alert', processor });
    const failed = handlerFor(worker, 'failed');
    const err = new Error('post failed');

    failed({ id: 'j', attemptsMade: 3, opts: { attempts: 3 } }, err);
    expect(mockLogger.error).toHaveBeenCalledWith(
      { jobId: 'j', attemptsMade: 3, err },
      'X alert dropped after final attempt'
    );

    failed({ id: 'j', attemptsMade: 1, opts: { attempts: 3 } }, err);
    expect(mockLogger.warn).toHaveBeenCalledWith(
      { jobId: 'j', err },
      'X alert failed (BullMQ will retry)'
    );
  });

  it('logs stalled and worker-error events with the label', () => {
    const worker = buildOwnerChannelAlertWorker({ queueName: 'q', label: 'X alert', processor });
    const err = new Error('boom');

    handlerFor(worker, 'stalled')('job-9');
    handlerFor(worker, 'error')(err);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      { jobId: 'job-9' },
      'X alert stalled (owning process died) — re-queued'
    );
    expect(mockLogger.error).toHaveBeenCalledWith({ err }, 'X alert worker error');
  });
});
