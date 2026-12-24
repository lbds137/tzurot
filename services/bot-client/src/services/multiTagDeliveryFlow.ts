/**
 * Delivery flow for MultiTagCoordinator. Extracted into a sibling file so
 * the coordinator itself stays under the 400-line `max-lines` cap.
 *
 * **What lives here**: the slot-burst delivery (`deliverGroup`) and its
 * per-slot helper (`deliverSlot`). Both run AFTER `flushEntry` has
 * registered the group with the ordering service and the ordering buffer
 * has decided this group's turn has arrived. Errors here are
 * delivery-side concerns; the coordinator's in-memory state has already
 * been cleaned up unconditionally by `flushEntry`'s `finally` block.
 *
 * **What stays in the coordinator**: orchestration (startFanOut,
 * handleJobResult, beginShutdown, adoptRehydratedEntry, safety timeout),
 * stale-set state, and the in-memory `entries` / `jobToGroup` maps.
 *
 * Both exported functions take a `DeliveryFlowDeps` shape (a subset of
 * `MultiTagCoordinatorDeps`) so the coordinator can pass `this.deps` in
 * without forcing a circular import.
 */

import type { Message } from 'discord.js';
import { ApiErrorCategory, ApiErrorType } from '@tzurot/common-types/constants/error';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { type LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import { requestIdFromLlmJobId } from '@tzurot/common-types/utils/llmJobId';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  reportJobError,
  reportQuotaFallbackRescue,
} from '../observability/ErrorChannelReporter.js';
import { buildErrorContent } from '../utils/buildErrorContent.js';
import { pickNewDMActivePersonality } from './SlotResolver.js';
import { applyEarlyResults, type AssemblingGroup } from './multiTagAssemblyHelpers.js';
import {
  buildSlotContext,
  buildSyntheticErrorResult,
  degradeToPerSlotOrdering,
  logAllDeniedDecision,
  shouldSuppressAllFailedNotice,
  toSnapshot,
  type ErroredSlotOutcome,
  type RuntimeEntry,
  type RuntimeSlot,
  type SlotOutcome,
} from './multiTagCoordinatorHelpers.js';
import type {
  SlotDeliveryContext,
  SlotDeliveryService,
  EphemeralErrorContext,
} from './SlotDeliveryService.js';
import { PartialDeliveryError } from './partialDelivery.js';
import { confirmDelivery, setDmSessionPersonality } from '../utils/gatewayServiceCalls.js';
import type { MultiTagPersistence } from './MultiTagPersistence.js';

/**
 * Subset of `MultiTagCoordinatorDeps` that the delivery flow actually
 * touches. Defined locally (rather than imported from MultiTagCoordinator)
 * to avoid a circular module dependency. The flow doesn't need
 * chatManager / jobTracker / orderingService.
 */
export interface DeliveryFlowDeps {
  slotDelivery: SlotDeliveryService;
  persistence: MultiTagPersistence;
}

const logger = createLogger('MultiTagDeliveryFlow');

/**
 * A slot is deliverable via the success path only when its job completed,
 * the result claims success, and the content is a non-empty string. Mirrors
 * the boundary validation in `MessageHandler.handleSinglePersonalityResult`
 * so multi-tag and single-personality paths handle empty content identically.
 */
function hasUsableContent(slot: { status: string; result?: LLMGenerationResult }): boolean {
  return (
    slot.status === 'completed' &&
    slot.result !== undefined &&
    slot.result.success !== false &&
    typeof slot.result.content === 'string' &&
    slot.result.content.length > 0
  );
}

/**
 * Send the error notice for a slot with no usable success content. Builds the
 * persona-voiced synthetic result, reports it, and delivers it. The slot is
 * marked delivered only when the notice reached Discord.
 *
 * @returns true when the error notice was sent.
 */
