/**
 * Response Ordering Service
 *
 * Ensures responses in a channel are delivered in the order users sent their
 * messages, not in the order jobs complete. This prevents fast free-tier models
 * from jumping ahead of slower paid models in the same channel.
 *
 * Algorithm:
 * 1. When a job is registered, we record its userMessageTime (chronological order)
 * 2. When a result arrives, we buffer it if older jobs are still pending
 * 3. We deliver results in userMessageTime order, waiting for predecessors
 * 4. Safety timeout (MULTI_TAG.ORDERING_MAX_WAIT_MS) prevents indefinite
 *    blocking if a job is lost
 */

import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { KeyedSerialQueue } from './channelQueueLock.js';

const logger = createLogger('ResponseOrderingService');

/**
 * A result that has been received but is waiting for delivery
 *
 * The `deliverFn` is captured PER RESULT, not per-processQueue invocation —
 * different jobs in the same channel may have different delivery callbacks
 * (e.g., a multi-tag group's deliverFn closure that captures its own entry
 * vs. a single-personality deliverFn that routes by jobId). Sharing one
 * deliverFn across all buffered results in a channel would mis-route
 * deliveries when multiple groups race to flush concurrently.
 */
interface BufferedResult {
  jobId: string;
  result: LLMGenerationResult;
  userMessageTime: Date;
  receivedAt: number; // Date.now() for timeout calculation
  deliverFn: DeliverFn;
}

/**
 * Pending job tracking with registration timestamp for stale cleanup
 */
interface PendingJob {
  userMessageTime: Date;
  /** When the job was registered (for stale job detection) */
  registeredAt: number;
}

/**
 * Per-channel queue state
 */
interface ChannelQueue {
  /** Jobs we're waiting on (registered but not yet completed) */
  pendingJobs: Map<string, PendingJob>;
  /** Results waiting for older jobs to complete first */
  bufferedResults: BufferedResult[];
  /** Single per-channel timeout timer for the blocked head entry */
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Delivery callback type.
 *
 * Contract:
 * - Must settle; a hanging `deliverFn` stalls subsequent passes and the
 *   `MAX_WAIT_MS` timeout escape for that channel (per-channel serialization).
 * - Must not re-enter `handleResult` for the same channel (re-entrancy deadlock
 *   against `channelLocks`).
 */
type DeliverFn = (jobId: string, result: LLMGenerationResult) => Promise<void>;

/** Cleanup interval: 5 minutes (run stale job cleanup periodically) */
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

export class ResponseOrderingService {
  /** Channel-scoped queues (different channels are independent) */
  private channelQueues = new Map<string, ChannelQueue>();

  /** Per-channel serialization queue so drain passes do not interleave */
  private readonly channelLocks = new KeyedSerialQueue();

  /**
   * Safety timeout — held equal to MULTI_TAG.COORDINATOR_TIMEOUT_MS (18 min).
   * Decoupled from TIMEOUTS.JOB_WAIT (shared with the short STT-transcription
   * gateway wait) so this buffer can wait as long as the coordinator without
   * force-processing a group before the coordinator's backstop fires.
   */
  private readonly MAX_WAIT_MS = MULTI_TAG.ORDERING_MAX_WAIT_MS;

  /** Periodic cleanup interval handle */
  private cleanupInterval: ReturnType<typeof setInterval> | null = null;

  /**
   * Create a new ResponseOrderingService
   * @param enableCleanup - If true, starts periodic stale job cleanup (default: true)
   */
  constructor(enableCleanup = true) {
    if (enableCleanup) {
      this.startCleanupInterval();
    }
  }

  /**
   * Start periodic cleanup of stale pending jobs.
   *
   * NOTE: This setInterval is a known horizontal scaling blocker.
   * TODO: Migrate to BullMQ job schedulers for multi-instance deployments.
   */
  private startCleanupInterval(): void {
    this.cleanupInterval = setInterval(() => {
      void this.cleanupStaleJobsAndProcess();
    }, CLEANUP_INTERVAL_MS);

    // Ensure interval doesn't prevent process exit
    this.cleanupInterval.unref();

    logger.debug('Started periodic stale job cleanup');
  }

