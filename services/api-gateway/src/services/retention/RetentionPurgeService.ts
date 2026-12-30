/**
 * RetentionPurgeService — cohort preview + the per-user purge (Phase 2, D2–D5).
 *
 * The eligibility predicate itself lives in `eligibility.ts` so preview, nag,
 * and purge provably share one definition (D3) — the count an operator reviews
 * can never drift from the set the purge acts on.
 *
 * The purge is PER-USER by design (D2): one account per HTTP call, each within
 * its own 60s erasure transaction. A per-batch endpoint would blow Railway's
 * ~60s request timeout partway through and leave a partial, unrecorded purge.
 * Callers (the CLI, bot-client's daily job) loop; resuming is simply re-running
 * it, since each purge removes its own user from the cohort.
 */

import { Prisma, type PrismaClient } from '@tzurot/common-types/services/prisma';
import { createLogger } from '@tzurot/common-types/utils/logger';
import { AccountEraserService, type AccountEraserDeps } from '../AccountEraserService.js';
import type { AccountDeletionSummary } from '../AccountDeletionService.js';
import { findCrossUserReachIds } from './crossUserReach.js';
import {
  countEligibleUsers,
  countInGrace,
  countNotifyCohort,
  countRemindCohort,
  selectEligibleUsers,
  type PurgeCohortRow,
  type PurgeReason,
} from './eligibility.js';
import {
  countPendingOffDbRows,
  findPendingOffDbRows,
  recordPurgeFailure,
  settleOffDb,
} from './purgeAudit.js';
import {
  purgeScopeAllowlist,
  purgeScopeRefusal,
  resolvePurgeScope,
  type PurgeScope,
  type PurgeScopeRefusal,
} from './purgeScope.js';

const logger = createLogger('RetentionPurgeService');

/**
 * Cohort share of the userbase that ANNOTATES the report with a warning (the
 * Phase-2 breaker is a warning, not a halt — the operator sees the batch and
 * decides).
 */
export const BREAKER_WARN_FRACTION = 0.15;

/**
 * Max ledger rows one reconcile-off-db call attempts. Each row is one avatar
 * unlink; 50 keeps the worst-case call comfortably inside the platform's
 * ~60s request timeout while clearing any realistic backlog in one batch
 * (the queue is normally empty; the CLI loops on `remaining`).
 */
export const RECONCILE_BATCH_SIZE = 50;

/**
 * Cohort share at which the purge REFUSES to run without an explicit
 * `breakerOverride`. This is the guard against a tracking-signal glitch
 * mass-flagging the userbase: `--force` skips the interactive prompt but
 * deliberately cannot skip this, so a scripted run can never wipe a quarter of
 * the userbase on one bad flag. Enforced server-side (not only in the CLI) so
 * the ceiling holds for any caller.
 */
export const BREAKER_HARD_FRACTION = 0.25;

export interface RetentionPreviewUser {
  discordId: string;
  /** Display-only identity token: the operator surfaces render it beside the id. */
  username: string;
  inactiveSince: string;
  reason: PurgeReason;
  ownedCharacters: {
    /** Nobody else uses them — they die with the account. */
    toDelete: number;
    /** Other users have data on them — re-homed to the orphan sentinel (D11). */
    toReHome: number;
  };
}

export interface RetentionPreview {
  users: RetentionPreviewUser[];
  totals: {
    eligibleCount: number;
    userbaseCount: number;
    percentOfUserbase: number;
    charactersToDelete: number;
    charactersToReHome: number;
    /** Cohort exceeds BREAKER_WARN_FRACTION of the userbase — review closely. */
    breakerWarning: boolean;
    /** Reachable + inactive ≥180d, not yet warned — the notify cohort (Phase 3). */
    reachableToNotify: number;
    /** Warned, grace window still running (any activity aborts the clock). */
    inGrace: number;
    /** Warned, window expired, still silent — the grace_expired purge subset. */
    graceExpired: number;
    /** Never deliberately used the bot — the silent-purge subset of the cohort. */
    bystander: number;
    /** Warned 23-30 days ago, reachable, not yet reminded — the reminder cohort. */
    reminderDue: number;
    /**
     * Which purge scope this environment applies, and how many purge-eligible
     * accounts that scope leaves out of this preview entirely (0 under
     * `unrestricted`).
     */
    scope: {
      kind: PurgeScope['kind'];
      excludedEligibleCount: number;
    };
  };
}

/**
 * Why a purge call did nothing. Every one of these is a NORMAL outcome the CLI
 * reports and moves past — only an unexpected throw is a failure.
 */
