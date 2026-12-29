/**
 * Main BullMQ worker factory for AI reply and preprocessing jobs.
 * Extracted from `index.ts` so its options (especially retention) can be
 * unit-tested without triggering top-level service startup.
 */

import { Worker, type Job } from 'bullmq';
import {
  AI_REPLY_COMPLETED_RETENTION,
  AI_REPLY_FAILED_RETENTION,
} from '@tzurot/common-types/constants/queue';
import { TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { type AnyJobData } from '@tzurot/common-types/types/jobs';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { type BullMQRedisConfig } from '@tzurot/common-types/utils/redis';
import type { AIJobProcessor } from './jobs/AIJobProcessor.js';

const logger = createLogger('ai-worker');

export interface CreateMainWorkerOptions {
  queueName: string;
  connection: BullMQRedisConfig;
  concurrency: number;
  jobProcessor: Pick<AIJobProcessor, 'processJob'>;
}

/**
 * Create the main BullMQ worker with shared retention and lifecycle logging.
 */
export function createMainWorker(options: CreateMainWorkerOptions): Worker {
  const { queueName, connection, concurrency, jobProcessor } = options;

  // Worker uses broad types because it handles standard AI jobs (AnyJobData)
  // and account-export jobs (AccountExportJobData), which have different structures
  const worker = new Worker(
    queueName,
    async (job: Job) => jobProcessor.processJob(job as Job<AnyJobData>),
    {
      connection,
      concurrency,
      removeOnComplete: AI_REPLY_COMPLETED_RETENTION,
      removeOnFail: AI_REPLY_FAILED_RETENTION,
      lockDuration: TIMEOUTS.WORKER_LOCK_DURATION,
      // Explicit BullMQ default: a deploy-killed job gets exactly ONE
      // stall-recovery re-run; a second stall fails it with a real error
      // (which propagates to the coordinator) instead of looping.
      maxStalledCount: 1,
    }
  );

  worker.on('ready', () => {
    logger.info({ queueName, concurrency }, 'Worker ready');
  });

  worker.on('active', (job: Job) => {
    const jobType = (job.data as Record<string, unknown>).jobType ?? job.name;
    logger.debug({ jobId: job.id ?? 'unknown', jobType }, 'Processing job');
  });

  worker.on('completed', (job: Job, result: unknown) => {
    const anyResult = result as Record<string, unknown> | undefined;
    logger.info(
      {
        requestId: anyResult?.requestId,
        processingTime: (anyResult?.metadata as Record<string, unknown> | undefined)
          ?.processingTimeMs,
      },
      `Job ${job.id ?? 'unknown'} completed`
    );
  });

  worker.on('failed', (job: Job | undefined, error: Error) => {
    const jobId = job?.id ?? 'unknown';
    logger.error({ err: error }, `Job ${jobId} failed`);
  });

  // Stall = the job's lock expired, meaning its owning process died
  // (deploy, crash, OOM) — a live worker auto-renews. BullMQ re-queues the
  // job: it re-runs, unless the stall limit was already exceeded, in which
  // case it fails on pickup ("job stalled more than allowable limit").
  // This log is the deploy-orphan recovery trail.
  worker.on('stalled', (jobId: string) => {
    logger.warn({ jobId }, 'Job stalled (owning process died) — re-queued');
  });

  worker.on('error', (error: Error) => {
    logger.error({ err: error }, 'Worker error');
  });

  return worker;
}