async function deliverSlotErrorNotice(
  entry: RuntimeEntry,
  slot: RuntimeSlot,
  deps: DeliveryFlowDeps,
  slotContext: SlotDeliveryContext
): Promise<boolean> {
  // The synthetic result takes the slot's own request id, as the failure
  // listener, orphan sweep and recovery do, so the reference the user sees
  // and the diagnostic update name this turn's request. That update only
  // finds a row if ai-worker stored one for the request (not verified here).
  // A slot with no job id falls back to the group id.
  //
  // Enrich the synthetic result with the personality's own `errorMessage`
  // and a structured `errorInfo` so `buildErrorContent` renders the
  // character's voice instead of the generic bot fallback. Without this,
  // safety-timeout flushes show "Sorry, I encountered an error..." even
  // when the persona has a configured error message.
  const isTimeout = slot.status === 'timedout';
  const category = isTimeout ? ApiErrorCategory.TIMEOUT : ApiErrorCategory.UNKNOWN;
  const technicalMessage = isTimeout ? 'Response timed out' : 'No response received';
  // When `slot.result` is defined but lacks `personalityErrorMessage`, the
  // unguarded `??` would short-circuit and `buildErrorContent` would render
  // the generic DEFAULT_ERROR instead of the persona-voice fallback. This
  // applies to two paths: (a) `JobFailureListener` / `MultiTagRecovery`
  // synthesize a failure result without enriching it; (b) ai-worker rarely
  // emits an empty-content success result that fails `hasUsableContent`
  // but lacks the error metadata. Overlay the personality's `errorMessage`
  // before passing through so the user sees the character's voice.
  const baseSynthetic: LLMGenerationResult =
    slot.result ??
    buildSyntheticErrorResult(slot.personality, {
      requestId: slot.jobId.length > 0 ? requestIdFromLlmJobId(slot.jobId) : entry.groupId,
      category,
      type: isTimeout ? ApiErrorType.TRANSIENT : ApiErrorType.UNKNOWN,
      technicalMessage,
    });
  const synthetic: LLMGenerationResult =
    baseSynthetic.personalityErrorMessage === undefined &&
    slot.personality.errorMessage !== undefined
      ? { ...baseSynthetic, personalityErrorMessage: slot.personality.errorMessage }
      : baseSynthetic;
  // Owner-channel visibility for the prefix-trigger path: MessageHandler's
  // two job-result handlers report before their deliverError calls, and this
  // slot-error branch is the multi-tag equivalent — without it, a persona
  // erroring at a user via `&tag` never reaches the error channel (the
  // beta.207 smoke test caught exactly this). Skip-listed expected
  // categories are filtered inside reportJobError itself.
  reportJobError(synthetic, slot.personality.name);
  const reached = await deps.slotDelivery.deliverError(
    buildErrorContent(synthetic),
    synthetic,
    slotContext
  );
  // Marked only when the notice reached Discord. A notice that failed to
  // send leaves the slot unmarked; the marker is not written for it here.
  if (reached) {
    await deps.persistence.markSlotDelivered(slot.jobId);
  }
  return reached;
}

/**
 * Deliver a single slot's response (success or error), error-contained
 * so a failing slot can't block its siblings in the burst. Shared by
 * `deliverGroup` and `deliverDegradedEarlySlots`.
 *
 * @returns true when this slot's content reached Discord (or a prior run
 * already sent it): the success send, an error notice that was sent, or a
 * partial send's chunks. Callers confirm the slot's gateway row only on true.
 */
