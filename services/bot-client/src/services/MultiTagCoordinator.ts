/**
 * MultiTagCoordinator — orchestrates the multi-tag fan-out flow.
 *
 * For a single triggering message, fans N AI jobs out in parallel and
 * waits for all to complete before delivering responses in slot order
 * as an atomic burst to Discord.
 *
 * Lifecycle (happy path):
 *   1. PersonalityTriggerProcessor resolves slots and calls startFanOut.
 *   2. Coordinator submits N jobs via PersonalityChatManager, persists the
 *      entry to Redis, registers a group entry with ResponseOrderingService,
 *      and arms a safety-net timeout.
 *   3. As each result arrives, MessageHandler routes to handleJobResult
 *      (via the ownsJob check). Coordinator buffers, updates Redis.
 *   4. When all slots are non-pending, flushEntry delivers them in slot
 *      order via SlotDeliveryService, persists assistant messages, then
 *      tears down (Redis entry deleted, in-memory state cleared, timeout
 *      cancelled).
 *
 * Restart contract: in-memory state is volatile. On graceful shutdown, all
 * pending slot jobIds are added to a Redis stale set. Post-restart, results
 * arriving for those jobIds are discarded by the MessageHandler stale check
 * (the handler returns 'delivered', so deliverJobResult still confirms and the
 * gateway row becomes reclaimable).
 * MultiTagRecovery scans the persisted entries on startup, polls BullMQ for
 * each pending slot's authoritative job state, and adopts the entries back
 * into this coordinator — so user-facing experience after a
 * restart-mid-fan-out is "responses arrive a bit later" rather than "no
 * response, please retry."
 */

import { randomUUID } from 'node:crypto';
import type { Queue } from 'bullmq';
import { MULTI_TAG } from '@tzurot/common-types/constants/message';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { PersonalityChatManager } from './character/PersonalityChatManager.js';
import { createSharedNsfwGate, type NsfwGate } from './character/sharedNsfwGate.js';
import type { JobTracker } from './JobTracker.js';
import type { ResponseOrderingService } from './ResponseOrderingService.js';
import type { SlotDeliveryService } from './SlotDeliveryService.js';
import type { MultiTagPersistence, SyntheticTimeoutContext } from './MultiTagPersistence.js';
import { type ResolvedSlot } from './SlotResolver.js';
import { recoverRealResultsAtDeadline } from './multiTagRecoveryHelpers.js';
import { CoalescingHoldRegistry } from './CoalescingHoldRegistry.js';

const logger = createLogger('MultiTagCoordinator');

// `RuntimeSlot` and `RuntimeEntry` shapes plus the `buildSlotContext` /
// `toSnapshot` projections live in a sibling file so this orchestrator
// stays under the `max-lines` cap and the projections are unit-testable
// independently.
export type { RuntimeEntry } from './multiTagCoordinatorHelpers.js';
import {
  applyEarlyResults,
  bufferEarlyResult,
  buildDeniedSlotOutcome,
  buildDuplicateSlotOutcome,
  buildSlotSubmissionErrorOutcome,
  cleanupUnpromotedAssembly,
  collectPendingJobIdsForShutdown,
  registerSubmittedSlot,
  type AssemblingGroup,
} from './multiTagAssemblyHelpers.js';
import {
  buildRuntimeEntry,
  markTimedOutSlots,
  partitionSlotSubmissions,
  toSnapshot,
  type RuntimeEntry,
  type SlotOutcome,
  type StartFanOutInput,
} from './multiTagCoordinatorHelpers.js';
import {
  degradeAndDeliverEarlySlots,
  deliverGroup,
  deliverErroredOutcomes,
  handleAllSlotsUnavailable,
} from './multiTagDeliveryFlow.js';