export type PurgeSkipReason =
  /** No user row with that Discord id — already purged, or never existed. */
  | 'already_gone'
  /** The predicate no longer holds: they became active since the preview (D4). */
  | 'no_longer_eligible'
  /** The cohort exceeds the hard ceiling and no override was given. */
  | 'breaker_tripped'
  /** Outside this environment's purge scope — see purgeScope.ts. */
  | PurgeScopeRefusal;

export type PurgeOutcome =
  | { status: 'purged'; discordId: string; charactersDeleted: number; charactersReHomed: number }
  | { status: 'skipped'; discordId: string; reason: PurgeSkipReason; detail?: string };

export interface PurgeUserOptions {
  discordId: string;
  /** Operator/run label recorded in the audit ledger. */
  runContext: string | null;
  /** Bypass the hard ceiling. Requires a deliberate, separate operator flag. */
  breakerOverride?: boolean;
}

/** How the erasure attempt ended, short of an unexpected throw. */
type EraseResult =
  | { kind: 'erased'; summary: AccountDeletionSummary }
  /** The in-transaction re-check found them active again and rolled back (D4). */
  | { kind: 'no_longer_eligible' }
  /** A concurrent delete removed the row between our lookup and the transaction. */
  | { kind: 'already_gone' };

export class RetentionPurgeService {
  /**
   * @param scope - Which accounts this environment may erase. Defaults to the
   *   environment's own scope (resolved per construction; routes construct per
   *   request); tests pass one explicitly.
   */
  constructor(
    private readonly deps: AccountEraserDeps,
    private readonly scope: PurgeScope = resolvePurgeScope()
  ) {}

  private get prisma(): PrismaClient {
    return this.deps.prisma;
  }

  /**
   * THE eligibility predicate (D3/D4) — see `eligibility.ts` — narrowed to this
   * environment's purge scope, so the cohort is what a run can actually erase.
   */
  async selectPurgeCohort(): Promise<PurgeCohortRow[]> {
    return selectEligibleUsers(this.prisma, purgeScopeAllowlist(this.scope));
  }

  /**
   * The operator-facing report: who is eligible and what would happen to their
   * characters, with the breaker annotation.
   */
  async buildPreview(): Promise<RetentionPreview> {
    // Denominator is ALL users, deliberately — including the handful that can
    // never be eligible (bot owner, retention_exempt, the orphan sentinel). The
    // breaker asks "how much of the userbase would this run erase?", and a
    // purgeable-population denominator would make the percentage drift every
    // time an exemption is added rather than when real churn changes. In a
    // scope-narrowed environment the NUMERATOR (the cohort) is the narrowed
    // set while this denominator stays the whole userbase — the share of the
    // userbase this run can actually erase.
    const [
      cohort,
      userbaseCount,
      reachableToNotify,
      inGrace,
      reminderDue,
      unrestrictedEligibleCount,
    ] = await Promise.all([
      this.selectPurgeCohort(),
      this.prisma.user.count(),
      countNotifyCohort(this.prisma),
      countInGrace(this.prisma),
      countRemindCohort(this.prisma),
      // Only queried when the scope actually narrows the cohort — an
      // unrestricted environment's excluded count is always 0, so the extra
      // COUNT(*) would be pure waste on the common (production) path.
      this.scope.kind === 'unrestricted' ? null : countEligibleUsers(this.prisma, null),
    ]);

    // Concurrent, not sequential: bot-client's daily retention job calls this
    // on a schedule, so a per-user round-trip chain would put the whole
    // cohort's latency on a timer.
    const users: RetentionPreviewUser[] = await Promise.all(
      cohort.map(async row => ({
        discordId: row.discordId,
        username: row.username,
        inactiveSince: row.inactiveSince.toISOString(),
        reason: row.reason,
        ownedCharacters: await this.splitOwnedCharacters(row.userId),
      }))
    );

    const charactersToDelete = users.reduce((sum, u) => sum + u.ownedCharacters.toDelete, 0);
    const charactersToReHome = users.reduce((sum, u) => sum + u.ownedCharacters.toReHome, 0);
    const percentOfUserbase =
      userbaseCount === 0 ? 0 : Math.round((users.length / userbaseCount) * 1000) / 10;

    return {
      users,
      totals: {
        eligibleCount: users.length,
        userbaseCount,
        percentOfUserbase,
        charactersToDelete,
        charactersToReHome,
        breakerWarning: userbaseCount > 0 && users.length / userbaseCount > BREAKER_WARN_FRACTION,
        reachableToNotify,
        inGrace,
        // Grace-expired and bystander users are IN the purge cohort (the
        // third and fourth predicate arms) — labeled subsets, not additions
        // to eligibleCount.
        graceExpired: users.filter(u => u.reason === 'grace_expired').length,
        bystander: users.filter(u => u.reason === 'bystander').length,
        reminderDue,
        scope: {
          kind: this.scope.kind,
          excludedEligibleCount:
            unrestrictedEligibleCount === null
              ? 0
              : Math.max(0, unrestrictedEligibleCount - users.length),
        },
      },
    };
  }

