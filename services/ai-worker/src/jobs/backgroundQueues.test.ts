import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Redis } from 'ioredis';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { BullMQRedisConfig } from '@tzurot/common-types/utils/redis';

const setupFactExtractionMock = vi.hoisted(() => vi.fn());
const setupArchiveSummaryMock = vi.hoisted(() => vi.fn());
const queueCtorMock = vi.hoisted(() => vi.fn());

vi.mock('./factExtractionSetup.js', () => ({ setupFactExtraction: setupFactExtractionMock }));
vi.mock('./archiveSummarySetup.js', () => ({ setupArchiveSummary: setupArchiveSummaryMock }));
vi.mock('bullmq', () => ({
  Queue: class FakeQueue {
    readonly close = vi.fn().mockResolvedValue(undefined);
    constructor(...args: unknown[]) {
      queueCtorMock(...args);
    }
  },
}));

const { setupBackgroundQueues, disposeBackgroundQueues } = await import('./backgroundQueues.js');

const CONNECTION = { host: 'redis-host', port: 6379 } as unknown as BullMQRedisConfig;

describe('setupBackgroundQueues', () => {
  beforeEach(() => {
    queueCtorMock.mockClear();
  });

  it('constructs every assembly and returns them', () => {
    const factExtraction = { queue: {}, worker: {}, trigger: {} };
    const archiveSummary = { queue: {}, worker: {}, trigger: {} };
    setupFactExtractionMock.mockReturnValue(factExtraction);
    setupArchiveSummaryMock.mockReturnValue(archiveSummary);

    const result = setupBackgroundQueues({} as PrismaClient, {} as Redis, CONNECTION, undefined);

    expect(result.factExtraction).toBe(factExtraction);
    expect(result.archiveSummary).toBe(archiveSummary);
    expect(typeof result.ownerAlerts.publisher.publish).toBe('function');
  });

  it('builds the owner-alert queue with the sibling retry/history options', () => {
    setupFactExtractionMock.mockReturnValue(undefined);
    setupArchiveSummaryMock.mockReturnValue({});

    setupBackgroundQueues({} as PrismaClient, {} as Redis, CONNECTION, undefined);

    expect(queueCtorMock).toHaveBeenCalledWith('owner-alert', {
      connection: CONNECTION,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: expect.any(Number) as number },
        removeOnComplete: { count: expect.any(Number) as number },
        removeOnFail: { count: expect.any(Number) as number },
      },
    });
  });
});

describe('disposeBackgroundQueues', () => {
  it('closes every assembly when fact extraction is present', async () => {
    const factWorkerClose = vi.fn().mockResolvedValue(undefined);
    const factQueueClose = vi.fn().mockResolvedValue(undefined);
    const archiveWorkerClose = vi.fn().mockResolvedValue(undefined);
    const archiveQueueClose = vi.fn().mockResolvedValue(undefined);
    const ownerAlertQueueClose = vi.fn().mockResolvedValue(undefined);

    await disposeBackgroundQueues({
      factExtraction: {
        queue: { close: factQueueClose },
        worker: { close: factWorkerClose },
        trigger: {},
      } as never,
      archiveSummary: {
        queue: { close: archiveQueueClose },
        worker: { close: archiveWorkerClose },
        trigger: {},
      } as never,
      ownerAlerts: { queue: { close: ownerAlertQueueClose }, publisher: {} } as never,
    });

    expect(factWorkerClose).toHaveBeenCalledTimes(1);
    expect(factQueueClose).toHaveBeenCalledTimes(1);
    expect(archiveWorkerClose).toHaveBeenCalledTimes(1);
    expect(archiveQueueClose).toHaveBeenCalledTimes(1);
    expect(ownerAlertQueueClose).toHaveBeenCalledTimes(1);
  });

  it('skips fact-extraction close when undefined', async () => {
    const archiveWorkerClose = vi.fn().mockResolvedValue(undefined);
    const archiveQueueClose = vi.fn().mockResolvedValue(undefined);
    const ownerAlertQueueClose = vi.fn().mockResolvedValue(undefined);

    await expect(
      disposeBackgroundQueues({
        factExtraction: undefined,
        archiveSummary: {
          queue: { close: archiveQueueClose },
          worker: { close: archiveWorkerClose },
          trigger: {},
        } as never,
        ownerAlerts: { queue: { close: ownerAlertQueueClose }, publisher: {} } as never,
      })
    ).resolves.toBeUndefined();

    expect(archiveWorkerClose).toHaveBeenCalledTimes(1);
    expect(ownerAlertQueueClose).toHaveBeenCalledTimes(1);
  });
});
