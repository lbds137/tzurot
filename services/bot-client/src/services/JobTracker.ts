/**
 * Job Tracker
 *
 * Tracks active AI jobs and manages Discord typing indicators while waiting.
 * Coordinates between job submission and async result delivery.
 * Stores all context needed to handle async results (moved from MessageHandler).
 */

import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import type { ModeEndedNotice } from '@tzurot/common-types/types/memory-modes';
import type { TurnMode } from '@tzurot/common-types/types/schemas/message';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import type { Message, MessageContextMenuCommandInteraction } from 'discord.js';
import type { z } from 'zod';
import type { RerollCheckResponseSchema } from '@tzurot/common-types/schemas/api/history';
import { sendTypingIndicator } from '../utils/typingErrorClassifier.js';
import type { ResponseOrderingService } from './ResponseOrderingService.js';

/**
 * Context fields shared by every PendingJobContext variant.
 * Hoisted so consumers (ordering routing in index.ts, ResponseOrderingService,
 * the result-delivery sender) can read them without narrowing on `kind`.
 */
interface BaseJobContext {
  channel: TypingChannel;
  /**
   * GuildId, null for DM channels. Used by the sender to pick webhook vs
   * DM delivery without re-deriving from channel type.
   */
  guildId: string | null;
  /** Bot's Discord application ID; used by the sender for TTS filenames. */
  clientId: string | undefined;
  userMessageTime: Date;
  personality: LoadedPersonality;
  personaId: string;
  /**
   * The privacy mode the turn ran under. Carried on the context so a result
   * that says nothing about the mode (a failure, an orphan notice) still writes
   * its rows with it. Absent when the turn had no mode to record.
   */
  turnMode?: TurnMode;
}

/**
 * Context for a job submitted via @mention / reply / auto-response —
 * any path that originates from a Discord Message.
 */
export interface MessageJobContext extends BaseJobContext {
  kind: 'message';
  message: Message;
  userMessageContent: string;
  /** True for channel-activation auto-responses (changes footer text). */
  isAutoResponse?: boolean;
  /** Same-author coalesced trigger message IDs held behind this turn. */
  skippedTriggerMessageIds?: string[];
  /**
   * One-time timed privacy-mode ended notice to render on the reply footer.
   * Kept off `RerollJobContext` so rerolls can never re-emit it.
   */
  endedMode?: ModeEndedNotice;
}

/**
 * Context for a job submitted via a character-turn slash command
 * (/chat, /random, /chime-in).
 * No anchor Message — the interaction is the entry point and delivery
 * goes to `channel` directly (webhook in guilds, channel.send in DMs).
 *
 * `requestId` is intentionally NOT stored here: it's available on the
 * incoming `LLMGenerationResult.requestId` at delivery time, which is
 * the canonical source for the diagnostic-id update.
 */
export interface SlashJobContext extends BaseJobContext {
  kind: 'slash';
  characterSlug: string;
  isWeighInMode: boolean;
  /**
   * Submitting user's Discord ID. Needed at delivery time so the response
   * sender can gate bot-owner-only signals (e.g., `ttsNotices`) by user.
   * MessageJobContext gets this from `message.author.id`; slash has no
   * Message anchor so it must be carried explicitly.
   */
  userId: string;
  /** Discord message ID(s) of the echoed user row(s), omitted for weigh-in turns. */
  triggerMessageIds?: string[];
  /**
   * One-time timed privacy-mode ended notice to render on the reply footer.
   * Kept off `RerollJobContext` so rerolls can never re-emit it.
   */
  endedMode?: ModeEndedNotice;
}

/**
 * Context for a reroll of an existing reply (message context menu).
 *
 * Delivery edits the old reply's Discord messages in place instead of posting,
 * so the result handler needs the clicking interaction (ephemeral replies), the
 * guard attempt that owns the per-row lock, and the preflight snapshot the
 * reroll was approved against. Never persisted for restart recovery: a
 * restart loses an in-flight reroll (the guard expires on its own TTL).
 */