async function deliverSlot(
  entry: RuntimeEntry,
  slot: RuntimeSlot,
  deps: DeliveryFlowDeps
): Promise<boolean> {
  if (slot.alreadyDelivered === true) {
    // Set by MultiTagRecovery from the prior process's slot-delivered marker.
    // The user already has this slot's message; re-sending it here would turn
    // a sibling slot's late flush into a duplicate.
    logger.info(
      { groupId: entry.groupId, slotIndex: slot.slotIndex, jobId: slot.jobId },
      'Slot already delivered by a prior run — skipping re-send'
    );
    return true;
  }
  const slotContext = buildSlotContext(entry, slot);
  // Set once the slot's content has reached Discord, so a bookkeeping throw
  // after that send (the marker write) still reports the slot as delivered.
  let reached = false;
  try {
    // Parity with MessageHandler.handleSinglePersonalityResult: a slot
    // marked `completed` with `success !== false` can still carry empty
    // or non-string content (rare upstream edge cases like rate-limit
    // soft-fail). Without this guard, deliverSuccess would throw, the
    // per-slot catch below would swallow it, and the user would get NO
    // response AND no error for that slot. Route through the error path
    // so the user at least sees a fallback message.
    if (hasUsableContent(slot)) {
      // Owner-channel visibility for the quota-fallback rescue, mirroring
      // MessageHandler's success-path check.
      reportQuotaFallbackRescue(slot.result, slot.personality.name);
      await deps.slotDelivery.deliverSuccess(
        slot.result as LLMGenerationResult & { success: true },
        slotContext
      );
      reached = true;
      await deps.persistence.markSlotDelivered(slot.jobId);
      return true;
    }
    if (slot.status === 'completed' && slot.result !== undefined) {
      logger.warn(
        {
          groupId: entry.groupId,
          slotIndex: slot.slotIndex,
          personalityId: slot.personality.id,
          hasContent: slot.result.content !== undefined && slot.result.content !== null,
          contentType: typeof slot.result.content,
        },
        'Slot result completed but content missing/empty — routing to error path'
      );
    }
    reached = await deliverSlotErrorNotice(entry, slot, deps, slotContext);
    return reached;
  } catch (err) {
    logger.error(
      {
        err,
        groupId: entry.groupId,
        slotIndex: slot.slotIndex,
        personalityId: slot.personality.id,
      },
      'Slot delivery threw — continuing to next slot'
    );
    // This catch sends no error notice (unlike MessageHandler's error paths),
    // so a PartialDeliveryError's delivered chunks are persisted alone as the
    // turn's single row — deliverSuccess itself persisted nothing before
    // throwing. persistPartialDelivery never throws, so a failure here can't
    // stop a sibling slot's delivery. The slot-delivered marker is also set
    // here because the slot's chunks reached Discord and its turn row is
    // persisted, so crash recovery must not re-dispatch it (a re-dispatch
    // would send the full response again beside the visible partial chunks
    // and write a second, divergent row). Pinned by "persists a
    // PartialDeliveryError's delivered chunks alone and still delivers the
    // sibling slot" in multiTagDeliveryFlow.test.ts.
    if (err instanceof PartialDeliveryError && slot.result !== undefined) {
      await deps.slotDelivery.persistPartialDelivery(err, slot.result, slotContext);
      await deps.persistence.markSlotDelivered(slot.jobId);
    }
    // A partial send's chunks already reached Discord, so it counts as
    // delivered even though its tail failed. Otherwise, a throw after the
    // content reached Discord keeps `reached`; any other throw reports false.
    return reached || err instanceof PartialDeliveryError;
  }
}

/**
 * Confirm one slot's gateway row (`PENDING_DELIVERY` → `DELIVERED`). Skips
 * `timedout` slots: ai-worker wrote no job result for them, so the call would
 * be a guaranteed 404. Best-effort: failures are logged, never thrown.
 */
async function confirmSlot(entry: RuntimeEntry, slot: RuntimeSlot): Promise<void> {
  if (slot.status === 'timedout') {
    return;
  }
  await confirmDelivery(slot.jobId).catch(err => {
    logger.warn(
      { err, jobId: slot.jobId, groupId: entry.groupId },
      'confirmDelivery failed after multi-tag flush'
    );
  });
}

/**
 * Sequentially send each slot's response to Discord in slot order. Called
 * by the ordering service when the group's turn arrives (i.e., no earlier
 * channel message is waiting).
 */
