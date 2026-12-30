/**
 * AccountEraserService — the single, mode-aware account-erasure primitive
 * (Retention Phase 2, D1). Composes the DB half (`AccountDeletionService`, one
 * constraints-deferred transaction) with the off-DB half (avatar unlink, Redis
 * session + provisioning-cache eviction, cross-process cache broadcast) that
 * previously lived inline in the self-serve delete route.
 *
 * Both the self-serve delete route and (Phase 2 PR-D) the retention purge call
 * this so complete erasure is defined in ONE place: `deleteAccount()` alone is
 * DB-only and leaves avatars publicly downloadable + stale caches FK-violating.
 *
 * Both modes re-home cross-user characters to the sentinel (`retention` keeps
 * provenance and leaves them open; `self-serve` clears provenance and closes
 * them to new users). The off-DB half invalidates personality caches for BOTH
 * deleted and re-homed characters (their ownership/access flags changed), while
 * unlinking avatars ONLY for deleted characters (`characterSlugs`) so re-homed
 * survivors keep their images intact.
 */

import type { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  type CacheInvalidationService,
  type ChannelActivationCacheInvalidationService,
  type UserCacheInvalidationService,
} from '@tzurot/cache-invalidation';
import { type AudioProviderId } from '@tzurot/common-types/types/audio-provider';
import { deleteAllAvatarVersions } from '../utils/avatarPaths.js';
import { resolveAudioProviderKeys } from '../utils/audioProviderKeyResolver.js';
import { purgeProviderVoices } from '../utils/tzurotVoices.js';
import { enqueueOwnerChannelDelete } from '../utils/ownerChannelDeleteQueue.js';
import { enqueueVoiceCleanup } from '../utils/voiceCleanupQueue.js';
import { getOrCreateUserService } from './AuthMiddleware.js';
import { MemoryModeSessionManager } from './MemoryModeSessionManager.js';
import { clearAllModeEndedMarkers } from './modeEndedStore.js';
import {
  AccountDeletionService,
  RetentionIneligibleError,
  type AccountDeletionMode,
  type AccountDeletionSummary,
} from './AccountDeletionService.js';
import { buildConversationSyncEditHooks } from './conversationEditHooks.js';
import { settleOffDb } from './retention/purgeAudit.js';

const logger = createLogger('AccountEraserService');

/** The subset of route/service deps the off-DB cleanup needs. `RouteDeps`
 *  satisfies this structurally, so the delete route passes its `deps` directly. */
export interface AccountEraserDeps {
  readonly prisma: PrismaClient;
  readonly redis?: Redis;
  readonly cacheInvalidationService?: CacheInvalidationService;
  /** User provisioning-cache pub/sub — the injected singleton the gateway builds once at boot. */
  readonly userCacheInvalidation?: UserCacheInvalidationService;
  /** Channel-activation cache pub/sub — evicted when self-serve re-home clears departing user activations. */
  readonly channelActivationInvalidation?: ChannelActivationCacheInvalidationService;
  /** AI queue the voice-cleanup job is enqueued on (deletes the erased characters' stored voices). */
  readonly aiQueue?: Queue;
  /** BullMQ queue for deleting owner-channel feedback posts owned by the erased user. */
  readonly ownerChannelDeleteQueue?: Queue;
  /** Fact-extraction queue for re-extracting memories whose quoted text was cut at account deletion. */
  readonly factExtractionQueue?: Queue;
}

export interface AccountEraseOptions {
  /** Internal user UUID. */
  readonly userId: string;
  /** Discord snowflake (loose-ref sweeps + cache keys are keyed on it). */
  readonly discordUserId: string;
  readonly mode: AccountDeletionMode;
  /** Operator/run label recorded in the retention audit ledger (retention only). */
  readonly runContext?: string | null;
}

/** The off-DB cleanup inputs — the subset of a summary that outlives the DB rows. */
export interface OffDbCleanupTargets {
  readonly characterSlugs: string[];
  readonly characterIds: string[];
  readonly reHomedCharacterIds?: string[];
  readonly clearedChannelIds?: string[];
  readonly feedbackMessageIds?: string[];
}

/** Whether the provider-voice purge removed everything it could reach. */
export type ProviderVoicesCleanup = 'done' | 'incomplete';

/** Keys read before the user row goes; `unreadable` lists stored keys that failed to decrypt. */
interface ReadProviderKeys {
  readonly keys: Map<AudioProviderId, string>;
  readonly unreadable: AudioProviderId[];
}

/** The deletion summary plus the provider-voice purge outcome. */
export type AccountEraseResult = AccountDeletionSummary & {
  readonly providerVoicesCleanup: ProviderVoicesCleanup;
};

export class AccountEraserService {
  constructor(private readonly deps: AccountEraserDeps) {}