export interface MultiTagCoordinatorDeps {
  chatManager: PersonalityChatManager;
  jobTracker: JobTracker;
  orderingService: ResponseOrderingService;
  slotDelivery: SlotDeliveryService;
  persistence: MultiTagPersistence;
  /**
   * BullMQ queue handle for the AI-requests queue. Used by the safety
   * timeout's last-chance re-poll: before synthesizing a timeout error for
   * a still-pending slot, the coordinator checks the job's authoritative
   * state — a completed or failed job whose event was lost (listener-attach
   * gap around a restart, deploy-killed QueueEvents) delivers its REAL
   * result instead. Shared with MultiTagRecovery's boot-time state poll.
   */
  queue: Queue;
}

export class MultiTagCoordinator {
  private readonly entries = new Map<string, RuntimeEntry>();
  /**
   * Fan-outs currently inside parallel slot submission or initial persistence.
   * Keyed by groupId; lets `handleJobResult` buffer fast results that land
   * before `entries` and `orderingService.registerJob` are live.
   */
  private readonly assemblingGroups = new Map<string, AssemblingGroup>();
  /** Reverse index: jobId → groupId. Updated synchronously on every slot submission/resume. */
  private readonly jobToGroup = new Map<string, string>();
  /**
   * Groups whose flush is currently in flight. Guards `flushEntry` against
   * double-invocation:
   *
   *   1. Concurrent same-process stream arrivals — two slot results landing
   *      before either's `await persistence.updateEntry` completes, both
   *      observing `allDone === true`. Without this guard, both would call
   *      flushEntry → double-delivery.
   *   2. Timer-race: safety-timeout fires after the last slot's
   *      handleJobResult began flushing but before `entries.delete` ran.
   *   3. Future recovery paths (follow-up PR) that may re-enter flushEntry
   *      for an already-flushing group.
   */
  private readonly flushingGroups = new Set<string>();
  private shuttingDown = false;
  /**
   * Whether any jobId has been marked stale during this process's lifetime
   * (via `beginShutdown` or `markStaleFromRecovery`). Gates the
   * `isStale` Redis SISMEMBER fast-path: if no shutdown has produced stale
   * jobIds, every regular single-personality result would otherwise pay a
   * pointless Redis roundtrip per arrival. Recovery on startup also flips
   * this — recovery marks the pre-restart jobIds stale.
   */
  private hasMarkedStale = false;
  private readonly holdRegistry: CoalescingHoldRegistry;

  constructor(private readonly deps: MultiTagCoordinatorDeps) {
    this.holdRegistry = new CoalescingHoldRegistry(deps.chatManager, async input =>
      this.startFanOut(input)
    );
  }