export async function deliverGroup(entry: RuntimeEntry, deps: DeliveryFlowDeps): Promise<void> {
  const reachedSlots: RuntimeSlot[] = [];
  for (const slot of entry.slots) {
    if (await deliverSlot(entry, slot, deps)) {
      reachedSlots.push(slot);
    }
  }

  // If the resolver's cap dropped tagged personalities, append a one-line
  // notice so the user knows fewer characters responded than tagged.
  // The mixed vocabulary is deliberate and matches the sibling comments in
  // MultiTagCoordinator / MultiTagPersistence / multiTagCoordinatorHelpers:
  // the resolver drops slots carrying `LoadedPersonality`, which is what the
  // type is actually called, while `character` is the word the user is shown.
  // Sent AFTER the slot burst so it appears in correct order in the
  // channel. Best-effort — log on failure but don't impact cleanup.
  if (entry.truncated) {
    try {
      // The cap floor is 1, so the singular is a reachable admin choice.
      const subject = entry.maxTags === 1 ? 'character responds' : 'characters respond';
      await entry.message.reply(`_(Only the first ${entry.maxTags} tagged ${subject}.)_`);
    } catch (err) {
      logger.warn({ err, groupId: entry.groupId }, 'Failed to send multi-tag truncation notice');
    }
  }

  // Best-effort delivery confirmation (clears Redis stream entries), for the
  // slots whose content reached Discord (`deliverSlot` returned true). A slot
  // whose send threw, or whose error notice failed, is not confirmed: its row
  // stays PENDING_DELIVERY as the record of an unreceived reply. Skipping
  // `timedout` slots happens inside `confirmSlot`: ai-worker never wrote a
  // JobResult row for them. Their real confirmation happens only if a
  // late result lands and is delivered (handlers/lateResultRecovery.ts).
  //
  // Slots an earlier process already sent (`alreadyDelivered`) are NOT
  // skipped, despite looking like the same redundant-call class. The
  // slot-delivered marker is written inside the per-slot loop above, while
  // this fan-out runs after the whole loop and `deleteEntry` after that — so
  // a marker is not evidence the confirm for that slot ran, and skipping it
  // could leave a genuinely delivered slot's row PENDING_DELIVERY, which is
  // then held until the cleanup's age limit.
  await Promise.all(reachedSlots.map(slot => confirmSlot(entry, slot)));

  // For DM channels, record the new active personality so the next bare
  // DM message routes to the textually-last-tagged character. Best-effort
  // — failures logged inside setDmSessionPersonality, not thrown.
  //
  // Also clear the backfill-tried sentinel: a session just materialized,
  // so any prior "we already scanned and found nothing" cache is now
  // stale. Without this, a previously-empty DM that got a fan-out today
  // would wait up to 1h (sentinel TTL) before bare DMs could route via
  // the fast path. Fire-and-forget — failure is logged inside the method.
  if (entry.guildId === null) {
    const newActive = pickNewDMActivePersonality(
      entry.slots.map(s => ({
        personality: s.personality,
        source: s.source,
        isAutoResponse: s.isAutoResponse,
      }))
    );
    if (newActive !== null) {
      // Both fire-and-forget: setDmSessionPersonality catches internally
      // and clearDMBackfillTried fails open. Mixing await+void here would
      // mean a setDmSessionPersonality throw would prevent the sentinel
      // clear from firing (next line is unreachable on throw), which is
      // surprising behavior.
      void setDmSessionPersonality(entry.channel.id, newActive.slug);
      void deps.persistence.clearDMBackfillTried(entry.channel.id);
    }
  }

  // In-memory teardown (clearTimeout, entries.delete, jobToGroup.delete,
  // flushingGroups.delete) is handled unconditionally by flushEntry's
  // finally — so a throw from orderingService.handleResult before this
  // callback runs doesn't leak entries. Only delivery-contingent cleanup
  // (Redis persistence delete) belongs here.
  //
  // Cleanup failure must not propagate up through the ordering-service
  // callback: the user-visible delivery already succeeded above, and the
  // stale Redis entry will self-clean via the 30-min TTL. A noisy log
  // here would misrepresent "delivery failed" to operators watching
  // logs; log-and-swallow is the correct posture.
  await deps.persistence.deleteEntry(toSnapshot(entry)).catch(err => {
    logger.warn(
      { err, groupId: entry.groupId },
      'Failed to delete coordinator entry from Redis — TTL will reclaim'
    );
  });

  logger.info(
    {
      groupId: entry.groupId,
      deliveredCount: reachedSlots.length,
      slotCount: entry.slots.length,
    },
    'Multi-tag group delivered and cleaned up'
  );
}

/**
 * Roll back an assembling fan-out after `putEntry` throws: apply any early
 * results that arrived during the failed persistence roundtrip, degrade
 * remaining slots to per-slot ordering, and deliver already-buffered early
 * slots through `orderingService` so they are neither lost nor left stranding
 * the channel queue.
 */