  /**
   * Cleanup stale jobs and process any unblocked queues.
   * This is the async wrapper called by the interval.
   *
   * Each buffered result carries its own deliverFn (see `BufferedResult`),
   * so cleanup can re-process freely — every result delivers via the
   * callback it was registered with, no shared deliverFn risk.
   */
  private async cleanupStaleJobsAndProcess(): Promise<void> {
    const { channelsCleaned } = this.cleanupStaleJobs();
    for (const channelId of channelsCleaned) {
      await this.processQueue(channelId);
    }
  }

  /**
   * Stop the cleanup interval (call during graceful shutdown)
   */
  stopCleanup(): void {
    if (this.cleanupInterval !== null) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
      logger.debug('Stopped periodic stale job cleanup');
    }
  }

  /**
   * Register a new job that will produce a result we need to order.
   * Must be called BEFORE the job starts processing.
   *
   * @param channelId - Discord channel ID
   * @param jobId - BullMQ job ID
   * @param userMessageTime - When the user sent their message
   */
  registerJob(channelId: string, jobId: string, userMessageTime: Date): void {
    let queue = this.channelQueues.get(channelId);
    if (!queue) {
      queue = { pendingJobs: new Map(), bufferedResults: [] };
      this.channelQueues.set(channelId, queue);
    }

    queue.pendingJobs.set(jobId, { userMessageTime, registeredAt: Date.now() });

    logger.debug(
      {
        channelId,
        jobId,
        userMessageTime: userMessageTime.toISOString(),
        pendingCount: queue.pendingJobs.size,
      },
      'Registered job for ordering'
    );
  }

  /**
   * Handle a completed result. May deliver immediately or buffer until predecessors complete.
   *
   * @param channelId - Discord channel ID
   * @param jobId - BullMQ job ID
   * @param result - The LLM generation result
   * @param userMessageTime - When the user sent their message
   * @param deliverFn - Callback to actually deliver the result
   */
  async handleResult(
    channelId: string,
    jobId: string,
    result: LLMGenerationResult,
    userMessageTime: Date,
    deliverFn: DeliverFn
  ): Promise<void> {
    const queue = this.channelQueues.get(channelId);

    // Validate that job was registered - if not, deliver immediately
    // This catches programming errors where registerJob wasn't called
    if (queue?.pendingJobs.has(jobId) !== true) {
      logger.warn(
        { channelId, jobId, hasQueue: queue !== undefined },
        'Result for unregistered job - delivering immediately'
      );
      await deliverFn(jobId, result);
      return;
    }

    // Add to buffer with its OWN deliverFn — see `BufferedResult` interface
    // for why per-result registration matters (concurrent-flush race fix).
    queue.bufferedResults.push({
      jobId,
      result,
      userMessageTime,
      receivedAt: Date.now(),
      deliverFn,
    });

    logger.debug(
      { channelId, jobId, bufferedCount: queue.bufferedResults.length },
      'Buffered result, processing queue'
    );

    // Process the queue to deliver any ready results
    await this.processQueue(channelId);
  }

  /**
   * Find the earliest userMessageTime among pending jobs, excluding a specific job.
   * Returns null if no other pending jobs exist.
   */
  private findOldestPendingTime(queue: ChannelQueue, excludeJobId: string): number | null {
    let oldest: number | null = null;
    for (const [jobId, pending] of queue.pendingJobs) {
      if (jobId === excludeJobId) {
        continue;
      }
      const time = pending.userMessageTime.getTime();
      if (oldest === null || time < oldest) {
        oldest = time;
      }
    }
    return oldest;
  }

  /**
   * Cancel any pending per-channel ordering timeout timer.
   */
  private clearChannelTimer(queue: ChannelQueue): void {
    if (queue.timeoutTimer !== undefined) {
      clearTimeout(queue.timeoutTimer);
      queue.timeoutTimer = undefined;
    }
  }

  /**
   * Arm the single per-channel timeout timer for the blocked head entry so it
   * releases at MAX_WAIT_MS even in a quiet channel with no further arrivals.
   */
  private armChannelTimer(channelId: string, queue: ChannelQueue, waitTime: number): void {
    this.clearChannelTimer(queue);
    const delayMs = Math.max(1, this.MAX_WAIT_MS - waitTime);
    queue.timeoutTimer = setTimeout(() => {
      queue.timeoutTimer = undefined;
      void this.processQueue(channelId).catch((err: unknown) => {
        logger.error({ err, channelId }, 'Error in response ordering timeout callback');
      });
    }, delayMs);
    queue.timeoutTimer.unref();
  }