  /**
   * Submit AI jobs for every slot, persist coordinator state, and arm the
   * group-level ordering-service entry. Returns once submission is in flight;
   * results arrive asynchronously via handleJobResult.
   */
  async startFanOut(input: StartFanOutInput): Promise<void> {
    if (this.shuttingDown) {
      logger.warn(
        { sourceMessageId: input.message.id, slotCount: input.slots.length },
        'Refusing fan-out — coordinator is shutting down'
      );
      return;
    }
    if (input.slots.length === 0) {
      return;
    }

    // groupId is an internal coordinator token (Redis key suffix, ordering
    // service entry, jobId reverse-index value) — never a Discord-facing
    // identifier and never persisted across `channel_settings`. Non-
    // deterministic UUID is correct here; the deterministic-ID rule in
    // 00-critical.md applies to entity IDs that need to be reconstructible
    // from inputs.
    const groupId = randomUUID();
    const userMessageTime = new Date();
    const assembling: AssemblingGroup = { submittedJobIds: new Set(), earlyResults: new Map() };
    this.assemblingGroups.set(groupId, assembling);

    try {
      // Submit N jobs in parallel. Each submission collapses to a denied/duplicate
      // /held/errored outcome or a submitted slot with a jobId.
      const nsfwGate = createSharedNsfwGate(input.message);
      const slotSubmissions = await Promise.all(
        input.slots.map(async resolved =>
          this.submitSlot(input, resolved, nsfwGate, groupId, assembling)
        )
      );

      if (this.shuttingDown) {
        return;
      }

      const { runtimeSlots, erroredOutcomes } = partitionSlotSubmissions(slotSubmissions);

      if (runtimeSlots.length === 0) {
        await handleAllSlotsUnavailable(
          { message: input.message, channel: input.channel },
          slotSubmissions,
          erroredOutcomes,
          this.deps
        );
        return;
      }

      if (erroredOutcomes.length > 0) {
        // PARTIAL batch: some slots submitted, at least one submit threw. The
        // errored characters still owe the user their in-character error line —
        // without this, their outcomes were collected above and silently
        // dropped. Fire-and-forget (deliverErroredOutcomes contains its own
        // failures via allSettled): awaiting webhook sends here would delay
        // persistence and group registration while jobs are already running.
        void deliverErroredOutcomes(
          { message: input.message, channel: input.channel },
          erroredOutcomes,
          this.deps
        );
      }

      const timeoutHandle = setTimeout(() => {
        void this.handleSafetyTimeout(groupId).catch(err => {
          logger.error({ err, groupId }, 'Safety timeout handler threw unexpectedly');
        });
      }, MULTI_TAG.COORDINATOR_TIMEOUT_MS);

      const entry = buildRuntimeEntry({
        groupId,
        input,
        slots: runtimeSlots,
        userMessageTime,
        timeoutHandle,
      });

      // Ownership (`jobToGroup`) was already registered synchronously per slot
      // inside `submitSlot` before `jobTracker.trackJob`, closing the window
      // where a fast result arriving while sibling slots were still submitting
      // could fall through to single-personality delivery. Keep the group in
      // `assemblingGroups` across `putEntry` so results arriving during
      // submission OR persistence buffer in `assembling.earlyResults` instead
      // of racing `updateEntry`/`flushEntry` against `putEntry` or
      // `orderingService.registerJob`. Pre-applying submission-time early
      // results lets `putEntry` write the current slot states in one roundtrip.
      applyEarlyResults(entry, assembling.earlyResults);

      // The slots' BullMQ jobs are already submitted (uncancellable here)
      // and were registered with JobTracker by submitSlot using
      // `skipOrderingRegistration: true` (expecting the coordinator to
      // register the group). On putEntry failure we must register them
      // INDIVIDUALLY so their results still obey cross-message channel
      // ordering — and explicitly deliver any early results already accepted
      // during assembly (they won't be redelivered through ResultsListener).
      // Intra-fan-out slot order is lost (acceptable degradation), but
      // cross-message order and buffered results are preserved.
      try {
        await this.deps.persistence.putEntry(toSnapshot(entry));
      } catch (err) {
        this.assemblingGroups.delete(groupId);
        if (this.shuttingDown) {
          clearTimeout(timeoutHandle);
          return;
        }
        await degradeAndDeliverEarlySlots({
          entry,
          assembling,
          userMessageTime,
          err,
          entries: this.entries,
          jobToGroup: this.jobToGroup,
          orderingService: this.deps.orderingService,
          holdRegistry: this.holdRegistry,
          deps: this.deps,
        });
        return;
      }

      if (this.shuttingDown) {
        clearTimeout(timeoutHandle);
        return;
      }

      await this.promoteAssembledEntry(entry, assembling);
    } finally {
      cleanupUnpromotedAssembly(groupId, assembling, this.assemblingGroups, this.jobToGroup);
    }
  }

