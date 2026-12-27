/**
 * SingleJobRecovery — startup hook that re-adopts single-personality jobs
 * left in flight by a bot restart.
 *
 * **Why this exists**: `JobTracker` holds its slots in memory, so a restart
 * erases the delivery target of every in-flight request. The ai-worker
 * survives this fine — a stalled job is re-queued and re-run — and publishes
 * its result to the `job-results` stream, where the new bot-client's consumer
 * group picks it up. But with no tracker context the result reaches
 * `MessageHandler` as an unknown job and is discarded, so a reply that was
 * generated (and paid for) never reaches the user.
 *
 * `MultiTagRecovery` solves the same problem for fan-outs by scanning
 * `multitag:entry:*`; single-personality requests had no equivalent, which is
 * why a recovery run could report `entriesScanned=0` while a single-tag reply
 * was being dropped.
 *
 * **Algorithm** (run BEFORE `ResultsListener.start()`, AFTER `client.login()`):
 *   1. Scan `singlejob:context:*` via `SingleJobPersistence.scanAll`.
 *   2. For each context, in order — every failure discards the entry, because
 *      a context we cannot rebuild is one we can never deliver to:
 *      - **Age gate**: older than `EXPIRED_NOTICE_MAX_AGE_MS` discards silently
 *        with no Discord fetch. Between `TRACKED_JOB_MAX_LIFETIME_MS` and
 *        `EXPIRED_NOTICE_MAX_AGE_MS`, recovery discards without re-adopting and,
 *        while `expiredFetchesUsed < MAX_EXPIRED_DISCARD_NOTICES`, fetches the
 *        channel (and personality, falling back to a sentinel) to post the
 *        shared timeout notice. Past the cap it discards silently.
 *      - Re-fetch the Discord channel (deleted channel / lost permissions →
 *        discard silently; nowhere to post).
 *      - Re-load the personality by id, falling back to slug — ids survive a
 *        rename between the write and this read. If unavailable, discard and
 *        post the timeout notice with a sentinel personality.
 *      - For a message-shaped context, re-fetch the source Message (the reply
 *        anchor the delivery path needs). If unavailable, discard and post the
 *        timeout notice with the loaded personality.
 *      - Re-adopt into `JobTracker` with the job's ORIGINAL `startTime`.
 *   3. The result then arrives on the stream and delivers through the normal
 *      path, because `JobTracker.getContext` now finds it.
 *
 * **No BullMQ state poll**, deliberately unlike `MultiTagRecovery`. That poll
 * feeds the coordinator's group-flush state machine, which has no analogue
 * here — and acting on it would be actively unsafe: a completed job can be
 * evicted from BullMQ by `removeOnComplete` while its stream entry is still
 * pending, so treating "job not found" as unrecoverable would re-introduce
 * the exact drop this module exists to prevent. Adoption is unconditional and
 * the tracker's existing orphan sweep bounds a job whose result never comes.
 *
 * **No re-dispatch of recovered results** either: the stream is the delivery
 * mechanism and it survives restarts (a consumer group re-reads unacked
 * entries). Dispatching at boot as well would need the whole
 * `slot-delivered` marker apparatus to deduplicate against it.
 *
 * **Degradation**: every Discord and personality lookup is individually
 * caught, and each entry is recovered inside its own try/catch, so no single
 * failure can throw out of startup.
 */

import type { Client, Message } from 'discord.js';
import { type TypingChannel } from '@tzurot/common-types/types/discord-types';
import { type LoadedPersonality } from '@tzurot/common-types/types/schemas/personality';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { fetchTypingChannel } from '../utils/fetchTypingChannel.js';
import type { DiscordResponseSender } from './DiscordResponseSender.js';
import {
  TRACKED_JOB_MAX_LIFETIME_MS,
  type JobTracker,
  type PendingJobContext,
} from './JobTracker.js';
import { buildSentinelPersonality } from './multiTagRecoveryHelpers.js';
import { notifyDiscardedJob, type DiscardedJobNoticeTarget } from './OrphanedJobNotifier.js';
import {
  EXPIRED_NOTICE_MAX_AGE_MS,
  type PersistedJobContext,
  type SingleJobPersistence,
} from './SingleJobPersistence.js';
import type { IPersonalityLoader } from '../types/IPersonalityLoader.js';

const logger = createLogger('SingleJobRecovery');

/**
 * Maximum expired-context channel fetches allowed per recovery pass so a boot
 * after a long outage cannot burst into Discord rate limits or exceed
 * `RECOVERY_TIMEOUT_MS`. Entries past `EXPIRED_NOTICE_MAX_AGE_MS` skip before
 * consuming this budget.
 */
export const MAX_EXPIRED_DISCARD_NOTICES = 10;

export interface SingleJobRecoveryStats {
  entriesScanned: number;
  entriesResumed: number;
  entriesDiscarded: number;
  entriesExpired: number;
  discardNoticesSent: number;
}