export interface RerollJobContext extends BaseJobContext {
  kind: 'reroll';
  interaction: MessageContextMenuCommandInteraction;
  /** The history row being replaced. */
  rowId: string;
  /** Identifies this attempt; owns the per-row guard and keys the worker lock. */
  attemptId: string;
  /** What the gateway answered at preflight (the planned memory ids ride in it). */
  preflight: z.infer<typeof RerollCheckResponseSchema>;
}

const logger = createLogger('JobTracker');

// How long to keep sending the typing indicator before giving up. Typing
// indicator is purely visual; after this point we stop refreshing so Discord
// isn't showing a stale indicator forever. The job itself stays tracked so
// the result still delivers when it arrives.
const TYPING_INDICATOR_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

// When to surface a "this is taking longer than expected" notification to the
// user. Decoupled from TYPING_INDICATOR_TIMEOUT_MS so we can tune each
// independently — historical mistake was using one constant for both, which
// meant the notification fired too late (users gave up by 10 min) because it
// was bounded by the typing-indicator policy, not by UX desirability.
const TAKING_LONGER_NOTIFY_MS = 5 * 60 * 1000; // 5 minutes

// Discord typing lasts ~10s, refresh every 8s
const TYPING_INDICATOR_INTERVAL_MS = 8000;

// How much slot lifetime past TYPING_INDICATOR_TIMEOUT_MS a job gets before
// the orphan sweep acts on it if no result has arrived. Generous by design:
// legitimate late results should still land, but a genuine orphan (worker
// crashed, Redis partition never recovered, BullMQ lost the job) shouldn't
// sit in memory forever. This is a term of the ceiling below, not a flat
// wait from the moment the sweep is armed — `scheduleOrphanSweep` measures
// the delay from the job's startTime so a restart cannot extend the total.
// Total ceiling: 10 min typing + 30 min grace = 40 min.
const ORPHAN_SWEEP_GRACE_MS = 30 * 60 * 1000;

/**
 * The age at which the orphan sweep acts on a job with no result: the
 * typing-indicator cutoff plus the orphan-sweep grace period. The sweep
 * releases the slot then, except for a message or slash job handed to the
 * orphan handler: that slot stays until the handler's result is delivered, or
 * the handler rejects, so it can outlive this age (pinned by the
 * resolves-without-completing case in JobTracker.test.ts and the buffered case
 * in OrphanedJobNotifier.test.ts).
 *
 * Exported because recovery gates re-adoption on this exact ceiling, while
 * `SINGLE_JOB_CONTEXT_TTL_SEC` derives from the longer `EXPIRED_NOTICE_MAX_AGE_MS`
 * window so expired contexts survive long enough for a timeout notice.
 */
export const TRACKED_JOB_MAX_LIFETIME_MS = TYPING_INDICATOR_TIMEOUT_MS + ORPHAN_SWEEP_GRACE_MS;

/**
 * Context needed to handle async job results.
 * Discriminated on `kind` so the result-delivery path knows which
 * protocol surface (Message-shaped vs slash-shaped) the job came from.
 */
export type PendingJobContext = MessageJobContext | SlashJobContext | RerollJobContext;

/** The variants a restart can re-adopt (everything but a reroll). */
export type PersistableJobContext = MessageJobContext | SlashJobContext;

/**
 * Port for mirroring tracker slots to durable storage so a job in flight
 * across a restart can be re-adopted.
 *
 * Both methods are synchronous and must not throw: `record` runs on the
 * per-request submission path and `forget` once a Discord send has settled,
 * so neither may add latency or a failure mode to those paths. The
 * implementation (`SingleJobContextRecorder`) fires the Redis write without
 * awaiting it. Declared here rather than imported so the dependency points
 * one way — persistence knows about the tracker, never the reverse.
 */
export interface TrackedJobRecorder {
  record(jobId: string, context: PendingJobContext, startTime: number): void;
  forget(jobId: string): void;
}