  /**
   * Promote an assembling fan-out to live state synchronously before any flush
   * or update: registers the single group-level ordering entry so an immediate
   * flush (all slots already terminal) drains its own registration cleanly.
   */
  private async promoteAssembledEntry(
    entry: RuntimeEntry,
    assembling: AssemblingGroup
  ): Promise<void> {
    this.assemblingGroups.delete(entry.groupId);
    const appliedDuringPersist = applyEarlyResults(entry, assembling.earlyResults);
    this.entries.set(entry.groupId, entry);
    this.deps.orderingService.registerJob(entry.channel.id, entry.groupId, entry.userMessageTime);

    logger.info(
      {
        groupId: entry.groupId,
        slotCount: entry.slots.length,
        slotJobIds: entry.slots.map(s => s.jobId),
        sourceMessageId: entry.sourceMessageId,
      },
      'Multi-tag fan-out started'
    );

    if (entry.slots.every(s => s.status !== 'pending')) {
      await this.flushEntry(entry);
      return;
    }
    if (appliedDuringPersist > 0) {
      await this.deps.persistence.updateEntry(toSnapshot(entry));
    }
  }

  /** O(1) check: is this jobId tracked by an in-flight multi-tag entry? */
  ownsJob(jobId: string): boolean {
    return this.jobToGroup.has(jobId);
  }

  /**
   * Adopt a runtime entry rebuilt by MultiTagRecovery on startup. Mirrors
   * the post-persistence branch of `startFanOut`: registers in-memory
   * ownership, hooks the group with the ordering service. If every slot
   * is already in a terminal state by the time we adopt (e.g., shutdown
   * happened mid-flush with all jobs already completed but Redis state
   * not yet deleted), flush immediately so the user finally sees the
   * delivery they were owed.
   *
   * Caller is responsible for arming the safety timer on `entry.timeoutHandle`
   * before calling this — the coordinator only clears it on flush.
   */
  async adoptRehydratedEntry(entry: RuntimeEntry): Promise<void> {
    this.entries.set(entry.groupId, entry);
    for (const slot of entry.slots) {
      this.jobToGroup.set(slot.jobId, entry.groupId);
    }
    this.deps.orderingService.registerJob(entry.channel.id, entry.groupId, entry.userMessageTime);

    const allDone = entry.slots.every(s => s.status !== 'pending');
    if (allDone) {
      // Every slot was already terminal at recovery time — flush now so
      // the user receives the delivery they were waiting on.
      await this.flushEntry(entry);
    }
  }

  /**
   * Public re-arm path for the safety timeout, intended for recovery.
   * Internal flushes drive the timeout via the timer set in `startFanOut`;
   * recovery sets up its own timer (since it didn't go through startFanOut)
   * and needs a way to invoke the same handler. Forwards to the private
   * implementation.
   */
  async handleSafetyTimeoutPublic(groupId: string): Promise<void> {
    await this.handleSafetyTimeout(groupId);
  }

  /**
   * Whether `isStale` could possibly return true given the coordinator's
   * lifetime state. Gates the Redis SISMEMBER short-circuit in
   * `MessageHandler.handleJobResult`: if no shutdown has produced stale
   * jobIds and recovery hasn't run, every non-multi-tag result would
   * otherwise pay a wasted Redis roundtrip. Becomes `true` after either
   * `beginShutdown` writes stale jobIds OR recovery calls
   * `noteRecoveryMarkedStale`.
   */
  get staleCheckNeeded(): boolean {
    return this.hasMarkedStale;
  }

  /**
   * Recovery hook: when MultiTagRecovery marks pre-restart jobIds stale on
   * startup, it must inform the coordinator so the fast-path skip flag
   * activates. Without this, recovery's stale writes would be invisible to
   * the staleCheckNeeded getter and the stale check would be skipped for
   * jobs that actually need it.
   */
  noteRecoveryMarkedStale(): void {
    this.hasMarkedStale = true;
  }

  /** Async check: was this jobId marked stale on a previous shutdown? */
  async isStale(jobId: string): Promise<boolean> {
    return this.deps.persistence.isStale(jobId);
  }

  /**
   * Remove a jobId from the stale set. Called by MessageHandler after a
   * stale result is discarded so the Redis SET doesn't grow unboundedly
   * across the lifetime of the bot.
   */
  async clearStale(jobId: string): Promise<void> {
    await this.deps.persistence.clearStale(jobId);
  }

