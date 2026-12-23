/**
 * Pending-memories scheduled sweep: delete expired rows, retry due rows, then
 * alert the owner while any row is stuck (invalid metadata, or past the retry
 * window and not yet deleted). Every step runs even when an earlier one throws,
 * and the sweep then throws naming the failed steps; an alert failure never
 * fails the sweep.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import type { PendingMemoryProcessor } from './PendingMemoryProcessor.js';
import { PENDING_MEMORY_RETRY } from './pendingMemoryRetry.js';
import type { OwnerAlertPublisher } from './ownerAlertPublisher.js';

const logger = createLogger('pendingMemorySweep');

/** Dedup/log key for the stuck-rows alert */
export const PENDING_MEMORIES_STUCK_ALERT_KEY = 'pending-memories-stuck';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PendingMemorySweepDeps {
  pendingMemoryProcessor: PendingMemoryProcessor;
  ownerAlerts: OwnerAlertPublisher;
}

export function buildStuckAlert(
  stuckCount: number,
  oldestStuckCreatedAt: Date | null,
  now: Date
): Parameters<OwnerAlertPublisher['publish']>[0] {
  const oldestDays =
    oldestStuckCreatedAt === null
      ? 0
      : Math.floor((now.getTime() - oldestStuckCreatedAt.getTime()) / MS_PER_DAY);
  return {
    alertKey: PENDING_MEMORIES_STUCK_ALERT_KEY,
    title: 'Failed memory stores are stuck',
    description:
      `${stuckCount} pending memor${stuckCount === 1 ? 'y has' : 'ies have'} failed to store ` +
      `and will not be retried again. Failed stores are retried for ` +
      `${PENDING_MEMORY_RETRY.RETRY_WINDOW_DAYS} days and deleted ` +
      `${PENDING_MEMORY_RETRY.DELETE_AFTER_DAYS} days after creation.`,
    fields: [
      { name: 'Stuck rows', value: String(stuckCount) },
      { name: 'Oldest stuck', value: `${oldestDays} days old` },
    ],
  };
}

export async function runPendingMemorySweep(deps: PendingMemorySweepDeps): Promise<unknown> {
  const { pendingMemoryProcessor, ownerAlerts } = deps;
  const failures: StepFailure[] = [];
  const deleted = await runStep(failures, 'delete-expired', () =>
    pendingMemoryProcessor.deleteExpired()
  );
  const stats = await runStep(failures, 'process-pending', () =>
    pendingMemoryProcessor.processPendingMemories()
  );
  // Backlog snapshot rides every run's completed log: stuck rows (the 999
  // invalid-metadata sentinel, or past the retry window) are otherwise
  // invisible until their text is deleted.
  const backlog = await runStep(failures, 'backlog-stats', () => pendingMemoryProcessor.getStats());
  const stuck = await runStep(failures, 'stuck-stats', () =>
    pendingMemoryProcessor.getStuckStats()
  );

  if (stuck !== undefined && stuck.stuckCount > 0) {
    try {
      await ownerAlerts.publish(
        buildStuckAlert(stuck.stuckCount, stuck.oldestStuckCreatedAt, pendingMemoryProcessor.now())
      );
    } catch {
      logger.warn({ stuckCount: stuck.stuckCount }, 'Stuck pending-memories alert failed');
    }
  }

  if (failures.length > 0) {
    throw new Error(`Pending memory sweep steps failed: ${failures.map(f => f.step).join(', ')}`, {
      cause: failures[0].error,
    });
  }

  return { ...stats, backlog, deleted, stuckCount: stuck?.stuckCount };
}

interface StepFailure {
  step: string;
  error: unknown;
}

/** Run one sweep step, noting a throw so the remaining steps still run. */
async function runStep<T>(
  failures: StepFailure[],
  step: string,
  run: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await run();
  } catch (error) {
    failures.push({ step, error });
    return undefined;
  }
}