export async function degradeAndDeliverEarlySlots(opts: {
  entry: RuntimeEntry;
  assembling: AssemblingGroup;
  userMessageTime: Date;
  err: unknown;
  entries: Map<string, RuntimeEntry>;
  jobToGroup: Map<string, string>;
  orderingService: {
    registerJob(channelId: string, jobId: string, userMessageTime: Date): unknown;
    handleResult(
      channelId: string,
      jobId: string,
      result: LLMGenerationResult,
      userMessageTime: Date,
      deliverFn: (jobId: string, result: LLMGenerationResult) => Promise<void>
    ): Promise<void>;
  };
  holdRegistry: { releaseEntrySlots(entry: RuntimeEntry): Promise<void> };
  deps: DeliveryFlowDeps;
}): Promise<void> {
  applyEarlyResults(opts.entry, opts.assembling.earlyResults);
  degradeToPerSlotOrdering({
    entry: opts.entry,
    runtimeSlots: opts.entry.slots,
    timeoutHandle: opts.entry.timeoutHandle,
    userMessageTime: opts.userMessageTime,
    err: opts.err,
    entries: opts.entries,
    jobToGroup: opts.jobToGroup,
    orderingService: opts.orderingService,
    holdRegistry: opts.holdRegistry,
  });
  await deliverDegradedEarlySlots(
    opts.entry,
    opts.userMessageTime,
    opts.orderingService,
    opts.deps
  );
}

/**
 * Deliver any slots whose results already arrived during assembly before
 * `putEntry` failed and the group degraded to per-slot ordering.
 *
 * Those slots were already accepted by `MultiTagCoordinator.handleJobResult`
 * (which answered 'deferred' and did not confirm them), so they will never be
 * redelivered through `ResultsListener`. Each one is confirmed here, once, right
 * after its own `deliverSlot` reports it reached Discord. Routing each resolved
 * slot through `orderingService.handleResult` after `degradeToPerSlotOrdering`
 * registered its jobId preserves cross-message channel ordering and clears its
 * pending ordering entry instead of stranding the channel queue.
 */
async function deliverDegradedEarlySlots(
  entry: RuntimeEntry,
  userMessageTime: Date,
  orderingService: {
    handleResult(
      channelId: string,
      jobId: string,
      result: LLMGenerationResult,
      userMessageTime: Date,
      deliverFn: (jobId: string, result: LLMGenerationResult) => Promise<void>
    ): Promise<void>;
  },
  deps: DeliveryFlowDeps
): Promise<void> {
  for (const slot of entry.slots) {
    if (slot.status === 'pending' || slot.result === undefined) {
      continue;
    }
    try {
      await orderingService.handleResult(
        entry.channel.id,
        slot.jobId,
        slot.result,
        userMessageTime,
        async () => {
          if (await deliverSlot(entry, slot, deps)) {
            await confirmSlot(entry, slot);
          }
        }
      );
    } catch (err) {
      logger.error(
        { err, groupId: entry.groupId, jobId: slot.jobId, slotIndex: slot.slotIndex },
        'Failed to deliver buffered early slot after persistence degrade'
      );
    }
  }
}

/**
 * The errored variant of the coordinator's `SlotOutcome`, carried into the
 * all-failed delivery so each character can speak its own error line.
 * Defined in multiTagCoordinatorHelpers beside the union it projects and
 * re-exported here (the original import point) — a type-only import from
 * this module would make helpers → deliveryFlow → helpers a cycle depcruise
 * flags.
 */
export type { ErroredSlotOutcome };

/**
 * Deliver each errored character's OWN error line via its webhook
 * (in-character), in parallel. Shared by the all-failed notice below and by
 * the coordinator's PARTIAL-batch path (some slots submitted, others threw
 * at submit time) — without the latter, an errored persona in a mixed batch
 * was collected but never delivered, silently dropping its error line.
 *
 * **Bypasses the ordering buffer intentionally**, in both callers: these are
 * UI feedback messages for submit-time failures known immediately, not async
 * AI responses — routing them through `ResponseOrderingService` would also
 * mean persisting them into the recovery snapshot for a rare edge.
 */