  /**
   * Buffer a slot result. When all slots in the group reach a terminal
   * state, flush the group as an atomic burst.
   */
  async handleJobResult(jobId: string, result: LLMGenerationResult): Promise<void> {
    const groupId = this.jobToGroup.get(jobId);
    if (groupId === undefined) {
      logger.warn({ jobId }, 'handleJobResult called for unknown jobId — ignoring');
      return;
    }
    const assembling = this.assemblingGroups.get(groupId);
    if (assembling !== undefined) {
      bufferEarlyResult(assembling, jobId, groupId, result, this.deps.jobTracker);
      return;
    }
    const entry = this.entries.get(groupId);
    if (entry === undefined) {
      logger.warn({ jobId, groupId }, 'handleJobResult: group entry missing — ignoring');
      return;
    }

    const slot = entry.slots.find(s => s.jobId === jobId);
    if (slot === undefined) {
      // jobId exists in jobToGroup but the in-memory entry's slot list
      // doesn't contain it — possible if updateEntry races with a delete
      // or if an in-memory/Redis state divergence happens during a crash
      // edge case. Logging this catches the case the silent skip would
      // hide.
      logger.warn({ jobId, groupId }, 'handleJobResult: slot not found in entry — ignoring');
      return;
    }
    if (slot.status !== 'pending') {
      logger.warn(
        { jobId, groupId, status: slot.status },
        'handleJobResult: slot not pending — ignoring'
      );
      return;
    }

    slot.result = result;
    slot.status = result.success === false ? 'errored' : 'completed';

    // Clear this slot's typing-indicator entry (the JobTracker context goes
    // away, but the group continues to drive typing via the remaining
    // pending slots' intervals).
    this.deps.jobTracker.completeJob(jobId);

    const allDone = entry.slots.every(s => s.status !== 'pending');
    if (allDone) {
      // Last slot — skip the intermediate snapshot write. `deliverGroup`'s
      // `deleteEntry` is about to run; one Redis roundtrip instead of two
      // (write-then-delete) for state about to disappear.
      await this.flushEntry(entry);
      return;
    }

    // Snapshot the updated state so a mid-flush crash leaves recoverable
    // progress in Redis (the next process won't re-submit completed slots).
    await this.deps.persistence.updateEntry(toSnapshot(entry));
  }

  /**
   * Begin graceful shutdown. Marks every pending slot's jobId as stale so
   * post-restart arrivals are discarded. Does NOT clear the Redis entries
   * — they self-expire via TTL today, and a future recovery path can pick
   * them up on next startup to re-submit fresh jobs.
   */
  async beginShutdown(): Promise<void> {
    this.shuttingDown = true;
    const allPendingJobIds = collectPendingJobIdsForShutdown(
      this.entries.values(),
      this.assemblingGroups.values()
    );
    if (allPendingJobIds.length > 0) {
      await this.deps.persistence.markStale(...allPendingJobIds);
      this.hasMarkedStale = true;
      logger.info(
        {
          entryCount: this.entries.size,
          assemblingCount: this.assemblingGroups.size,
          staleJobIdCount: allPendingJobIds.length,
        },
        'Multi-tag coordinator shutdown — pending jobIds marked stale for recovery'
      );
    }
    this.entries.clear();
    this.assemblingGroups.clear();
    this.jobToGroup.clear();
    this.flushingGroups.clear();
    this.holdRegistry.clear();
  }