  /**
   * Serialize queue draining per channel so timer callbacks and concurrent
   * handleResult calls run one pass at a time without interleaving deliverFn.
   *
   * `deliverFn` must settle (a hanging delivery stalls subsequent passes and
   * the `MAX_WAIT_MS` timeout escape on that channel) and must not re-enter
   * `handleResult` on the same channel (would deadlock against `channelLocks`).
   */
  private processQueue(channelId: string): Promise<void> {
    return this.channelLocks.run(channelId, () => this.drainChannelQueue(channelId));
  }

  /**
   * Drain the channel queue, delivering results that are ready.
   * A result is ready when:
   * - No pending jobs have an earlier userMessageTime, OR
   * - The result has been waiting at least MAX_WAIT_MS (timeout escape)
   */
  private async drainChannelQueue(channelId: string): Promise<void> {
    const queue = this.channelQueues.get(channelId);
    if (!queue) {
      return;
    }

    this.clearChannelTimer(queue);

    if (queue.bufferedResults.length === 0) {
      this.cleanupIfEmpty(channelId, queue);
      return;
    }

    // Deliver all results that are ready
    while (queue.bufferedResults.length > 0) {
      // Re-sort before inspecting head so results pushed while awaiting deliverFn stay ordered
      queue.bufferedResults.sort(
        (a, b) => a.userMessageTime.getTime() - b.userMessageTime.getTime()
      );

      const oldest = queue.bufferedResults[0];
      const oldestTime = oldest.userMessageTime.getTime();
      const now = Date.now();

      const oldestPendingTime = this.findOldestPendingTime(queue, oldest.jobId);

      // Check timeout: if waiting too long, deliver anyway
      const waitTime = now - oldest.receivedAt;
      const isTimedOut = waitTime >= this.MAX_WAIT_MS;

      // Can deliver if:
      // 1. No older pending jobs exist, OR
      // 2. This job is older than or equal to all pending jobs, OR
      // 3. Timed out waiting
      const canDeliver =
        oldestPendingTime === null || oldestTime <= oldestPendingTime || isTimedOut;

      if (!canDeliver) {
        // Blocked by an older pending job - arm single channel timer for head entry and stop
        this.armChannelTimer(channelId, queue, waitTime);
        logger.debug(
          {
            channelId,
            blockedJobId: oldest.jobId,
            blockedTime: oldest.userMessageTime.toISOString(),
            oldestPendingTime:
              oldestPendingTime !== null ? new Date(oldestPendingTime).toISOString() : null,
            waitTimeMs: waitTime,
          },
          'Result blocked waiting for older job'
        );
        break;
      }

      // Remove from buffer and pending (it's no longer pending, it's being delivered)
      queue.bufferedResults.shift();
      queue.pendingJobs.delete(oldest.jobId);

      // Log delivery decision
      if (isTimedOut) {
        logger.warn(
          {
            channelId,
            jobId: oldest.jobId,
            waitTimeMs: waitTime,
            maxWaitMs: this.MAX_WAIT_MS,
          },
          'Delivering result after timeout (predecessor never completed)'
        );
      } else {
        logger.info(
          {
            channelId,
            jobId: oldest.jobId,
            userMessageTime: oldest.userMessageTime.toISOString(),
            remainingBuffered: queue.bufferedResults.length,
            remainingPending: queue.pendingJobs.size,
          },
          'Delivering result in order'
        );
      }

      try {
        await oldest.deliverFn(oldest.jobId, oldest.result);
      } catch (error) {
        // Log but continue processing queue - don't let one failure block others
        logger.error({ err: error, channelId, jobId: oldest.jobId }, 'Failed to deliver result');
      }
    }

    this.cleanupIfEmpty(channelId, queue);
  }

  /**
   * Clean up a channel queue if it's empty
   */
  private cleanupIfEmpty(channelId: string, queue: ChannelQueue): void {
    if (queue.pendingJobs.size === 0 && queue.bufferedResults.length === 0) {
      this.clearChannelTimer(queue);
      this.channelQueues.delete(channelId);
      logger.debug({ channelId }, 'Cleaned up empty channel queue');
    }
  }