export interface SingleJobRecoveryDeps {
  persistence: SingleJobPersistence;
  jobTracker: JobTracker;
  personalityService: IPersonalityLoader;
  discordClient: Client;
  responseSender: Pick<DiscordResponseSender, 'sendResponse'>;
}

export class SingleJobRecovery {
  constructor(private readonly deps: SingleJobRecoveryDeps) {}

  async run(): Promise<SingleJobRecoveryStats> {
    const stats: SingleJobRecoveryStats = {
      entriesScanned: 0,
      entriesResumed: 0,
      entriesDiscarded: 0,
      entriesExpired: 0,
      discardNoticesSent: 0,
    };

    let contexts: PersistedJobContext[];
    try {
      contexts = await this.deps.persistence.scanAll();
    } catch (err) {
      logger.error({ err }, 'Recovery scan failed — skipping single-job recovery this startup');
      return stats;
    }

    stats.entriesScanned = contexts.length;
    if (contexts.length === 0) {
      logger.info('No single-job contexts to recover');
      return stats;
    }

    // Sequential for the same reason `MultiTagRecovery` is: each entry costs
    // up to two Discord API calls, and a boot after a heavy-traffic shutdown
    // could otherwise burst into a rate limit. Recovery runs once per process.
    const budget = { expiredFetchesUsed: 0 };
    for (const context of contexts) {
      await this.recoverOne(context, stats, budget);
    }

    logger.info({ ...stats }, 'Single-job recovery complete');
    return stats;
  }

  /**
   * Recover one context. Mutates `stats` and `budget`; catches its own errors
   * so one bad entry cannot poison the rest of the scan.
   */
  private async recoverOne(
    persisted: PersistedJobContext,
    stats: SingleJobRecoveryStats,
    budget: { expiredFetchesUsed: number }
  ): Promise<void> {
    const { jobId } = persisted;
    try {
      const ageMs = Date.now() - persisted.startTime;
      if (ageMs > TRACKED_JOB_MAX_LIFETIME_MS) {
        await this.discardExpired(persisted, ageMs, stats, budget);
        return;
      }

      const channel = await this.fetchChannel(persisted.channelId);
      if (channel === null) {
        await this.discard(persisted, 'channel unavailable', stats);
        return;
      }

      const personality = await this.lookupPersonalityWithFallback(persisted);
      if (personality === null) {
        await this.discard(
          persisted,
          'personality no longer accessible',
          stats,
          this.toNoticeTarget(persisted, channel, buildSentinelPersonality(persisted))
        );
        return;
      }

      const context = await this.rebuildContext(persisted, channel, personality);
      if (context === null) {
        await this.discard(
          persisted,
          'source message unavailable',
          stats,
          this.toNoticeTarget(persisted, channel, personality)
        );
        return;
      }

      // Re-adopt through the normal tracking path. This restores the typing
      // indicator as a side effect — `trackJob` arms the refresh loop — so a
      // user whose request survived a deploy sees the bot working again
      // instead of silence until the reply lands.
      this.deps.jobTracker.trackJob(jobId, context, { startTime: persisted.startTime });

      stats.entriesResumed++;
      logger.info(
        { jobId, channelId: persisted.channelId, kind: persisted.kind, ageMs },
        'Single-job context rehydrated'
      );
    } catch (err) {
      logger.error(
        { err, jobId },
        'Recovery failed for single-job context — leaving Redis state alone, will retry next startup'
      );
    }
  }

  /**
   * Discard a context past `TRACKED_JOB_MAX_LIFETIME_MS`. Entries past
   * `EXPIRED_NOTICE_MAX_AGE_MS` or past the per-boot fetch cap drop silently;
   * others fetch the channel and post the shared timeout notice.
   */
  private async discardExpired(
    persisted: PersistedJobContext,
    ageMs: number,
    stats: SingleJobRecoveryStats,
    budget: { expiredFetchesUsed: number }
  ): Promise<void> {
    stats.entriesExpired++;
    if (ageMs > EXPIRED_NOTICE_MAX_AGE_MS) {
      await this.discard(persisted, 'older than the expired-notice cutoff', stats);
      return;
    }
    if (budget.expiredFetchesUsed >= MAX_EXPIRED_DISCARD_NOTICES) {
      await this.discard(
        persisted,
        'older than the tracker slot lifetime (notice cap reached)',
        stats
      );
      return;
    }

    budget.expiredFetchesUsed++;
    const channel = await this.fetchChannel(persisted.channelId);
    if (channel === null) {
      await this.discard(persisted, 'older than the tracker slot lifetime', stats);
      return;
    }

    const personality =
      (await this.lookupPersonalityWithFallback(persisted)) ?? buildSentinelPersonality(persisted);
    await this.discard(
      persisted,
      'older than the tracker slot lifetime',
      stats,
      this.toNoticeTarget(persisted, channel, personality)
    );
  }