  /**
   * Submit one slot's AI job through the chat manager. Returns a `SlotOutcome`
   * discriminated union: `'submitted'` with tracking details, `'held'` when an
   * activation trigger coalesces into an in-flight generation's hold slot,
   * `'denied'` on a genuine refusal (denylist / NSFW / channel gate), or
   * `'errored'` (with a synthetic error result) when submission throws
   * (transient infra failure, e.g. a gateway write-timeout persisting the
   * trigger message).
   */
  private async submitSlot(
    input: StartFanOutInput,
    resolved: ResolvedSlot,
    nsfwGate: NsfwGate,
    groupId: string,
    assembling: AssemblingGroup
  ): Promise<SlotOutcome> {
    try {
      const result = await this.holdRegistry.submitOrHoldSlot(input, resolved, nsfwGate);
      if (result.kind === 'held') {
        return { kind: 'held', personality: resolved.personality };
      }
      if (result.kind === 'duplicate') {
        return buildDuplicateSlotOutcome(input.message.id, resolved, result.jobId);
      }
      if (result.kind !== 'submitted') {
        return buildDeniedSlotOutcome(input.message.id, resolved, result);
      }
      const registration = registerSubmittedSlot({
        submitted: result,
        groupId,
        assembling,
        shuttingDown: this.shuttingDown,
        jobToGroup: this.jobToGroup,
        jobTracker: this.deps.jobTracker,
        persistence: this.deps.persistence,
        onMarkedStale: () => {
          this.hasMarkedStale = true;
        },
      });
      if (registration !== 'registered') {
        return { kind: registration, jobId: result.jobId, personality: resolved.personality };
      }
      return {
        kind: 'submitted',
        jobId: result.jobId,
        personality: resolved.personality,
        personaId: result.trackingContext.personaId,
        ...(result.trackingContext.turnMode && { turnMode: result.trackingContext.turnMode }),
        source: resolved.source,
        isAutoResponse: resolved.isAutoResponse,
      };
    } catch (err) {
      return buildSlotSubmissionErrorOutcome(input.message.id, resolved, err);
    }
  }

  /**
   * All slots reached a terminal state — deliver them as a slot-ordered
   * burst via the response-ordering service. The ordering callback hands
   * delivery back to `deliverGroup`, which sends each slot sequentially.
   */
  private async flushEntry(entry: RuntimeEntry): Promise<void> {
    // Self-protecting invariant: never run flush twice for the same group.
    // The caller-side guards (`handleJobResult` checks slot status;
    // `handleSafetyTimeout` checks remaining-pending count) are correct
    // today, but recovery paths landing in the follow-up PR will multiply
    // call-sites — make the invariant local to flushEntry itself so future
    // divergence can't cause double-delivery.
    if (this.flushingGroups.has(entry.groupId)) {
      logger.warn(
        { groupId: entry.groupId },
        'flushEntry called twice for same group — ignoring second call'
      );
      return;
    }
    this.flushingGroups.add(entry.groupId);
    // Set inside the deliverFn callback so the finally below can tell a real
    // delivery from a handleResult that threw or returned without delivering.
    let delivered = false;
    try {
      logger.info(
        {
          groupId: entry.groupId,
          slotCount: entry.slots.length,
          slotStates: entry.slots.map(s => ({ id: s.personality.id, status: s.status })),
        },
        'Multi-tag flush — handing to ordering service'
      );

      // Pass a synthetic result to the ordering service; the real per-slot
      // delivery happens inside the deliverFn callback. Content uses a
      // non-XML-shaped sentinel to avoid any accidental interaction with
      // log sanitizers or XML text extractors should it ever leak.
      const syntheticResult: LLMGenerationResult = {
        requestId: entry.groupId,
        success: true,
        content: '[multi-tag-bundle]',
      };

      await this.deps.orderingService.handleResult(
        entry.channel.id,
        entry.groupId,
        syntheticResult,
        entry.userMessageTime,
        async () => {
          delivered = true;
          await this.holdRegistry.deliverAndRelease(entry, async () =>
            deliverGroup(entry, this.deps)
          );
        }
      );
    } finally {
      // Delivery-contingent hold release first: if the ordering service threw
      // before running deliverFn, or returned without delivering, the pairs'
      // holds would otherwise sit silently up to HOLD_DEADLINE_MS. Gated on
      // the flag because the ordering service may buffer deliverFn past
      // handleResult's return; a jobId-filtered release on a cycle that moved
      // on is a no-op, so a later real delivery stays safe.
      if (!delivered) {
        void this.holdRegistry.releaseEntrySlots(entry).catch((err: unknown) => {
          logger.error(
            { err, groupId: entry.groupId },
            'Hold release after undelivered flush threw unexpectedly'
          );
        });
      }
      // Unconditional in-memory teardown. Runs whether `handleResult`
      // delivered the group successfully, threw before invoking deliverFn,
      // or returned without delivering (e.g., ordering service rejected
      // the registration). Delivery-contingent cleanup (confirmDelivery,
      // DM-session write, persistence.deleteEntry) stays in `deliverGroup`
      // because those should only run when the group actually delivered.
      clearTimeout(entry.timeoutHandle);
      this.entries.delete(entry.groupId);
      for (const slot of entry.slots) {
        this.jobToGroup.delete(slot.jobId);
      }
      this.flushingGroups.delete(entry.groupId);
    }
  }

