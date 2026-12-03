/**
 * The bounded pending-save drain a releasing coalescing hold cycle waits in
 * before finalizing. Extracted from coalescingHoldability.ts to keep both
 * files under `max-lines`.
 */

import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  clearEntryTimers,
  type CoalescingHoldEntry,
  type PendingSurvivorRelease,
} from './coalescingHoldability.js';

const logger = createLogger('coalescingSaveDrain');

/**
 * Arm a single bounded drain cutoff and wait for `entry.pendingSaves` to settle
 * before invoking `onFinalize`. If every snapshot save was denied/errored while
 * newer saves arrived during the drain, re-drains under the SAME `drainTimer`
 * cutoff so continuous denied traffic cannot extend the cycle indefinitely.
 */
export function startBoundedPendingSaveDrain(opts: {
  entry: CoalescingHoldEntry;
  saveDrainTimeoutMs: number;
  getCurrent: () => CoalescingHoldEntry | undefined;
  onFinalize: (current: CoalescingHoldEntry) => void;
  onError: (err: unknown, entry: CoalescingHoldEntry) => void;
}): void {
  const { entry, saveDrainTimeoutMs, getCurrent, onFinalize, onError } = opts;
  const drainStartedAt = Date.now();
  // Reason as it stood at drain start, so the cutoff warn can show a
  // mid-drain upgrade (e.g. deadline → submit-error) as change-vs-initial.
  const initialReason = entry.pendingReleaseReason;
  // Settled by the drainTimer callback, giving the snapshot wait an exit that
  // does not depend on any save actually settling.
  let resolveCutoff!: () => void;
  const cutoffPromise = new Promise<void>(resolve => {
    resolveCutoff = resolve;
  });
  // Fire the cutoff from `clearEntryTimers` too, so a cancelled drain
  // (supersession, teardown, shutdown) releases the race closure below even
  // when a save never settles. The settled flag routes cancellation through
  // the SAME early-return branch as the timer: a cancelled drain whose entry
  // is still current and still holds unsettled saves must not fall through to
  // the re-drain branch and re-enter `waitSnapshot` unboundedly on an
  // already-resolved cutoff. Settling an already-settled cutoff is a no-op.
  let cutoffSettled = false;
  const settleCutoff = (): void => {
    cutoffSettled = true;
    resolveCutoff();
  };
  entry.drainCutoffResolve = settleCutoff;

  const finalizeIfCurrent = (): void => {
    const current = getCurrent();
    if (current?.cycleId !== entry.cycleId) {
      return;
    }
    if (current.drainTimer !== undefined) {
      clearTimeout(current.drainTimer);
      current.drainTimer = undefined;
    }
    // Drop the resolver ref — it should not outlive its drain. On the cutoff
    // paths the cutoff already settled; on the save-wins path the race is
    // decided, so no path here needs the resolve.
    entry.drainCutoffResolve = undefined;
    onFinalize(current);
  };

  entry.drainTimer = setTimeout(() => {
    entry.drainTimer = undefined;
    try {
      settleCutoff();
      const current = getCurrent();
      if (current?.cycleId !== entry.cycleId) {
        return;
      }
      const stillPending = current.pendingSaves.size;
      // Give each stalled save at most one drain's worth of patience: clearing
      // the timed-out markers prevents beginSurvivorCycle from carrying them
      // onto successor cycles and charging every later release another cutoff.
      current.pendingSaves.clear();
      logger.warn(
        {
          channelId: current.channelId,
          personalityId: current.personalityId,
          stillPending,
          reason: current.pendingReleaseReason ?? 'completion',
          initialReason: initialReason ?? null,
          drainDurationMs: Date.now() - drainStartedAt,
        },
        'Coalescing pending-save drain reached cutoff; finalizing release'
      );
      finalizeIfCurrent();
    } catch (err: unknown) {
      onError(err, entry);
    }
  }, saveDrainTimeoutMs);

  const waitSnapshot = (target: CoalescingHoldEntry): void => {
    const snapshot = Array.from(target.pendingSaves);
    const snapshotAll = Promise.all(snapshot);
    // Race the settle wait against the drain's cutoff so a save that never
    // settles cannot retain this closure (and its entry) forever. The cutoff
    // branch owns finalization — the timer callback has already warned,
    // cleared pendingSaves, and finalized — so it does nothing further.
    // Cancellation (supersession/teardown/shutdown) settles the cutoff via
    // `clearEntryTimers` through this SAME early-return branch, so a
    // still-current entry cannot re-enter `waitSnapshot` on an
    // already-settled cutoff — the early-return is what prevents re-drain
    // recursion once the cutoff has resolved.
    void Promise.race([snapshotAll, cutoffPromise])
      .then(() => {
        if (cutoffSettled) {
          return;
        }
        const current = getCurrent();
        if (current?.cycleId !== entry.cycleId) {
          return;
        }
        if (
          current.newest === null &&
          (current.pendingReleaseLost?.skippedContexts.length ?? 0) === 0 &&
          current.pendingSaves.size > 0
        ) {
          waitSnapshot(current);
          return;
        }
        finalizeIfCurrent();
      })
      .catch((err: unknown) => {
        onError(err, entry);
      });
    // A save rejecting after the cutoff won the race needs no extra catch:
    // Promise.race already attached reactions to `snapshotAll`, so the late
    // rejection is handled by the settled race and never surfaces as an
    // unhandled rejection (regression guard, not mutation-proven: the canary
    // test asserts zero unhandled rejections).
  };

  waitSnapshot(entry);
}

/**
 * Drain `onError`: log what teardown drops, then tear down (never release)
 * the key's live entry — the inline comment below carries the intent.
 */
export function teardownFailedDrainCycle(opts: {
  entries: Map<string, CoalescingHoldEntry>;
  pendingReleases: Map<string, PendingSurvivorRelease>;
  key: string;
  err: unknown;
  failedEntry: CoalescingHoldEntry;
}): void {
  const { entries, pendingReleases, key, err, failedEntry } = opts;
  clearEntryTimers(failedEntry);
  const active = entries.get(key);
  const dropped = active ?? failedEntry;
  logger.error(
    {
      err,
      channelId: dropped.channelId,
      personalityId: dropped.personalityId,
      failedCycleId: failedEntry.cycleId,
      ...(active !== undefined
        ? {
            dropped: true,
            droppedCycleId: active.cycleId,
            droppedSurvivorNewest: active.newest !== null,
            droppedSkippedCount: active.skipped.length,
          }
        : { dropped: false }),
    },
    'Coalescing pending-save drain threw unexpectedly'
  );
  if (active !== undefined) {
    clearEntryTimers(active);
    if (pendingReleases.get(key)?.cycleId === active.cycleId) {
      pendingReleases.delete(key);
    }
    // A drain error means the cycle's state can no longer be trusted
    // to finalize safely, so the entry is torn down rather than
    // released on possibly-corrupt state; held triggers are dropped
    // and the drop is logged above.
    entries.delete(key);
  }
}