interface TrackedJob {
  jobId: string;
  channelId: string;
  channel: TypingChannel;
  typingInterval: NodeJS.Timeout;
  startTime: number;
  context: PendingJobContext;
  /**
   * Set for coordinator-owned slots: the sweep releases them without the orphan
   * handler (pinned in JobTracker.test.ts).
   */
  sweepSilently?: boolean;
  /** Sent notification message, captured so completeJob can delete it on cleanup. */
  takingLongerMessage?: Message;
  /** Prevents re-sending the notification on every typing-interval tick. */
  notificationSent?: boolean;
  /**
   * Grace-period sweep timer scheduled when the typing cutoff fires. If the
   * real result arrives first, completeJob clears this. If it never arrives,
   * the sweep releases the slot or hands it to the orphan handler.
   */
  orphanSweep?: NodeJS.Timeout;
}

export class JobTracker {
  private activeJobs = new Map<string, TrackedJob>();
  private readonly inFlightOrphanHandlers = new Set<Promise<void>>();
  private orderingService?: ResponseOrderingService;
  private recorder?: TrackedJobRecorder;
  private onRerollOrphaned?: (context: RerollJobContext) => void;
  private onJobOrphaned?: (jobId: string) => Promise<void>;

  /**
   * Create a new JobTracker
   * @param orderingService - Optional service to ensure responses are delivered in order
   * @param recorder - Optional durable mirror of the in-memory slots, enabling
   *   restart recovery. Omitted in tests that don't exercise persistence.
   * @param onRerollOrphaned - Called when the orphan sweep releases a reroll
   *   slot, so the owner of the per-row guard can release it. Injected because
   *   the guard module imports this one.
   */
  constructor(
    orderingService?: ResponseOrderingService,
    recorder?: TrackedJobRecorder,
    onRerollOrphaned?: (context: RerollJobContext) => void
  ) {
    this.orderingService = orderingService;
    this.recorder = recorder;
    this.onRerollOrphaned = onRerollOrphaned;
  }

  /**
   * Set the handler for a message or slash job the orphan sweep finds with no
   * result. Late-bound: the handler needs collaborators that are built after
   * the tracker. The slot is still tracked when the handler is called (pinned
   * in JobTracker.test.ts).
   */
  setOrphanHandler(handler: (jobId: string) => Promise<void>): void {
    this.onJobOrphaned = handler;
  }