  private toNoticeTarget(
    persisted: PersistedJobContext,
    channel: TypingChannel,
    personality: LoadedPersonality
  ): DiscardedJobNoticeTarget {
    return {
      jobId: persisted.jobId,
      channel,
      guildId: persisted.guildId,
      clientId: persisted.clientId,
      personality,
      isAutoResponse: persisted.kind === 'message' && persisted.isAutoResponse,
    };
  }

  /**
   * Rebuild the live `PendingJobContext` from identifiers. Returns null only
   * when the message-shaped variant's source Message can no longer be
   * fetched; the slash variant has no Message anchor and cannot fail here.
   */
  private async rebuildContext(
    persisted: PersistedJobContext,
    channel: TypingChannel,
    personality: LoadedPersonality
  ): Promise<PendingJobContext | null> {
    const base = {
      channel,
      guildId: persisted.guildId,
      clientId: persisted.clientId,
      userMessageTime: new Date(persisted.userMessageTime),
      personality,
      personaId: persisted.personaId,
      ...(persisted.turnMode !== undefined && { turnMode: persisted.turnMode }),
      ...(persisted.endedMode !== undefined && { endedMode: persisted.endedMode }),
    };

    if (persisted.kind === 'slash') {
      return {
        ...base,
        kind: 'slash',
        characterSlug: persisted.characterSlug,
        isWeighInMode: persisted.isWeighInMode,
        userId: persisted.userId,
        ...(persisted.triggerMessageIds !== undefined &&
          persisted.triggerMessageIds.length > 0 && {
            triggerMessageIds: persisted.triggerMessageIds,
          }),
      };
    }

    const message = await this.fetchSourceMessage(channel, persisted.sourceMessageId);
    if (message === null) {
      return null;
    }
    return {
      ...base,
      kind: 'message',
      message,
      userMessageContent: persisted.userMessageContent,
      isAutoResponse: persisted.isAutoResponse,
      ...(persisted.skippedTriggerMessageIds !== undefined &&
        persisted.skippedTriggerMessageIds.length > 0 && {
          skippedTriggerMessageIds: persisted.skippedTriggerMessageIds,
        }),
    };
  }

  /**
   * Drop an unrecoverable entry.
   *
   * Deliberately does NOT call `confirmDelivery`: nothing was delivered, so
   * confirming would record a success the user never received. The gateway
   * row stays `PENDING_DELIVERY`, which is the honest state and leaves the
   * loss visible. Contrast `discardRecoveredEntry`, which confirms only the
   * jobIds a prior run genuinely sent to Discord.
   */
  private async discard(
    persisted: PersistedJobContext,
    reason: string,
    stats: SingleJobRecoveryStats,
    noticeTarget?: DiscardedJobNoticeTarget
  ): Promise<void> {
    await this.deps.persistence.delete(persisted.jobId);
    stats.entriesDiscarded++;
    const noticeSent =
      noticeTarget !== undefined
        ? await notifyDiscardedJob(this.deps.responseSender, noticeTarget)
        : false;
    if (noticeSent) {
      stats.discardNoticesSent++;
    }
    logger.warn(
      { jobId: persisted.jobId, channelId: persisted.channelId, reason, noticeSent },
      'Single-job context discarded during recovery — the reply for this job cannot be delivered'
    );
  }

  private async fetchChannel(channelId: string): Promise<TypingChannel | null> {
    return fetchTypingChannel(this.deps.discordClient, channelId);
  }

  private async fetchSourceMessage(
    channel: TypingChannel,
    messageId: string
  ): Promise<Message | null> {
    try {
      return await channel.messages.fetch(messageId);
    } catch (err) {
      logger.warn(
        { err, channelId: channel.id, messageId },
        'Recovery: single-job source message fetch failed'
      );
      return null;
    }
  }

  /**
   * Load the personality by id first, then by slug. Ids are stable; a slug
   * can be renamed between the persist and this read, and without the
   * fallback such a job would be discarded as inaccessible. Mirrors
   * `MultiTagRecovery.lookupPersonalityWithFallback`.
   */
  private async lookupPersonalityWithFallback(
    persisted: PersistedJobContext
  ): Promise<LoadedPersonality | null> {
    const byId = await this.loadPersonalityOrNull(persisted.personalityId, persisted.userId);
    if (byId !== null) {
      return byId;
    }
    return this.loadPersonalityOrNull(persisted.personalitySlug, persisted.userId);
  }

  /**
   * Treat any throw as "no longer accessible" rather than letting it abort
   * recovery. `IPersonalityLoader.loadPersonality` accepts either a slug or
   * an id and disambiguates internally.
   */
  private async loadPersonalityOrNull(
    nameOrId: string,
    userId: string
  ): Promise<LoadedPersonality | null> {
    try {
      return await this.deps.personalityService.loadPersonality(nameOrId, userId);
    } catch (err) {
      logger.warn(
        { err, nameOrId, userId },
        'Recovery: single-job personality load threw — treating as inaccessible'
      );
      return null;
    }
  }
}
