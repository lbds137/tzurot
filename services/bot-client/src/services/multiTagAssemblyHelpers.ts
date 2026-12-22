/**
 * Assembly-phase helpers for MultiTagCoordinator.
 *
 * Extracted from `MultiTagCoordinator.ts` and `multiTagCoordinatorHelpers.ts`
 * so every coordinator module stays well under the 400-line `max-lines` cap.
 * Covers the in-flight window from `Promise.all(submitSlot)` through
 * `persistence.putEntry`:
 * - `AssemblingGroup`: tracks submitted jobIds and buffered early results.
 * - `registerSubmittedSlot`: registers `jobToGroup` synchronously before
 *   `jobTracker.trackJob` (or marks stale if shutdown began mid-submit).
 * - `bufferEarlyResult` / `applyEarlyResults`: captures fast results during
 *   assembly and transitions slots when assembly settles.
 * - `collectPendingJobIdsForShutdown`: gathers pending jobIds across both
 *   live entries and still-assembling fan-outs.
 * - `buildSlotSubmissionErrorOutcome`: synthesizes a safe-literal error
 *   outcome when slot submission throws.
 */

import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { JobTracker } from './JobTracker.js';
import type { ResolvedSlot } from './SlotResolver.js';
import type { SubmitChatJobResult } from './character/PersonalityChatManager.js';
import {
  buildSyntheticErrorResult,
  type RuntimeEntry,
  type SlotOutcome,
} from './multiTagCoordinatorHelpers.js';

const logger = createLogger('MultiTagAssemblyHelpers');

/**
 * In-flight assembly state for a fan-out whose slots are still being submitted
 * or persisted (`Promise.all(submitSlot)` through `persistence.putEntry`).
 * Keeping the group here lets `handleJobResult` buffer fast results without
 * racing `updateEntry`/`flushEntry` against `putEntry` or `registerJob`, and
 * lets `beginShutdown` mark already-submitted slots stale mid-assembly.
 */
export interface AssemblingGroup {
  submittedJobIds: Set<string>;
  earlyResults: Map<string, LLMGenerationResult>;
}

/**
 * Apply buffered early results onto still-pending slots of `entry`. Returns
 * the number of slots newly transitioned out of `'pending'` so callers can
 * tell whether additional results arrived while `putEntry` was in flight.
 */
export function applyEarlyResults(
  entry: RuntimeEntry,
  earlyResults: ReadonlyMap<string, LLMGenerationResult>
): number {
  let applied = 0;
  for (const slot of entry.slots) {
    if (slot.status !== 'pending') {
      continue;
    }
    const result = earlyResults.get(slot.jobId);
    if (result === undefined) {
      continue;
    }
    slot.result = result;
    slot.status = result.success === false ? 'errored' : 'completed';
    applied++;
  }
  return applied;
}

/**
 * Buffer a fast job result that arrived while its group is still assembling
 * (parallel slot submission or `putEntry` still in flight). Duplicate arrivals
 * for the same jobId are ignored; first arrival stops the slot's typing
 * indicator via `jobTracker.completeJob`.
 */
export function bufferEarlyResult(
  assembling: AssemblingGroup,
  jobId: string,
  groupId: string,
  result: LLMGenerationResult,
  jobTracker: { completeJob(jobId: string): unknown }
): void {
  if (assembling.earlyResults.has(jobId)) {
    logger.warn(
      { jobId, groupId },
      'handleJobResult: early result already buffered during assembly — ignoring'
    );
    return;
  }
  assembling.earlyResults.set(jobId, result);
  jobTracker.completeJob(jobId);
}

/**
 * Outcome of {@link registerSubmittedSlot}:
 * - `'registered'` — `jobToGroup` and `jobTracker` now track this slot.
 * - `'duplicate'` — another active group or tracker entry already owns `jobId`;
 *   nothing was overwritten.
 * - `'shutting-down'` — shutdown began mid-submit; ownership/tracking were
 *   skipped and the jobId was marked stale best-effort.
 */