  /**
   * Safety-net timeout: a slot's result never arrived (gateway disconnect,
   * worker crash, etc). Before giving up, re-poll BullMQ once per pending
   * slot — the job may have finished with its completion event lost (the
   * listener-attach gap around a restart, or a deploy that killed the old
   * QueueEvents subscription). A real result or authoritative failure
   * delivers through the canonical handleJobResult path; only slots with
   * nothing recoverable are marked timedout and flushed synthetically.
   */
  private async handleSafetyTimeout(groupId: string): Promise<void> {
    const entry = this.entries.get(groupId);
    if (entry === undefined) {
      return; // already cleaned up
    }
    if (!entry.slots.some(s => s.status === 'pending')) {
      return; // race: flush completed while timer fired
    }

    await recoverRealResultsAtDeadline(this.deps.queue, entry, async (jobId, result) =>
      this.handleJobResult(jobId, result)
    );

    // The re-poll deliveries above may have terminal-ized every slot and
    // flushed the group (handleJobResult flushes on all-done, deleting the
    // entry). Re-read state rather than trusting the pre-poll snapshot.
    const entryAfterRepoll = this.entries.get(groupId);
    if (entryAfterRepoll === undefined) {
      return; // group fully recovered with real results — nothing to synthesize
    }
    const stillPending = entryAfterRepoll.slots.filter(s => s.status === 'pending');
    if (stillPending.length === 0) {
      return;
    }
    markTimedOutSlots(entryAfterRepoll, stillPending, this.deps);
    await this.flushEntry(entryAfterRepoll);
  }

  /**
   * Read the synthetic-timeout recovery context for a jobId (or null). Proxy
   * to the persistence layer so MessageHandler can check for a late-result
   * recovery without taking a direct persistence dependency — mirrors the
   * `isStale`/`clearStale` proxy pattern.
   */
  async getSyntheticTimeout(jobId: string): Promise<SyntheticTimeoutContext | null> {
    return this.deps.persistence.getSyntheticTimeout(jobId);
  }

  /** Clear a synthetic-timeout marker after a late result is handled. Proxy. */
  async clearSyntheticTimeout(jobId: string): Promise<void> {
    await this.deps.persistence.clearSyntheticTimeout(jobId);
  }

  /**
   * Release any coalescing hold waiting on `completedJobId` for `(channelId, personalityId)`.
   * Proxy for the single-personality delivery path (`MessageHandler.handleMessageJobResult`)
   * so a fast result that bypassed coordinator ownership still releases its hold on delivery
   * instead of waiting out `HOLD_DEADLINE_MS`. No-op when no matching hold entry exists.
   */
  async releaseHold(
    channelId: string,
    personalityId: string,
    completedJobId: string
  ): Promise<void> {
    await this.holdRegistry.release(channelId, personalityId, completedJobId);
  }
}