  /**
   * Start tracking a job and maintain typing indicator. The channel for the
   * typing-indicator loop is read from `context.channel` — single source of
   * truth shared with the result-delivery path (which also reads
   * `BaseJobContext.channel`).
   *
   * Pass `options.skipOrderingRegistration` when a higher-level coordinator
   * (e.g., MultiTagCoordinator) owns the ordering-service registration for a
   * group of jobs. The slot's individual job context still lives here for
   * typing-indicator refresh and result-routing lookup; only the
   * cross-message ordering hookup is skipped.
   *
   * Pass `options.skipRecoveryPersistence` when another component already owns
   * this job's durable recovery state (MultiTagCoordinator, whose slots are
   * persisted by `MultiTagPersistence`). Writing a second entry would let both
   * recovery paths adopt the same job on the next boot, delivering it twice.
   *
   * Pass `options.startTime` to preserve a job's ORIGINAL clock when
   * re-adopting it after a restart. Without it a recovered job would get a
   * fresh typing-indicator window and orphan-sweep budget on every deploy,
   * so a wedged job could hold a tracker slot indefinitely across restarts.
   *
   * Pass `options.sweepSilently` when another component already tells the user
   * about a lost reply (MultiTagCoordinator's safety timeout; that it does is
   * not verified here), so the orphan sweep releases the slot without calling
   * the orphan handler (pinned in JobTracker.test.ts).
   */
  trackJob(
    jobId: string,
    context: PendingJobContext,
    options: {
      skipOrderingRegistration?: boolean;
      skipRecoveryPersistence?: boolean;
      startTime?: number;
      sweepSilently?: boolean;
    } = {}
  ): void {
    const channel = context.channel;
    // Never replace an active tracker entry: keeping the original entry alive
    // preserves its typing indicator, durable recovery mirror, and ordering
    // ownership instead of orphaning the first caller's slot.
    if (this.activeJobs.has(jobId)) {
      logger.warn(
        { jobId, channelId: channel.id },
        'Job already tracked — keeping existing tracker entry'
      );
      return;
    }

    const startTime = options.startTime ?? Date.now();

    // Start typing indicator loop
    // Wrap async function to explicitly handle promise (setInterval expects void return)
    const typingInterval = setInterval(() => {
      void (async () => {
        const age = Date.now() - startTime;

        // Send "taking longer" notification once at the 5 min mark. Previously
        // this was bundled with the typing cutoff at 10 min — too late, users
        // gave up before seeing it.
        const tracked = this.activeJobs.get(jobId);
        if (tracked && tracked.notificationSent !== true && age > TAKING_LONGER_NOTIFY_MS) {
          // Set the flag BEFORE the await so concurrent interval ticks don't
          // double-send. Trade-off: if the send below fails, we don't retry
          // — user gets no notification in a degraded-channel scenario.
          // That's the intentional default (don't spam on transient errors);
          // do NOT move this flag after the await without understanding why.
          tracked.notificationSent = true;
          try {
            const notification = await channel.send(
              "⏱️ This is taking longer than expected. I'm still working on it - " +
                "you'll get a response when it's ready!"
            );
            // Race guard: if completeJob fired during the send's round-trip,
            // the tracked entry has been removed from activeJobs — completeJob
            // saw `takingLongerMessage === undefined` and skipped the delete.
            // Writing to the orphaned `tracked` object would leak the
            // notification. Detect and delete immediately in that case.
            if (this.activeJobs.get(jobId) === tracked) {
              tracked.takingLongerMessage = notification;
            } else {
              void notification.delete().catch(deleteErr => {
                logger.debug(
                  { err: deleteErr, jobId },
                  'Delete of orphaned taking-longer notification failed'
                );
              });
            }
          } catch (err) {
            logger.error({ err, jobId }, 'Failed to send taking-longer notification to user');
          }
        }

        // Stop typing indicator after max age, but KEEP tracking the job
        // (result will still be delivered when it arrives)
        if (age > TYPING_INDICATOR_TIMEOUT_MS) {
          logger.warn(
            { jobId, ageMs: age },
            'Job exceeded typing timeout - stopping indicator but keeping job tracked'
          );
          // Clear the typing interval to avoid rate limits, but DON'T remove the job
          // The job context must remain so we can deliver the result when it arrives
          clearInterval(typingInterval);
          // Arm an orphan sweep: if the result never arrives within the
          // grace period, release the tracker slot instead of leaking.
          this.scheduleOrphanSweep(jobId);
          return;
        }

        sendTypingIndicator(channel, {
          logger,
          source: 'interval-refresh',
          typingInterval,
          extraContext: { jobId },
        });
      })();
    }, TYPING_INDICATOR_INTERVAL_MS);

    // Send initial typing indicator immediately. Channel-unreachable at this
    // stage clears the interval we just armed so we don't wait a full
    // TYPING_INDICATOR_INTERVAL_MS for the next tick to discover the same.
    sendTypingIndicator(channel, {
      logger,
      source: 'initial',
      typingInterval,
      extraContext: { jobId },
    });

    this.activeJobs.set(jobId, {
      jobId,
      channelId: channel.id,
      channel,
      typingInterval,
      // Reuse the same clock reading captured at line 81 so the interval
      // closure's `age` calculation and any future caller inspecting
      // `TrackedJob.startTime` share one source of truth.
      startTime,
      context,
      sweepSilently: options.sweepSilently,
    });

    // Register with ordering service to ensure responses are delivered in message order.
    // For multi-tag jobs, MultiTagCoordinator owns the group-level ordering entry, so
    // individual slots skip this registration to avoid double-counting.
    if (this.orderingService && options.skipOrderingRegistration !== true) {
      this.orderingService.registerJob(channel.id, jobId, context.userMessageTime);
    }

    // Mirror the slot to durable storage so a restart can re-adopt it. Skipped
    // for multi-tag slots (see the options doc above) and when no recorder is
    // wired. Synchronous by contract — the write itself is fire-and-forget.
    if (this.recorder && options.skipRecoveryPersistence !== true) {
      this.recorder.record(jobId, context, startTime);
    }

    logger.info({ jobId, channelId: channel.id }, 'Started tracking job with context');
  }