  /**
   * Purge ONE account (D2). Idempotent: a user who is already gone, or who no
   * longer satisfies the predicate, is reported as skipped rather than as an
   * error — the CLI loop must be safe to re-run after any interruption.
   *
   * The TOCTOU re-check (D4) is NOT here: it runs inside the erasure
   * transaction, because any check out here would reopen the window it closes.
   */
  async purgeUser(options: PurgeUserOptions): Promise<PurgeOutcome> {
    const { discordId, runContext, breakerOverride = false } = options;

    // Scope before anything else — before the existence read, the ceiling
    // counts, and above all the erasure: a target this environment may not
    // erase gets no further work at all.
    const refusal = purgeScopeRefusal(this.scope, discordId);
    if (refusal !== null) {
      return { status: 'skipped', discordId, reason: refusal };
    }

    // Existence next, THEN the ceiling. The order matters for the reported
    // reason, not for safety: a target that no longer exists has nothing to
    // erase, so answering `breaker_tripped` would be actively misleading about
    // why nothing happened. The ceiling still gates every actual deletion —
    // this lookup is a read, so "no erasure without passing the breaker" holds
    // either way. It also skips two COUNT(*)s on a no-op call.
    const user = await this.prisma.user.findUnique({
      where: { discordId },
      select: { id: true },
    });
    if (user === null) {
      return { status: 'skipped', discordId, reason: 'already_gone' };
    }

    if (!breakerOverride) {
      const tripped = await this.checkHardCeiling();
      if (tripped !== null) {
        return { status: 'skipped', discordId, reason: 'breaker_tripped', detail: tripped };
      }
    }

    const result = await this.eraseAndAudit(user.id, discordId, runContext);
    if (result.kind !== 'erased') {
      return { status: 'skipped', discordId, reason: result.kind };
    }
    const { summary } = result;

    logger.warn(
      { discordId, runContext, charactersDeleted: summary.characters },
      'RETENTION PURGE COMPLETED'
    );
    return {
      status: 'purged',
      discordId,
      charactersDeleted: summary.characters,
      charactersReHomed: summary.charactersReHomed,
    };
  }

  /**
   * Run the erasure, and record a `failed` ledger row if it throws.
   *
   * The success row is written INSIDE the erasure transaction (D14), which is
   * exactly why the failure row cannot be: that transaction rolled back, taking
   * any row written in it along. Without this, an erasure that dies for an
   * unexpected reason — a transaction timeout on a large account, a lost
   * connection — leaves the ledger claiming no attempt was ever made.
   *
   * A rolled-back purge deleted nothing, so this is forensics rather than
   * correctness; it is here because the one operation where "what did we try to
   * do, and when" matters most is the one that erases accounts.
   *
   * NOT recorded: the TOCTOU abort, which the eraser reports as `null` rather
   * than a throw. That one is a routine, expected outcome of a resumable loop —
   * logging it would fill the ledger with non-events. Nor a concurrent delete
   * (see `isConcurrentlyGone`): the account is gone, which is the outcome the
   * purge wanted, so it is the `already_gone` skip, not a failure.
   */
  private async eraseAndAudit(
    userId: string,
    discordId: string,
    runContext: string | null
  ): Promise<EraseResult> {
    try {
      const summary = await new AccountEraserService(this.deps).erase({
        userId,
        discordUserId: discordId,
        mode: 'retention',
        runContext,
      });
      return summary === null ? { kind: 'no_longer_eligible' } : { kind: 'erased', summary };
    } catch (error) {
      if (await this.isConcurrentlyGone(error, userId)) {
        return { kind: 'already_gone' };
      }
      const reason = error instanceof Error ? error.message : 'Unknown error';
      try {
        await recordPurgeFailure(this.prisma, discordId, runContext, reason);
      } catch (auditError) {
        // Never let the ledger write mask the real failure — the caller needs
        // the original error, and a swallowed audit write is the lesser loss.
        logger.error({ err: auditError, discordId }, 'Failed to record purge failure');
      }
      throw error;
    }
  }