export type RegisterSubmittedSlotResult = 'registered' | 'duplicate' | 'shutting-down';

/**
 * Register a submitted slot's coordinator ownership synchronously BEFORE
 * `jobTracker.trackJob` so a fast result arriving while sibling slots are
 * still submitting sees `ownsJob === true` and buffers in `assemblingGroups`
 * instead of falling through to single-personality delivery.
 *
 * Refuses to overwrite ownership or tracking when `jobId` is already owned by
 * an active group or tracked by `jobTracker` (defense-in-depth alongside the
 * gateway's `duplicate` flag), returning `'duplicate'` so the caller treats
 * the slot as a duplicate instead of stranding the original owner.
 *
 * When shutdown began while the slot's submit HTTP call was in flight, skip
 * in-memory ownership and tracker registration, mark the newly-created jobId
 * stale best-effort so a post-restart result is discarded, and return
 * `'shutting-down'`.
 */
export function registerSubmittedSlot(opts: {
  submitted: Extract<SubmitChatJobResult, { kind: 'submitted' }>;
  groupId: string;
  assembling: AssemblingGroup;
  shuttingDown: boolean;
  jobToGroup: Map<string, string>;
  jobTracker: Pick<JobTracker, 'trackJob'> & Partial<Pick<JobTracker, 'isTracking'>>;
  persistence: { markStale(...jobIds: string[]): Promise<void> };
  onMarkedStale: () => void;
}): RegisterSubmittedSlotResult {
  const {
    submitted,
    groupId,
    assembling,
    shuttingDown,
    jobToGroup,
    jobTracker,
    persistence,
    onMarkedStale,
  } = opts;
  if (shuttingDown) {
    onMarkedStale();
    void persistence.markStale(submitted.jobId).catch(err => {
      logger.warn(
        { err, jobId: submitted.jobId, groupId },
        'Failed to mark post-shutdown submitted slot stale'
      );
    });
    return 'shutting-down';
  }
  const existingGroupId = jobToGroup.get(submitted.jobId);
  const alreadyTracked = jobTracker.isTracking?.(submitted.jobId) === true;
  if (existingGroupId !== undefined || alreadyTracked) {
    logger.error(
      {
        jobId: submitted.jobId,
        groupId,
        existingGroupId,
        alreadyTracked,
      },
      'Duplicate jobId already active — refusing to overwrite group ownership or tracker'
    );
    return 'duplicate';
  }
  jobToGroup.set(submitted.jobId, groupId);
  assembling.submittedJobIds.add(submitted.jobId);
  try {
    // Register with JobTracker for typing-indicator refresh + context
    // storage, but skip ordering-service registration (the coordinator
    // owns the group-level entry) and skip the single-job recovery mirror
    // (MultiTagPersistence owns this slot's durable state; a second entry
    // would let both recovery paths adopt the job and deliver it twice).
    // sweepSilently: the coordinator's safety timeout is what tells the user about
    // a lost slot (not verified here), so the tracker's sweep must not send a
    // second notice; it only releases the slot (pinned in JobTracker.test.ts).
    jobTracker.trackJob(submitted.jobId, submitted.trackingContext, {
      skipOrderingRegistration: true,
      skipRecoveryPersistence: true,
      sweepSilently: true,
    });
  } catch (trackErr) {
    jobToGroup.delete(submitted.jobId);
    assembling.submittedJobIds.delete(submitted.jobId);
    throw trackErr;
  }
  return 'registered';
}

/**
 * Remove an unpromoted group from `assemblingGroups` and clear any `jobToGroup`
 * pointers that still reference it. No-op when `promoteAssembledEntry` (or
 * degradation) already removed `groupId` from `assemblingGroups`.
 */