  /**
   * Erase the account (DB + off-DB) in the given mode; returns the deletion
   * summary. Propagates `SuperuserDeletionError` from the DB half (the caller
   * maps it to a 403). Off-DB steps are best-effort and never fail the erase —
   * the DB rows are already gone, and every off-DB effect self-heals or
   * TTL-expires.
   *
   * The bot-made provider voices are deleted from the user's own ElevenLabs and
   * Mistral accounts after the DB erase. Their keys are read first, because the
   * user row (and with it the keys) is gone once `deleteAccount` returns. The
   * purge outcome is `providerVoicesCleanup` on the result; it is not folded into
   * the reconciliation ledger, because that sweep has no keys to replay with.
   *
   * Returns **null** when a retention target failed the in-transaction
   * eligibility re-check (D4): they became active since the cohort was
   * selected, the transaction rolled back, and nothing was deleted. That is a
   * normal, expected outcome of a resumable purge loop rather than a failure,
   * so it is a return value and not a thrown error at this boundary.
   */
  // Only the retention path can return null — self-serve has no eligibility
  // predicate to fail, because the user themselves asked. The overloads keep
  // that out of the delete route rather than making it null-check an outcome it
  // can never receive.
  async erase(opts: AccountEraseOptions & { mode: 'self-serve' }): Promise<AccountEraseResult>;
  async erase(
    opts: AccountEraseOptions & { mode: 'retention' }
  ): Promise<AccountEraseResult | null>;
  async erase(opts: AccountEraseOptions): Promise<AccountEraseResult | null> {
    const { userId, discordUserId, mode, runContext = null } = opts;
    // Read before deleteAccount removes the user row. The keys stay in memory only.
    const providerKeys = await this.readProviderKeys(discordUserId);
    const editHooks = buildConversationSyncEditHooks(
      this.deps.prisma,
      this.deps.factExtractionQueue
    );
    let summary: AccountDeletionSummary;
    try {
      summary = await new AccountDeletionService(this.deps.prisma, editHooks).deleteAccount(
        userId,
        discordUserId,
        mode,
        runContext
      );
    } catch (error) {
      if (error instanceof RetentionIneligibleError) {
        logger.info({ discordUserId }, 'Retention purge aborted — user is active again');
        return null;
      }
      throw error;
    }

    // CORRECTNESS-CRITICAL (not best-effort): the provisioning cache still maps
    // this discordId to the just-deleted userId. Without eviction, the user's
    // very next request returns the dead id and any write against it
    // FK-violates (observed on export_jobs_user_id_fkey).
    //   (1) Evict THIS process synchronously (tightest fix; no round-trip).
    getOrCreateUserService(this.deps.prisma).invalidateUser(discordUserId);
    //   (2) Broadcast so every OTHER process (ai-worker's context pipeline has
    //       its own long-lived UserService) drops the mapping too.
    if (this.deps.userCacheInvalidation !== undefined) {
      try {
        await this.deps.userCacheInvalidation.invalidateUser(discordUserId);
      } catch (error) {
        // Swallowed: THIS process was evicted synchronously above and the
        // account is already gone, so the erase must still succeed. Blast
        // radius of a failed broadcast: other processes' UserService caches
        // stay stale until the ~1h TTL. Bounded, self-healing.
        logger.warn({ err: error }, 'Post-deletion user-cache broadcast failed');
      }
    }

    // The purge runs only after deleteAccount returned a summary. Its result stays
    // out of offDbOk: the reconciliation sweep has no keys to replay it with.
    const purge: Promise<ProviderVoicesCleanup> =
      providerKeys === null
        ? Promise.resolve('incomplete')
        : purgeProviderVoices(providerKeys.keys);
    const [offDbOk, providerVoicesCleanup] = await Promise.all([
      this.cleanupOffDb(discordUserId, summary, mode),
      purge,
    ]);

    // Settle the audit row's reconciliation status (D15). A `failed` row is the
    // retry queue the reconciliation sweep drains — the erase itself still
    // succeeded, because the DB rows are already gone either way.
    if (summary.auditLogId !== null) {
      try {
        await settleOffDb(this.deps.prisma, summary.auditLogId, offDbOk ? 'done' : 'failed');
      } catch (error) {
        // Left at 'pending', which the sweep also picks up — the ledger's
        // default state is already the safe one.
        logger.warn({ err: error }, 'Failed to settle purge-audit off-DB status');
      }
    }
    // A stored key that could not be decrypted is a provider the purge never reached,
    // so the erase cannot report it done, whatever the readable keys' purge returned.
    const unreadableKeys = providerKeys !== null && providerKeys.unreadable.length > 0;
    return {
      ...summary,
      providerVoicesCleanup: unreadableKeys ? 'incomplete' : providerVoicesCleanup,
    };
  }