  /**
   * Clean up stale pending jobs that never produced results.
   *
   * This handles the edge case where a job is registered but:
   * - The worker crashes before producing a result
   * - BullMQ doesn't retry (exhausted retries, job removed, etc.)
   * - No terminal event ever reaches JobFailureListener's handleResult routing
   *
   * Without cleanup, these orphaned jobs would stay in pendingJobs forever,
   * causing a slow memory leak over long uptimes.
   *
   * Stale threshold: 1.5x MAX_WAIT_MS (27 minutes at the current 18-min
   * MAX_WAIT). This gives plenty of time for normal processing + retries.
   */
  cleanupStaleJobs(): { cleanedCount: number; channelsCleaned: string[] } {
    const staleThreshold = Date.now() - this.MAX_WAIT_MS * 1.5;
    let cleanedCount = 0;
    const channelsCleaned: string[] = [];

    for (const [channelId, queue] of this.channelQueues) {
      const staleJobIds: string[] = [];

      for (const [jobId, job] of queue.pendingJobs) {
        if (job.registeredAt < staleThreshold) {
          staleJobIds.push(jobId);
        }
      }

      if (staleJobIds.length > 0) {
        for (const jobId of staleJobIds) {
          queue.pendingJobs.delete(jobId);
          cleanedCount++;
        }

        logger.warn(
          { channelId, staleJobIds, staleCount: staleJobIds.length },
          'Cleaned up stale pending jobs (never completed)'
        );

        channelsCleaned.push(channelId);
        this.cleanupIfEmpty(channelId, queue);
      }
    }

    if (cleanedCount > 0) {
      logger.info({ cleanedCount, channelsCleaned }, 'Stale job cleanup complete');
    }

    return { cleanedCount, channelsCleaned };
  }

  /**
   * Shutdown: deliver all buffered results immediately (in order).
   * Called during graceful shutdown to avoid losing results. Each result
   * delivers via its OWN captured deliverFn (the same per-result routing
   * that prevents cross-contamination during normal operation).
   */
  async shutdown(): Promise<void> {
    logger.info(
      { channelCount: this.channelQueues.size },
      'Shutting down - delivering all buffered results'
    );

    for (const queue of this.channelQueues.values()) {
      this.clearChannelTimer(queue);
    }

    await this.channelLocks.drainAll();

    const toDeliver: { channelId: string; buffered: BufferedResult }[] = [];
    for (const [channelId, queue] of this.channelQueues) {
      this.clearChannelTimer(queue);
      // Sort by userMessageTime and drain before awaiting so an in-flight pass
      // or concurrent shutdown cannot double-deliver buffered entries.
      queue.bufferedResults.sort(
        (a, b) => a.userMessageTime.getTime() - b.userMessageTime.getTime()
      );
      for (const buffered of queue.bufferedResults.splice(0)) {
        toDeliver.push({ channelId, buffered });
      }
      queue.pendingJobs.clear();
    }
    this.channelQueues.clear();

    for (const { channelId, buffered } of toDeliver) {
      try {
        await buffered.deliverFn(buffered.jobId, buffered.result);
        logger.debug({ channelId, jobId: buffered.jobId }, 'Delivered buffered result on shutdown');
      } catch (error) {
        logger.error(
          { err: error, channelId, jobId: buffered.jobId },
          'Failed to deliver buffered result on shutdown'
        );
      }
    }

    logger.info('Shutdown complete');
  }

  /** Whether a result for this job is already waiting here for its turn. */
  isBuffered(channelId: string, jobId: string): boolean {
    const buffered = this.channelQueues.get(channelId)?.bufferedResults ?? [];
    return buffered.some(entry => entry.jobId === jobId);
  }

  /**
   * Get stats for monitoring
   */
  getStats(): { channelCount: number; totalPending: number; totalBuffered: number } {
    let totalPending = 0;
    let totalBuffered = 0;

    for (const queue of this.channelQueues.values()) {
      totalPending += queue.pendingJobs.size;
      totalBuffered += queue.bufferedResults.length;
    }

    return {
      channelCount: this.channelQueues.size,
      totalPending,
      totalBuffered,
    };
  }
}