  /**
   * Did the erasure fail only because someone else deleted the account first?
   *
   * `purgeUser` resolves the row before the erasure transaction opens, so a
   * concurrent delete in between (another purge, a self-serve delete) makes the
   * eraser's `findUniqueOrThrow` raise Prisma P2025. P2025 alone is not proof —
   * any not-found inside the erasure raises it — so the row's absence is
   * re-read before the failure is reclassified. A failed re-read keeps the
   * original failure (it is recorded and rethrown).
   */
  private async isConcurrentlyGone(error: unknown, userId: string): Promise<boolean> {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2025') {
      return false;
    }
    try {
      const row = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true },
      });
      return row === null;
    } catch (lookupError) {
      logger.error(
        { err: lookupError, userId },
        'Could not confirm a P2025 as a concurrent delete'
      );
      return false;
    }
  }

  /**
   * Retry the off-DB cleanup for ledger rows that still owe it (D15), bounded
   * to one batch per call so a long-unreconciled backlog can't run the whole
   * queue inside one HTTP request (the per-user purge's own lesson).
   * `remaining` counts the rows this call did NOT attempt — the CLI loops on
   * it; rows that failed IN this batch stay queued but are not "remaining".
   */
  async reconcileOffDb(): Promise<{ settled: number; stillFailing: number; remaining: number }> {
    const totalPending = await countPendingOffDbRows(this.prisma);
    const pending = await findPendingOffDbRows(this.prisma, RECONCILE_BATCH_SIZE);
    const eraser = new AccountEraserService(this.deps);
    let settled = 0;
    let stillFailing = 0;
    for (const row of pending) {
      // characterIds is empty by design: cache invalidation is not replayed.
      // Those caches expire on their own (~1h), so by the time a sweep runs the
      // broadcast would be a no-op — only the avatar unlink is worth retrying.
      const ok = await eraser.cleanupOffDb(row.targetDiscordId, {
        characterSlugs: row.characterSlugs,
        characterIds: [],
        feedbackMessageIds: row.feedbackMessageIds,
      });
      await settleOffDb(this.prisma, row.id, ok ? 'done' : 'failed');
      if (ok) {
        settled += 1;
      } else {
        stillFailing += 1;
        logger.warn({ logId: row.id }, 'Off-DB reconciliation retry still failing');
      }
    }
    return { settled, stillFailing, remaining: Math.max(0, totalPending - pending.length) };
  }

  /**
   * The hard-ceiling gate. Returns a human-readable reason when the current
   * cohort is too large a share of the userbase to purge unattended, or null
   * when the run may proceed. The numerator is the SCOPE-NARROWED eligible
   * count (what this environment can erase); the denominator is the whole
   * userbase, as in `buildPreview`.
   */
  private async checkHardCeiling(): Promise<string | null> {
    const [eligibleCount, userbaseCount] = await Promise.all([
      countEligibleUsers(this.prisma, purgeScopeAllowlist(this.scope)),
      this.prisma.user.count(),
    ]);
    if (userbaseCount === 0 || eligibleCount / userbaseCount <= BREAKER_HARD_FRACTION) {
      return null;
    }
    const percent = Math.round((eligibleCount / userbaseCount) * 1000) / 10;
    return (
      `Circuit breaker: ${String(eligibleCount)} of ${String(userbaseCount)} users ` +
      `(${String(percent)}%) are purge-eligible, above the ` +
      `${String(BREAKER_HARD_FRACTION * 100)}% ceiling. Confirm this is real churn ` +
      'and not a tracking-signal glitch, then re-run with --breaker-override.'
    );
  }

  /** Owned characters split by the same reach signal the purge acts on (D11). */
  private async splitOwnedCharacters(
    userId: string
  ): Promise<{ toDelete: number; toReHome: number }> {
    // Intentionally unbounded (exception to the bounded-findMany rule, same as
    // the eraser's owned-set query): a paginated page would under-report the
    // character impact the operator is deciding on.
    const owned = await this.prisma.personality.findMany({
      where: { ownerId: userId },
      select: { id: true },
    });
    if (owned.length === 0) {
      return { toDelete: 0, toReHome: 0 };
    }
    const reHomeIds = await findCrossUserReachIds(
      this.prisma,
      userId,
      owned.map(character => character.id)
    );
    return { toDelete: owned.length - reHomeIds.length, toReHome: reHomeIds.length };
  }
}