  /**
   * The user's provider keys for the post-erase purge, or null when they could
   * not be read (the purge is then reported 'incomplete'). Logs the error name
   * only, never a key. Never throws.
   */
  private async readProviderKeys(discordUserId: string): Promise<ReadProviderKeys | null> {
    try {
      const result = await resolveAudioProviderKeys(this.deps.prisma, discordUserId);
      if ('errorResponse' in result) {
        logger.warn(
          { discordUserId, errorCode: result.errorResponse.error },
          'Provider keys unreadable; provider voices not purged'
        );
        return null;
      }
      return { keys: result.keys, unreadable: result.unreadable };
    } catch (error) {
      logger.warn(
        { discordUserId, errorName: error instanceof Error ? error.name : 'unknown' },
        'Provider keys unreadable; provider voices not purged'
      );
      return null;
    }
  }

  /**
   * Best-effort post-transaction cleanup for cached/filesystem state that
   * outlives the DB rows but self-heals or TTL-expires. Failures are logged,
   * never thrown — the account is already gone. Runs concurrently (every task
   * swallows its own error) so per-character work doesn't stack sequentially.
   *
   * Returns whether every step succeeded, which is what the retention audit
   * ledger records and what the reconciliation sweep re-runs against. Public
   * because that sweep replays exactly this work from a ledger row long after
   * the erase returned.
   *
   * `mode` is passed only by `erase`: the self-serve erase has no audit row, so
   * its voice-cleanup enqueue gets retries. The replay passes nothing and keeps
   * the single try.
   */
  async cleanupOffDb(
    discordUserId: string,
    summary: OffDbCleanupTargets,
    mode?: AccountDeletionMode
  ): Promise<boolean> {
    const {
      redis,
      cacheInvalidationService,
      channelActivationInvalidation,
      aiQueue,
      ownerChannelDeleteQueue,
    } = this.deps;
    // Every task resolves to whether it succeeded; none reject. Failing loudly
    // here would abort the sibling tasks, and the account is already gone — the
    // right response to a failure is to record it, not to stop cleaning up.
    const tasks: Promise<boolean>[] = [
      (async () => {
        if (redis === undefined) {
          return true;
        }
        // Settle both live sweeps and the ended-marker sweep independently —
        // a transient failure on one must not skip the others (a 'forever'
        // session has no TTL to fall back on, and ended markers keep the
        // user's id for 24h past expiry).
        const results = await Promise.allSettled([
          ...(['incognito', 'fresh'] as const).map(mode =>
            new MemoryModeSessionManager(redis, mode).disableAll(discordUserId)
          ),
          clearAllModeEndedMarkers(redis, discordUserId),
        ]);
        let ok = true;
        for (const result of results) {
          if (result.status === 'rejected') {
            logger.warn({ err: result.reason }, 'Post-deletion memory-mode cleanup failed');
            ok = false;
          }
        }
        return ok;
      })(),
      ...[...summary.characterIds, ...(summary.reHomedCharacterIds ?? [])].map(
        async personalityId => {
          try {
            await cacheInvalidationService?.invalidatePersonality(personalityId);
            return true;
          } catch (error) {
            logger.warn({ err: error, personalityId }, 'Post-deletion cache invalidation failed');
            return false;
          }
        }
      ),
      ...(summary.clearedChannelIds ?? []).map(async channelId => {
        try {
          await channelActivationInvalidation?.invalidateChannel(channelId);
          return true;
        } catch (error) {
          logger.warn(
            { err: error, channelId },
            'Post-deletion channel-activation cache invalidation failed'
          );
          return false;
        }
      }),
      // Avatars are served filesystem-first; without the unlink, deleted
      // characters' avatars stay publicly downloadable forever. (Re-homed
      // survivors aren't in `characterSlugs`, so their avatars stay.)
      ...summary.characterSlugs.map(async slug => {
        try {
          await deleteAllAvatarVersions(slug, 'Account delete');
          return true;
        } catch (error) {
          logger.warn({ err: error, slug }, 'Post-deletion avatar unlink failed');
          return false;
        }
      }),
      // The avatar unlink and the voice cleanup are the off-DB steps with no
      // self-healing fallback, which is why the audit ledger persists these
      // slugs: the retry sweep replays both when either fails. With no queue,
      // enqueueVoiceCleanup returns false, which deliberately counts as a failed
      // step: nothing was scheduled, so the audit row stays open for the sweep.
      enqueueVoiceCleanup(aiQueue, summary.characterSlugs, { retry: mode === 'self-serve' }),
      enqueueOwnerChannelDelete(ownerChannelDeleteQueue, summary.feedbackMessageIds ?? [], {
        retry: mode === 'self-serve',
      }),
    ];
    const outcomes = await Promise.all(tasks);
    return outcomes.every(ok => ok);
  }
}
