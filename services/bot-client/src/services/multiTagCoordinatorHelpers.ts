/**
 * Pure helpers for MultiTagCoordinator. Extracted into a sibling file so
 * the coordinator stays under the 400-line `max-lines` cap and so these
 * projections can be unit-tested independently if desired.
 *
 * - `buildSlotContext`: project a runtime slot + its parent entry into the
 *   shape SlotDeliveryService consumes per delivery call.
 * - `toSnapshot`: project a runtime entry into the Redis-storable snapshot
 *   (drops live objects: message, channel, timer handle, personality
 *   instances). Used by persistence and recovery.
 */

import type { Message } from 'discord.js';
import {
  USER_ERROR_MESSAGES,
  type ApiErrorCategory,
  type ApiErrorType,
} from '@tzurot/common-types/constants/error';
import type { TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import type { LLMGenerationResult } from '@tzurot/common-types/types/schemas/generation';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import type { LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { SlotDeliveryContext } from './SlotDeliveryService.js';
import type { CoordinatorEntrySnapshot, MultiTagPersistence } from './MultiTagPersistence.js';
import type { ResolvedSlot, SlotSource } from './SlotResolver.js';
import type { JobTracker } from './JobTracker.js';
import type { SubmitChatJobResult } from './character/PersonalityChatManager.js';

const logger = createLogger('MultiTagCoordinatorHelpers');

/** Per-slot runtime state. Re-declared here so the helpers can be standalone. */
export interface RuntimeSlot {
  slotIndex: number;
  personality: LoadedPersonality;
  personaId: string;
  /**
   * The privacy mode this slot's turn ran under. Per slot, because one session
   * can be per character, so two slots of one fan-out may differ.
   */
  turnMode?: TurnMode;
  /** One-time timed privacy-mode ended notice for this slot. */
  endedMode?: ModeEndedNotice;
  source: SlotSource;
  isAutoResponse: boolean;
  jobId: string;
  status: 'pending' | 'completed' | 'errored' | 'timedout';
  result?: LLMGenerationResult;
  /**
   * Runtime-only marker set by `MultiTagRecovery` when the
   * `slot-delivered:{jobId}` Redis marker says a prior process already sent
   * this slot to Discord. Deliberately absent from `SlotSnapshot` — it is
   * derived from the marker at rehydration time, never persisted, so the
   * stored snapshot schema stays unchanged. `deliverSlot` skips a slot
   * carrying it (`multiTagDeliveryFlow.test.ts` — "skips a slot a prior run
   * already delivered"), which is what keeps a mixed entry's surviving
   * pending slot flushable without re-sending its delivered sibling.
   */
  alreadyDelivered?: boolean;
}

/** Per-fan-out runtime state. Mirrors the coordinator's private type. */
export interface RuntimeEntry {
  groupId: string;
  sourceMessageId: string;
  message: Message;
  channel: TypingChannel;
  guildId: string | null;
  clientId: string | undefined;
  userId: string;
  userMessageTime: Date;
  userMessageContent: string;
  slots: RuntimeSlot[];
  createdAt: number;
  timeoutHandle: NodeJS.Timeout;
  /**
   * Did the resolver's cap drop at least one tagged personality? Set at
   * fan-out start from `StartFanOutInput.truncated`; consumed by
   * `deliverGroup` to append a post-burst notice. Persisted to the
   * snapshot so the notice survives restart/recovery.
   */
  truncated: boolean;
  /**
   * The admin-configured cap this fan-out was resolved under. Stamped at
   * resolution time and persisted, so the truncation notice quotes the cap
   * that actually applied even if an admin changes the setting mid-flight.
   */
  maxTags: number;
}

/** Input shape for startFanOut — what PersonalityTriggerProcessor builds. */
export interface StartFanOutInput {
  message: Message;
  channel: TypingChannel;
  /** Slots already resolved (deduped, ordered, capped) by SlotResolver. */
  slots: ResolvedSlot[];
  /** Raw effective content to pass to each slot's AI submission. */
  content: string;
  /**
   * `true` if the resolver's cap dropped at least one tagged personality
   * (more unique candidates than the per-message `maxTags` cap below).
   * Surfaced as a one-line notice
   * after the slot-delivery burst so users see why fewer characters
   * responded than they tagged. Dedup-driven shrinkage (same character
   * tagged twice) doesn't count — caller decides.
   */
  truncated: boolean;
  /**
   * The cap that produced `slots` — the admin-configured
   * `multiTagMaxCharacters`, read once by the caller for this message.
   * Carried (rather than re-read at delivery) so the truncation notice quotes
   * the number the resolver actually applied.
   */
  maxTags: number;
}

/**
 * Build the SlotDeliveryContext for one slot. Pure projection — every field
 * is either constant across the group (channel/guild/clientId/message) or
 * slot-specific (personality/persona/isAutoResponse).
 */
export function buildSlotContext(entry: RuntimeEntry, slot: RuntimeSlot): SlotDeliveryContext {
  return {
    message: entry.message,
    channel: entry.channel,
    guildId: entry.guildId,
    clientId: entry.clientId,
    personality: slot.personality,
    personaId: slot.personaId,
    ...(slot.turnMode !== undefined && { turnMode: slot.turnMode }),
    ...(slot.endedMode !== undefined && { endedMode: slot.endedMode }),
    userMessageContent: entry.userMessageContent,
    userMessageTime: entry.userMessageTime,
    isAutoResponse: slot.isAutoResponse,
    recipientUserId: entry.userId,
  };
}

/**
 * Build the synthetic `success: false` result that drives an in-character
 * error reply. Single-sourced so both the per-slot delivery path
 * (`multiTagDeliveryFlow.deliverSlot`, safety-timeout / empty-content) and the
 * submit-failure path (`MultiTagCoordinator.submitSlot`'s catch) render the
 * character's voice identically. The user-visible line follows
 * `buildErrorContent`'s precedence — see that function rather than a copy
 * of its ladder here (`errorInfo.userMessage` is not read by it, though
 * still populated for the schema contract).
 */
export function buildSyntheticErrorResult(
  personality: LoadedPersonality,
  opts: {
    requestId: string;
    category: ApiErrorCategory;
    type: ApiErrorType;
    technicalMessage: string;
  }
): LLMGenerationResult {
  const { requestId, category, type, technicalMessage } = opts;
  return {
    requestId,
    success: false,
    error: technicalMessage,
    personalityErrorMessage: personality.errorMessage,
    errorInfo: {
      type,
      category,
      userMessage: USER_ERROR_MESSAGES[category],
      technicalMessage,
      referenceId: requestId,
      // No auto-retry fires on these synthesized paths; the user decides
      // whether to re-prompt after seeing the in-character error line.
      shouldRetry: false,
    },
  };
}

/** Project the runtime entry into the Redis-storable snapshot. */
export function toSnapshot(entry: RuntimeEntry): CoordinatorEntrySnapshot {
  return {
    groupId: entry.groupId,
    sourceMessageId: entry.sourceMessageId,
    channelId: entry.channel.id,
    guildId: entry.guildId,
    userId: entry.userId,
    userMessageTime: entry.userMessageTime.toISOString(),
    userMessageContent: entry.userMessageContent,
    slots: entry.slots.map(s => ({
      slotIndex: s.slotIndex,
      personalityId: s.personality.id,
      personalitySlug: s.personality.slug,
      // Persist the hot-path-resolved persona so recovery replays the
      // historically-correct attribution instead of re-resolving (which would
      // need Prisma + could attribute to a since-changed current persona).
      personaId: s.personaId,
      ...(s.turnMode !== undefined && { turnMode: s.turnMode }),
      ...(s.endedMode !== undefined && { endedMode: s.endedMode }),
      source: s.source,
      isAutoResponse: s.isAutoResponse,
      jobId: s.jobId,
      status: s.status,
    })),
    createdAt: entry.createdAt,
    truncated: entry.truncated,
    maxTags: entry.maxTags,
  };
}

/**
 * The outcome of one slot submission — a discriminated union carrying the
 * personality (and, for `errored`, the classified error) so downstream
 * handling can respond per-character instead of collapsing every failure to
 * an anonymous string.
 *
 * - `'submitted'` — a live job to coordinate.
 * - `'duplicate'` — the gateway matched an active deduplication reservation;
 *   the original trigger already owns tracking/delivery for this job, so this
 *   fan-out skips tracking and stays silent for this slot.
 * - `'shutting-down'` — coordinator shutdown began while this slot's submit
 *   was in flight; the job was marked stale without registering ownership or
 *   tracking, so this fan-out discards it silently.
 * - `'held'` — an activation trigger coalesced into an in-flight generation's
 *   hold slot (its user row is already saved and its follow-up submits on
 *   release), or a released survivor dropped because its message was deleted
 *   during the hold; the current fan-out stays silent for this slot.
 * - `'denied'` — a genuine refusal: the character can't respond (denylisted,
 *   NSFW-gated, or restricted here). The input was understood; the character
 *   simply isn't available. Rendered as a single system notice when the whole
 *   batch is denied — except when every denial wants silence (MUTE-silent or
 *   nsfw-blocked, whose verification prompt already names age verification),
 *   which stays fully silent.
 * - `'errored'` — an infrastructure failure: the submission threw (e.g. a
 *   gateway write-timeout while persisting the trigger message). Transient.
 *   Carries a synthetic `success:false` result so the character can deliver
 *   the error IN ITS OWN VOICE (its `errorMessage`, else a canned line).
 *
 * NOTE: the `'errored'`/`'submitted'` discriminants here are DISJOINT from
 * `RuntimeSlot.status`'s `'errored'`/`'completed'` — those are post-submission
 * job-lifecycle states (a submitted slot whose result came back failed). These
 * describe whether the submission itself succeeded; they only share spelling.
 */
export type SlotOutcome =
  | {
      kind: 'submitted';
      jobId: string;
      personality: LoadedPersonality;
      personaId: string;
      /** The slot's privacy mode, from the submitted job's tracking context. */
      turnMode?: TurnMode;
      /** One-time timed privacy-mode ended notice, from the submitted job's tracking context. */
      endedMode?: ModeEndedNotice;
      source: SlotSource;
      isAutoResponse: boolean;
    }
  | {
      kind: 'duplicate';
      jobId: string;
      personality: LoadedPersonality;
    }
  | {
      kind: 'shutting-down';
      jobId: string;
      personality: LoadedPersonality;
    }
  | {
      kind: 'held';
      personality: LoadedPersonality;
    }
  | {
      kind: 'denied';
      personality: LoadedPersonality;
      /** The gate's refusal reason, driving notice suppression. */
      reason: Extract<SubmitChatJobResult, { kind: 'denied' }>['reason'];
      silent?: boolean;
    }
  | {
      kind: 'errored';
      personality: LoadedPersonality;
      isAutoResponse: boolean;
      spec: LLMGenerationResult;
    };

/**
 * The errored variant of `SlotOutcome`, carried into the all-failed delivery
 * so each character can speak its own error line. Defined here beside the
 * union it projects — not in `multiTagDeliveryFlow` — because a type-only
 * import from that module would make helpers → deliveryFlow → helpers a
 * cycle depcruise flags. Re-exported from `multiTagDeliveryFlow` so the
 * original import points keep working.
 */
export interface ErroredSlotOutcome {
  personality: LoadedPersonality;
  isAutoResponse: boolean;
  spec: LLMGenerationResult;
}

/** Project a registered slot submission into its `SlotOutcome`. */
export function buildSubmittedSlotOutcome(
  submitted: Extract<SubmitChatJobResult, { kind: 'submitted' }>,
  resolved: ResolvedSlot
): Extract<SlotOutcome, { kind: 'submitted' }> {
  const { personaId, turnMode, endedMode } = submitted.trackingContext;
  return {
    kind: 'submitted',
    jobId: submitted.jobId,
    personality: resolved.personality,
    personaId,
    ...(turnMode !== undefined && { turnMode }),
    ...(endedMode !== undefined && { endedMode }),
    source: resolved.source,
    isAutoResponse: resolved.isAutoResponse,
  };
}

/**
 * Partition slot submissions into the dense runtime slots (submitted, status
 * `'pending'`) and the errored outcomes still owed an in-character error line.
 *
 * Dense slot indices: denied slots are skipped, surviving slots get 0..k-1.
 * The ResolvedSlot input may have had non-contiguous "logical" positions
 * (e.g., reply at 0, denied activation at 1, mention at 2 → dense becomes
 * [0:reply, 1:mention]). Recovery uses the snapshot's dense `slotIndex`
 * directly when rehydrating and never re-resolves from input — so the indices
 * are stable across the entry's lifetime and the dense numbering is the
 * canonical view.
 *
 * Denied outcomes need no accumulation — they render as a single system
 * notice only when the WHOLE batch is denied, and even that notice is
 * suppressed when every denial wants silence (both decided by the caller —
 * see `SlotOutcome`'s denied variant).
 */
export function partitionSlotSubmissions(slotSubmissions: SlotOutcome[]): {
  runtimeSlots: RuntimeSlot[];
  erroredOutcomes: Extract<SlotOutcome, { kind: 'errored' }>[];
} {
  const runtimeSlots: RuntimeSlot[] = [];
  const erroredOutcomes: Extract<SlotOutcome, { kind: 'errored' }>[] = [];
  let nextIndex = 0;
  for (const submission of slotSubmissions) {
    if (submission.kind !== 'submitted') {
      if (submission.kind === 'errored') {
        erroredOutcomes.push(submission);
      }
      continue;
    }
    runtimeSlots.push({
      slotIndex: nextIndex++,
      personality: submission.personality,
      personaId: submission.personaId,
      ...(submission.turnMode !== undefined && { turnMode: submission.turnMode }),
      ...(submission.endedMode !== undefined && { endedMode: submission.endedMode }),
      source: submission.source,
      isAutoResponse: submission.isAutoResponse,
      jobId: submission.jobId,
      status: 'pending',
    });
  }
  return { runtimeSlots, erroredOutcomes };
}

/**
 * Whether the all-failed notice is suppressed — judged on the non-held,
 * non-duplicate submissions only:
 *
 * - every slot held or deduplicated: nothing was denied, and every slot's
 *   response is already in flight or arrives on release — full silence.
 * - held/duplicate beside only silent denials (MUTE-silent or nsfw-blocked):
 *   the active/held slots' responses arrive on their own, and the denials want
 *   silence anyway.
 * - held/duplicate beside an overt BLOCK denial: the notice STAYS — the denial
 *   is real and the generic copy is accurate for it; the held/duplicate slot
 *   does not hide it.
 * - MUTE-silent: MUTE's contract is "ignore but keep in context", so posting
 *   the unavailable notice would announce the exact denial MUTE exists to
 *   hide. Full silence is the feature.
 * - nsfw-blocked: the verification prompt already names age verification
 *   (or, on `check-failed`, asks the user to retry) — either is more accurate
 *   than the generic copy, which names denylist/private/restricted instead,
 *   so a user who just verified would read it as a moderation block.
 *
 * Any errored outcome keeps the notice/delivery path (the errored characters
 * speak in their own voice via `deliverAllFailedNotice`); an empty batch never
 * suppresses. Pinned by the `shouldSuppressAllFailedNotice` table in
 * multiTagCoordinatorHelpers.test.ts.
 */
export function shouldSuppressAllFailedNotice(
  slotSubmissions: SlotOutcome[],
  erroredOutcomes: ErroredSlotOutcome[]
): boolean {
  const effective = slotSubmissions.filter(
    o => o.kind !== 'held' && o.kind !== 'duplicate' && o.kind !== 'shutting-down'
  );
  return (
    erroredOutcomes.length === 0 &&
    slotSubmissions.length > 0 &&
    (effective.length === 0 ||
      effective.every(
        o => o.kind === 'denied' && (o.silent === true || o.reason === 'nsfw-blocked')
      ))
  );
}

/**
 * Roll back the in-memory ownership written before the persistence
 * attempt and fall back to per-slot ordering registration. Called only
 * from `startFanOut` when `putEntry` throws — extracted (from the
 * coordinator) to keep both files under the `max-lines` cap.
 *
 * Cross-message ordering survives (each slot's jobId is registered
 * individually); intra-fan-out slot order is lost. The BullMQ jobs
 * are already submitted and can't be cancelled from here.
 *
 * **Why this doesn't touch `flushingGroups`**: `flushingGroups` is
 * only populated by `flushEntry` (the re-entry guard for the
 * deliver-burst path). `startFanOut` never adds to it, so the rollback
 * has nothing to clean up there.
 */
export function degradeToPerSlotOrdering(opts: {
  entry: RuntimeEntry;
  runtimeSlots: RuntimeSlot[];
  timeoutHandle: NodeJS.Timeout;
  userMessageTime: Date;
  err: unknown;
  entries: Map<string, RuntimeEntry>;
  jobToGroup: Map<string, string>;
  orderingService: {
    registerJob(channelId: string, jobId: string, userMessageTime: Date): unknown;
  };
  holdRegistry: { releaseEntrySlots(entry: RuntimeEntry): Promise<void> };
}): void {
  clearTimeout(opts.timeoutHandle);
  opts.entries.delete(opts.entry.groupId);
  for (const slot of opts.runtimeSlots) {
    opts.jobToGroup.delete(slot.jobId);
  }
  logger.error(
    {
      err: opts.err,
      groupId: opts.entry.groupId,
      sourceMessageId: opts.entry.sourceMessageId,
      slotCount: opts.runtimeSlots.length,
    },
    'Failed to persist multi-tag entry; degrading to per-slot ordered delivery'
  );
  for (const slot of opts.runtimeSlots) {
    opts.orderingService.registerJob(opts.entry.channel.id, slot.jobId, opts.userMessageTime);
  }
  void opts.holdRegistry.releaseEntrySlots(opts.entry).catch((err: unknown) => {
    logger.error(
      { err, groupId: opts.entry.groupId, sourceMessageId: opts.entry.sourceMessageId },
      'Hold release after degrade threw unexpectedly'
    );
  });
}

/**
 * Build the in-memory `RuntimeEntry` for a newly-assembled fan-out. Pure
 * projection extracted from `MultiTagCoordinator.startFanOut` to keep the
 * coordinator under the `max-lines` cap.
 */
export function buildRuntimeEntry(opts: {
  groupId: string;
  input: StartFanOutInput;
  slots: RuntimeSlot[];
  userMessageTime: Date;
  timeoutHandle: NodeJS.Timeout;
}): RuntimeEntry {
  const { groupId, input, slots, userMessageTime, timeoutHandle } = opts;
  return {
    groupId,
    sourceMessageId: input.message.id,
    message: input.message,
    channel: input.channel,
    guildId: input.message.guildId,
    clientId: input.message.client.user?.id,
    userId: input.message.author.id,
    userMessageTime,
    userMessageContent: input.content,
    slots,
    createdAt: Date.now(),
    timeoutHandle,
    truncated: input.truncated,
    maxTags: input.maxTags,
  };
}

/**
 * Mark still-pending slots as `'timedout'`, clear their typing trackers, and
 * write best-effort synthetic-timeout recovery markers before flushing.
 */
export function markTimedOutSlots(
  entry: RuntimeEntry,
  stillPending: RuntimeSlot[],
  deps: {
    jobTracker: Pick<JobTracker, 'completeJob'>;
    persistence: Pick<MultiTagPersistence, 'markSyntheticTimeout'>;
  }
): void {
  logger.warn(
    {
      groupId: entry.groupId,
      pendingSlotIds: stillPending.map(s => s.personality.id),
      pendingJobIds: stillPending.map(s => s.jobId),
    },
    'Multi-tag safety timeout — flushing with synthetic timeout errors'
  );
  for (const slot of stillPending) {
    slot.status = 'timedout';
    deps.jobTracker.completeJob(slot.jobId);
    // Persist a late-result recovery marker BEFORE flush (deleteEntry wipes
    // the snapshot + jobId index). If the real result lands within the TTL,
    // MessageHandler delivers it as a follow-up instead of dropping it.
    // Best-effort — the helper never throws into this path. The write is not
    // awaited, so a result arriving in the sub-millisecond window before the
    // marker lands would miss recovery — identical to pre-fix drop behavior,
    // and implausible in practice (a late result is seconds-to-minutes late).
    void deps.persistence.markSyntheticTimeout(slot.jobId, {
      channelId: entry.channel.id,
      guildId: entry.guildId,
      clientId: entry.clientId,
      personalitySlug: slot.personality.slug,
      recipientUserId: entry.userId,
      isAutoResponse: slot.isAutoResponse,
    });
  }
}

/**
 * Log the all-denied suppression decision and per-reason denial counts for
 * an all-failed multi-tag batch. Skipped entirely when any slot is held or
 * deduplicated — those slots already have an active or queued turn, so this is
 * not an all-denied batch.
 */
export function logAllDeniedDecision(
  sourceMessageId: string,
  slotSubmissions: SlotOutcome[],
  suppressNotice: boolean
): void {
  if (
    slotSubmissions.some(
      o => o.kind === 'held' || o.kind === 'duplicate' || o.kind === 'shutting-down'
    )
  ) {
    return;
  }
  logger.info(
    {
      sourceMessageId,
      suppressNotice,
      deniedTotal: slotSubmissions.length,
      nsfwBlocked: slotSubmissions.filter(o => o.kind === 'denied' && o.reason === 'nsfw-blocked')
        .length,
      muteSilent: slotSubmissions.filter(o => o.kind === 'denied' && o.silent === true).length,
    },
    'All multi-tag slots denied — suppression decision'
  );
}