  /**
   * Stop tracking a job and clear typing indicator
   * Returns the channel if job was tracked, null otherwise
   *
   * `keepRecoveryRecord` leaves the durable mirror in place; the caller must
   * call `forgetRecoveryRecord` once the reply is out, so a crash before the
   * send still leaves a record to re-adopt.
   */
  completeJob(jobId: string, options: { keepRecoveryRecord?: boolean } = {}): TypingChannel | null {
    const tracked = this.activeJobs.get(jobId);

    if (!tracked) {
      logger.warn({ jobId }, 'Attempted to complete untracked job');
      return null;
    }

    // Clear typing interval
    clearInterval(tracked.typingInterval);

    // Clear the orphan sweep timer if one was armed (job completed before
    // the grace period elapsed — the sweep is no longer needed).
    if (tracked.orphanSweep) {
      clearTimeout(tracked.orphanSweep);
    }

    // Clean up the "taking longer" notification if it was sent. The real
    // response is about to arrive, so leaving the notification in the channel
    // reads like a false signal that something's still wrong. Silent-swallow
    // delete failures — Discord can 404 (user deleted it) or 429 (rate
    // limited) and neither should throw out of completeJob.
    if (tracked.takingLongerMessage) {
      void tracked.takingLongerMessage.delete().catch(err => {
        logger.debug({ err, jobId }, 'Delete of taking-longer notification failed');
      });
    }

    const waitTime = Date.now() - tracked.startTime;
    logger.info(
      { jobId, channelId: tracked.channelId, waitTimeMs: waitTime },
      `Completed job after ${Math.round(waitTime / 1000)}s`
    );

    this.activeJobs.delete(jobId);

    // Drop the durable mirror too, unless the caller still needs it for a send
    // that may not finish. Unconditional otherwise: a multi-tag slot never had
    // one written (so the delete is a harmless no-op key miss), and leaving a
    // stale entry would have the next boot re-adopt a job that is already
    // done. Deliberately NOT done in `cleanup()` — a shutdown must LEAVE the
    // entries behind, since re-adopting them is the whole point.
    if (options.keepRecoveryRecord !== true) {
      this.recorder?.forget(jobId);
    }

    return tracked.channel;
  }

  /**
   * Drop the durable mirror of a job after its reply has been sent (or its
   * send has definitively failed). Pair with `completeJob(id, { keepRecoveryRecord: true })`.
   */
  forgetRecoveryRecord(jobId: string): void {
    this.recorder?.forget(jobId);
  }

  /**
   * Check if a job is being tracked
   */
  isTracking(jobId: string): boolean {
    return this.activeJobs.has(jobId);
  }

  /**
   * Get pending job context
   * Returns the context if job is tracked, null otherwise
   */
  getContext(jobId: string): PendingJobContext | null {
    const tracked = this.activeJobs.get(jobId);
    return tracked ? tracked.context : null;
  }

  /**
   * Get stats for monitoring
   */
  getStats(): { activeJobs: number; oldestJobAge: number | null } {
    const count = this.activeJobs.size;

    let oldestAge: number | null = null;
    if (count > 0) {
      const now = Date.now();
      for (const job of this.activeJobs.values()) {
        const age = now - job.startTime;
        if (oldestAge === null || age > oldestAge) {
          oldestAge = age;
        }
      }
    }

    return {
      activeJobs: count,
      oldestJobAge: oldestAge,
    };
  }

  /**
   * Cleanup on shutdown
   */
  cleanup(): void {
    logger.info({ activeJobs: this.activeJobs.size }, 'Cleaning up tracked jobs');

    for (const job of this.activeJobs.values()) {
      clearInterval(job.typingInterval);
      if (job.orphanSweep) {
        clearTimeout(job.orphanSweep);
      }
    }

    this.activeJobs.clear();
  }

