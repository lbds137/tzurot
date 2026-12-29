/**
 * Seam tests for `createMainWorker`.
 * Pins BullMQ retention options (which also govern flow-produced reply jobs),
 * lock/stall tuning, processor delegation, and lifecycle event wiring.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
} from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createBullMQRedisConfig, type BullMQRedisConfig } from '@tzurot/common-types/utils/redis';
import type { Job } from 'bullmq';

const { WorkerMock, mockLogger } = vi.hoisted(() => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  const WorkerCtor = vi.fn(function MockWorker(
    name: string,
    processor: (job: Job) => Promise<unknown>,
    opts: Record<string, unknown>
  ) {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    return {
      name,
      processor,
      opts,
      handlers,
      on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
        handlers.set(event, fn);
      }),
    };
  });
  return { WorkerMock: WorkerCtor, mockLogger: logger };
});

vi.mock('bullmq', () => ({
  Worker: WorkerMock,
}));

vi.mock('@tzurot/common-types/utils/logger', async () => {
  const actual = await vi.importActual<typeof import('@tzurot/common-types/utils/logger')>(
    '@tzurot/common-types/utils/logger'
  );
  return {
    ...actual,
    createLogger: () => mockLogger,
  };
});

import { createMainWorker } from './mainWorker.js';

describe('createMainWorker', () => {
  const connection: BullMQRedisConfig = createBullMQRedisConfig({
    host: '127.0.0.1',
    port: 6379,
    family: 4,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes shared completed and failed retention options plus lock/stall settings', () => {
    const processJob = vi.fn().mockResolvedValue({ success: true });

    createMainWorker({
      queueName: 'ai-requests-test',
      connection,
      concurrency: 4,
      jobProcessor: { processJob },
    });

    expect(WorkerMock).toHaveBeenCalledTimes(1);
    const [queueName, , opts] = WorkerMock.mock.calls[0]!;
    expect(queueName).toBe('ai-requests-test');
    expect(opts).toEqual({
      connection,
      concurrency: 4,
      removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
      removeOnFail: AI_REPLY_FAILED_RETENTION,
      lockDuration: TIMEOUTS.WORKER_LOCK_DURATION,
      maxStalledCount: 1,
    });
  });

  it('delegates job processing to jobProcessor.processJob', async () => {
    const expected = { requestId: 'req-1', success: true };
    const processJob = vi.fn().mockResolvedValue(expected);

    createMainWorker({
      queueName: 'ai-requests-test',
      connection,
      concurrency: 2,
      jobProcessor: { processJob },
    });

    const processor = WorkerMock.mock.calls[0]![1] as (job: Job) => Promise<unknown>;
    const fakeJob = { id: 'job-1', data: { requestId: 'req-1' } } as unknown as Job;

    await expect(processor(fakeJob)).resolves.toEqual(expected);
    expect(processJob).toHaveBeenCalledWith(fakeJob);
  });

  it('registers all lifecycle event handlers without throwing', () => {
    const worker = createMainWorker({
      queueName: 'ai-requests-test',
      connection,
      concurrency: 2,
      jobProcessor: { processJob: vi.fn() },
    }) as unknown as { handlers: Map<string, (...args: unknown[]) => void> };

    expect([...worker.handlers.keys()].sort()).toEqual([
      'active',
      'completed',
      'error',
      'failed',
      'ready',
      'stalled',
    ]);

    worker.handlers.get('ready')?.();
    worker.handlers.get('active')?.({ id: 'j1', name: 'llm', data: { jobType: 'llm-generation' } });
    worker.handlers.get('completed')?.(
      { id: 'j1' },
      { requestId: 'r1', metadata: { processingTimeMs: 42 } }
    );
    worker.handlers.get('failed')?.(undefined, new Error('boom'));
    worker.handlers.get('stalled')?.('j1');
    worker.handlers.get('error')?.(new Error('worker err'));

    expect(mockLogger.info).toHaveBeenCalledTimes(2);
    expect(mockLogger.debug).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalledTimes(2);
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
  });
});