export async function deliverErroredOutcomes(
  source: { message: Message; channel: TypingChannel },
  erroredOutcomes: ErroredSlotOutcome[],
  deps: Pick<DeliveryFlowDeps, 'slotDelivery'>
): Promise<void> {
  const { message, channel } = source;
  // Each errored character speaks in its own voice; `allSettled` (not `all`)
  // keeps the error-containment local — one failing send can't drop a
  // sibling's delivery even if `deliverErrorNoPersist` is ever refactored to
  // throw (today it swallows internally, but the guarantee shouldn't rely on
  // that).
  await Promise.allSettled(
    erroredOutcomes.map(async outcome => {
      const context: EphemeralErrorContext = {
        message,
        channel,
        guildId: message.guildId,
        clientId: message.client.user?.id,
        personality: outcome.personality,
        isAutoResponse: outcome.isAutoResponse,
      };
      // Submit-time failures are system errors too (the job never reached the
      // queue). Denied slots never enter erroredOutcomes, so expected
      // user-level outcomes stay out of the owner channel.
      reportJobError(outcome.spec, outcome.personality.name);
      await deps.slotDelivery.deliverErrorNoPersist(
        buildErrorContent(outcome.spec),
        outcome.spec,
        context
      );
    })
  );
}

/**
 * Nothing was submitted — every slot was denied or errored. Two shapes:
 *
 * - **Any errored**: each errored character delivers its OWN error line via
 *   its webhook (in-character), in parallel. Denied slots stay silent — the
 *   user already knows a denylisted/NSFW-gated/channel-restricted character
 *   won't respond, and mixing a system "unavailable" line with in-character
 *   error replies just adds register-noise. Bounded by the multi-character cap
 *   upstream.
 * - **All denied**: a single system notice (no character has anything to say
 *   in-voice, and a per-persona "I'm unavailable" from each would confuse) —
 *   except when every denial wants silence (MUTE-silent or nsfw-blocked),
 *   which stays fully silent (guard below).
 */
export async function deliverAllFailedNotice(
  source: { message: Message; channel: TypingChannel },
  erroredOutcomes: ErroredSlotOutcome[],
  deps: Pick<DeliveryFlowDeps, 'slotDelivery'>,
  suppressNotice = false
): Promise<void> {
  const { message } = source;
  logger.info(
    {
      sourceMessageId: message.id,
      erroredCount: erroredOutcomes.length,
      suppressNotice,
    },
    'All multi-tag slots failed (denied or errored) — nothing to coordinate'
  );

  if (erroredOutcomes.length > 0) {
    await deliverErroredOutcomes(source, erroredOutcomes, deps);
    return;
  }

  // Every denial wants silence: MUTE's contract is "ignore but keep in
  // context", so posting the unavailable notice would announce the exact
  // denial MUTE exists to hide. Full silence is the feature.
  // An nsfw-blocked denial's verification prompt names age verification (or,
  // on `check-failed`, asks the user to retry) — either is more accurate
  // than the generic copy, which names denylist/private/restricted instead,
  // so a user who just verified would read it as a moderation block
  // (prod-observed).
  if (suppressNotice) {
    return;
  }

  // All denied — single system notice. Best-effort; if it fails, log only.
  try {
    await message.reply(
      '❌ None of the tagged characters are currently available. ' +
        'They may be private, on the denylist, or restricted in this channel.'
    );
  } catch (err) {
    logger.warn(
      { err, sourceMessageId: message.id },
      'Failed to send all-denied notice — user will see silence'
    );
  }
}

/**
 * Handle a fan-out batch where zero slots were submitted (every slot was
 * held, denied, or errored): compute notice suppression, log the decision,
 * and deliver any errored-character or all-denied feedback.
 */
export async function handleAllSlotsUnavailable(
  source: { message: Message; channel: TypingChannel },
  slotSubmissions: SlotOutcome[],
  erroredOutcomes: ErroredSlotOutcome[],
  deps: Pick<DeliveryFlowDeps, 'slotDelivery'>
): Promise<void> {
  const suppressNotice = shouldSuppressAllFailedNotice(slotSubmissions, erroredOutcomes);
  logAllDeniedDecision(source.message.id, slotSubmissions, suppressNotice);
  await deliverAllFailedNotice(source, erroredOutcomes, deps, suppressNotice);
}