  /**
   * Wait up to `timeoutMs` for any already-started orphan handlers to settle.
   * Returns `true` when all settled before the deadline, `false` on timeout.
   */
  async drainOrphanHandlers(timeoutMs: number): Promise<boolean> {
    if (this.inFlightOrphanHandlers.size === 0) {
      return true;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        Promise.allSettled(Array.from(this.inFlightOrphanHandlers)).then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Schedule the sweep that acts on the job if the result never arrives, at
   * `startTime + TRACKED_JOB_MAX_LIFETIME_MS`. Called when the typing
   * indicator cutoff fires. The sweep checks `activeJobs.has(jobId)` at fire
   * time — if the real result landed first, the entry is already gone and the
   * sweep is a no-op.
   */
  private scheduleOrphanSweep(jobId: string): void {
    const tracked = this.activeJobs.get(jobId);
    if (!tracked) {
      return;
    }
    // Guard against double-arming. The cutoff branch clearInterval()s
    // synchronously before calling this, so a second fire is unreachable
    // today — but if that ordering ever changes, overwriting `orphanSweep`
    // would leak the first timer. Cheap invariant to hold explicit.
    if (tracked.orphanSweep !== undefined) {
      return;
    }
    const { startTime } = tracked;
    // Derive the delay from the job's ORIGINAL clock rather than waiting a
    // flat grace period from here, so the sweep fires at
    // TRACKED_JOB_MAX_LIFETIME_MS no matter WHEN it is armed. A
    // freshly-submitted job reaches this line ~TYPING_INDICATOR_TIMEOUT_MS
    // after startTime, so the two forms agree; a job re-adopted after a
    // restart is already past the typing cutoff and takes the cutoff branch
    // on its first interval tick, where a flat grace period would restart
    // the clock and fire the sweep late. Floored at 0 so an
    // already-past-ceiling job sweeps on the next timer turn instead of
    // being handed a negative delay. Same shape as
    // MultiTagRecovery.armSafetyTimer, which preserves a group's original
    // deadline for the same reason. Pinned by the recovered-job case in
    // JobTracker.test.ts's orphan-sweep suite.
    const sweepDelayMs = Math.max(0, startTime + TRACKED_JOB_MAX_LIFETIME_MS - Date.now());
    tracked.orphanSweep = setTimeout(() => {
      if (this.activeJobs.has(jobId)) {
        this.sweepOrphan(tracked);
      }
    }, sweepDelayMs);
  }

  /** Act on a job that reached the sweep with no result. */
  private sweepOrphan(tracked: TrackedJob): void {
    const { jobId, context, startTime } = tracked;
    const handler = this.onJobOrphaned;
    if (handler !== undefined && context.kind !== 'reroll' && tracked.sweepSilently !== true) {
      logger.warn(
        { jobId, ageMs: Date.now() - startTime },
        'Orphan sweep — job never completed past grace period, handing to orphan handler'
      );
      this.runOrphanHandler(handler, tracked);
      return;
    }

    logger.warn(
      { jobId, ageMs: Date.now() - startTime },
      'Orphan sweep — job never completed past grace period, releasing tracker'
    );
    this.completeJob(jobId);
    if (context.kind === 'reroll') {
      try {
        this.onRerollOrphaned?.(context);
      } catch (err) {
        logger.warn({ err, jobId }, 'Reroll orphan handler failed');
      }
    }
  }

  /**
   * Call the orphan handler, leaving the slot tracked. It is released here only
   * if the handler fails and this same entry is still tracked. A handler that
   * resolves may have left its result buffered in the ordering service, so
   * nothing is released then. The sweep timer does not await this, so both a
   * synchronous throw and a rejection are caught (both pinned in
   * JobTracker.test.ts). Active promises are tracked so shutdown can bound-wait
   * via `drainOrphanHandlers`; `cleanup()` itself clears `activeJobs` without
   * waiting, so the handler's `isAnswered` check reads the job as answered once
   * its poll resolves and routes nothing (pinned in OrphanedJobNotifier.test.ts).
   */
  private runOrphanHandler(handler: (jobId: string) => Promise<void>, tracked: TrackedJob): void {
    const { jobId } = tracked;
    const releaseOnFailure = (err: unknown): void => {
      logger.warn({ err, jobId, channelId: tracked.channelId }, 'Orphan handler failed');
      if (this.activeJobs.get(jobId) === tracked) {
        this.completeJob(jobId);
      }
    };
    try {
      const run = handler(jobId).catch(releaseOnFailure);
      this.inFlightOrphanHandlers.add(run);
      void run.finally(() => {
        this.inFlightOrphanHandlers.delete(run);
      });
    } catch (err) {
      releaseOnFailure(err);
    }
  }
}