export function cleanupUnpromotedAssembly(
  groupId: string,
  assembling: AssemblingGroup,
  assemblingGroups: Map<string, AssemblingGroup>,
  jobToGroup: Map<string, string>
): void {
  if (!assemblingGroups.delete(groupId)) {
    return;
  }
  for (const jobId of assembling.submittedJobIds) {
    if (jobToGroup.get(jobId) === groupId) {
      jobToGroup.delete(jobId);
    }
  }
}

/**
 * Log and build a `'duplicate'` `SlotOutcome` when the gateway matched an
 * active deduplication reservation for a slot.
 */
export function buildDuplicateSlotOutcome(
  sourceMessageId: string,
  resolved: ResolvedSlot,
  jobId: string
): Extract<SlotOutcome, { kind: 'duplicate' }> {
  logger.info(
    {
      jobId,
      personalityId: resolved.personality.id,
      sourceMessageId,
    },
    'Multi-tag slot matched duplicate job — skipping duplicate group tracking'
  );
  return {
    kind: 'duplicate',
    jobId,
    personality: resolved.personality,
  };
}

/**
 * Log and build a `'denied'` `SlotOutcome` when a slot's gate check refuses
 * submission (denylist / NSFW / channel restriction).
 */
export function buildDeniedSlotOutcome(
  sourceMessageId: string,
  resolved: ResolvedSlot,
  denied: Extract<SubmitChatJobResult, { kind: 'denied' }>
): Extract<SlotOutcome, { kind: 'denied' }> {
  logger.debug(
    {
      reason: denied.reason,
      personalityId: resolved.personality.id,
      sourceMessageId,
    },
    'Multi-tag slot denied — omitting from fan-out'
  );
  return {
    kind: 'denied',
    personality: resolved.personality,
    reason: denied.reason,
    silent: denied.silent === true,
  };
}

/**
 * Synthesize an `'errored'` `SlotOutcome` when a slot's submission throws
 * (transient infra failure, e.g. gateway write-timeout). `technicalMessage`
 * is a safe literal so raw exception text never reaches the rendered spoiler.
 */
export function buildSlotSubmissionErrorOutcome(
  sourceMessageId: string,
  resolved: ResolvedSlot,
  err: unknown
): Extract<SlotOutcome, { kind: 'errored' }> {
  logger.error(
    { err, personalityId: resolved.personality.id, sourceMessageId },
    'Multi-tag slot submission threw — synthesizing as errored slot'
  );
  const spec = buildSyntheticErrorResult(resolved.personality, {
    requestId: sourceMessageId,
    category: ApiErrorCategory.UNKNOWN,
    type: ApiErrorType.UNKNOWN,
    technicalMessage: 'Slot submission failed',
  });
  return {
    kind: 'errored',
    personality: resolved.personality,
    isAutoResponse: resolved.isAutoResponse,
    spec,
  };
}

/**
 * Collect every pending jobId across both live entries and still-assembling
 * fan-outs for graceful shutdown stale-marking, clearing each live entry's
 * safety timer along the way.
 *
 * Shutdown-window tradeoff: early results already buffered in
 * `assembling.earlyResults` before `putEntry` finished live only in memory and
 * are not persisted during shutdown (acceptable for this narrow window).
 */
export function collectPendingJobIdsForShutdown(
  entries: Iterable<RuntimeEntry>,
  assemblingGroups: Iterable<AssemblingGroup>
): string[] {
  const pendingJobIds: string[] = [];
  for (const entry of entries) {
    for (const slot of entry.slots) {
      if (slot.status === 'pending') {
        pendingJobIds.push(slot.jobId);
      }
    }
    clearTimeout(entry.timeoutHandle);
  }
  for (const assembling of assemblingGroups) {
    for (const jobId of assembling.submittedJobIds) {
      if (!assembling.earlyResults.has(jobId)) {
        pendingJobIds.push(jobId);
      }
    }
  }
  return pendingJobIds;
}
