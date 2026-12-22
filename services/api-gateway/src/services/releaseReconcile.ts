/**
 * Release reconcile sweep — the webhook's safety net.
 *
 * GitHub does not retry failed webhook deliveries, and Railway redeploys
 * this service at release-merge BEFORE `release:publish` creates the GitHub
 * release — so a missed `release:published` event needs a puller. The
 * hourly sweep (ai-worker scheduled job → internal route → here) compares
 * the GitHub releases API against release_announcements and announces
 * anything missing, bounded by a lookback window.
 *
 * The window is deliberately short (24h): the previous release is demoted
 * to prerelease only when the NEXT one publishes, so on the feature's first
 * deploy a wide window would announce the stale prior release. After the
 * first cycle, already-announced rows make any window safe; hourly cadence
 * makes 24h operationally plenty. Releases that stay unannounced longer
 * than the window remain silent by design — the internal route accepts a
 * larger lookbackHours (≤168) for deliberate manual catch-up.
 *
 * Four passes live here, all invoked by the same hourly run:
 * - reconcileReleaseAnnouncements — the missing-announcement case (a
 *   GitHub release with no announcement row).
 * - reopenTransientFailures — the bounded retry case (a failed_transient
 *   delivery row is a bot-client-side hiccup, not a recipient-side one, so it
 *   is re-opened to pending inside a bounded time window rather than left
 *   terminal).
 * - reopenBotLevelFailures — the one-retry case (a failed_bot_level row means
 *   the bot itself was blocked, not the recipient; it is re-opened to pending
 *   once, at least BOT_LEVEL_RETRY_DELAY_MS after its attempt and inside the
 *   same window, skipped when a newer release has a row for the same user, and
 *   the botLevelRetriedAt spent-marker stamped in that same write keeps it to
 *   one retry per row).
 * - sweepIncompleteBroadcasts — the announced-but-incomplete case (a crash
 *   mid-blast left an announcement whose pending ledger rows have no live
 *   job; the unique-version pre-check blocks re-announcing, so without this
 *   sweep the wedge is permanent). Also re-enqueues whatever both reopen
 *   passes (reopenTransientFailures, reopenBotLevelFailures) just
 *   re-opened, in the same run.
 */

import { z } from 'zod';
import type { PrismaClient } from '@tzurot/common-types/services/prisma';
import type { NotifyLevelValue } from '@tzurot/common-types/schemas/api/notifications';
import type { Queue } from 'bullmq';
import { JobType } from '@tzurot/common-types/constants/queue';
import { VALIDATION_TIMEOUTS } from '@tzurot/common-types/constants/timing';
import { createLogger } from '@tzurot/common-types/utils/logger';
import {
  GitHubReleaseSchema,
  newestPublishedRelease,
  type GitHubRelease,
} from '@tzurot/common-types/schemas/github/release';
import { addValidatedJob } from '../utils/validatedQueue.js';
import { announceGitHubRelease } from './releaseAnnounce.js';
import {
  BROADCAST_BATCH_SIZE,
  computeCompletionSummary,
  eligibleThresholds,
  resolvePreviousDms,
} from './releaseBroadcast.js';

const logger = createLogger('ReleaseReconcile');

/** Single-page fetch size; the sweep's coverage tripwire keys off this. */
const RELEASES_PAGE_SIZE = 30;
const GITHUB_RELEASES_URL = `https://api.github.com/repos/lbds137/tzurot/releases?per_page=${RELEASES_PAGE_SIZE}`;

export const DEFAULT_LOOKBACK_HOURS = 24;

/**
 * Hard ceiling on announcements per sweep run. Normal operation announces
 * at most one release per cycle — hitting this cap means a clock or filter
 * bug was about to blast history, so it stops loudly instead.
 */
export const MAX_ANNOUNCEMENTS_PER_RUN = 3;

export type FetchGitHubReleases = () => Promise<GitHubRelease[]>;

/**
 * One-page newest-first fetch: a page of RELEASES_PAGE_SIZE is expected to
 * cover any allowed lookback window at this repo's release cadence — the
 * sweep warns when a full page's oldest item is still inside the window
 * (older in-window releases could exist past the page). Token optional —
 * unauthenticated works, but Railway's shared egress IPs make the
 * per-IP anonymous rate limit unreliable.
 */
export function createGitHubReleasesFetcher(
  options: { token?: string },
  fetchImpl: typeof fetch = fetch
): FetchGitHubReleases {
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      VALIDATION_TIMEOUTS.EXTERNAL_GITHUB_API_CALL
    );
    try {
      const response = await fetchImpl(GITHUB_RELEASES_URL, {
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'tzurot-api-gateway',
          ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
        },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`GitHub releases fetch failed: HTTP ${response.status}`);
      }
      const payload: unknown = await response.json();
      const parsed = z.array(GitHubReleaseSchema).safeParse(payload);
      if (!parsed.success) {
        throw new Error('GitHub releases payload failed schema validation');
      }
      return parsed.data;
    } finally {
      clearTimeout(timer);
    }
  };
}

export interface ReconcileSummary {
  checked: number;
  announced: string[];
  alreadyAnnounced: number;
  skipped: number;
  capped: boolean;
  /**
   * Tag name of the newest published release when it is prerelease-flagged
   * (the invariant break that silently kills every release DM), else null.
   */
  newestPrerelease: string | null;
}

export interface ReconcileDeps {
  prisma: PrismaClient;
  queue: Queue;
  fetchReleases: FetchGitHubReleases;
}

export async function reconcileReleaseAnnouncements(
  deps: ReconcileDeps,
  options: { lookbackHours?: number } = {}
): Promise<ReconcileSummary> {
  const lookbackHours = options.lookbackHours ?? DEFAULT_LOOKBACK_HOURS;
  const cutoff = Date.now() - lookbackHours * 60 * 60 * 1000;

  const releases = await deps.fetchReleases();

  // Checked over the FULL fetched list, not the lookback window — the
  // "newest release is non-prerelease" invariant holds at all times, and
  // window-scoping this would go silent again 24h after the mis-flag.
  const newest = newestPublishedRelease(releases);
  let newestPrerelease: string | null = null;
  if (newest?.prerelease === true) {
    newestPrerelease = newest.tag_name;
    logger.warn(
      { version: newest.tag_name, publishedAt: newest.published_at },
      'Newest GitHub release is prerelease-flagged — release DMs are suppressed until it is demoted (release:publish flag choreography, or `gh release edit --prerelease=false`)'
    );
  }

  // Coverage tripwire: a full page whose OLDEST non-draft item is still
  // inside the lookback window means older in-window releases could exist
  // past this single page (see createGitHubReleasesFetcher's doc comment).
  if (releases.length >= RELEASES_PAGE_SIZE) {
    const oldestPublishedAt = releases
      .map(release => release.published_at)
      .filter(
        (publishedAt): publishedAt is string => publishedAt !== null && publishedAt !== undefined
      )
      .reduce<string | null>((oldest, current) => {
        if (oldest === null) {
          return current;
        }
        return new Date(current).getTime() < new Date(oldest).getTime() ? current : oldest;
      }, null);
    if (oldestPublishedAt !== null && new Date(oldestPublishedAt).getTime() >= cutoff) {
      logger.warn(
        { pageSize: RELEASES_PAGE_SIZE, oldestPublishedAt, lookbackHours },
        'Releases page is full and its oldest item is still inside the lookback window — older in-window releases may be missing from this single-page sweep'
      );
    }
  }

  const inWindow = releases
    // Drafts carry a null published_at; everything else timestamps.
    .filter(release => {
      if (release.published_at === null || release.published_at === undefined) {
        return false;
      }
      return new Date(release.published_at).getTime() >= cutoff;
    })
    // Oldest first so a multi-release catch-up announces in publish order.
    .sort(
      (a, b) => new Date(a.published_at ?? 0).getTime() - new Date(b.published_at ?? 0).getTime()
    );

  const summary: ReconcileSummary = {
    checked: inWindow.length,
    announced: [],
    alreadyAnnounced: 0,
    skipped: 0,
    capped: false,
    newestPrerelease,
  };

  for (const release of inWindow) {
    if (summary.announced.length >= MAX_ANNOUNCEMENTS_PER_RUN) {
      summary.capped = true;
      logger.error(
        { announced: summary.announced, remaining: summary.checked - summary.announced.length },
        'Reconcile hit the per-run announcement cap — investigate before letting more blasts out'
      );
      break;
    }
    const outcome = await announceGitHubRelease(
      { prisma: deps.prisma, queue: deps.queue },
      release
    );
    if (outcome.status === 'announced') {
      summary.announced.push(outcome.version);
    } else if (outcome.status === 'already-announced') {
      summary.alreadyAnnounced += 1;
    } else {
      summary.skipped += 1;
    }
  }

  logger.info({ lookbackHours, ...summary }, 'Release reconcile sweep completed');
  return summary;
}

// ============================================================================
// Announced-but-incomplete sweep
// ============================================================================

/**
 * An announcement still incomplete this long after creation is wedged, not
 * live: a full blast at ~1 DM/sec finishes in minutes.
 */
export const INCOMPLETE_WEDGE_THRESHOLD_MS = 30 * 60 * 1000;

/** Mirror of the missing-announcement sweep's per-run blast-radius cap. */
export const MAX_RESWEEPS_PER_RUN = 3;

/**
 * How long after an announcement is created its failed_transient delivery
 * rows stay retryable. Each hourly reconcile run (ai-worker
 * scheduledJobSchedule.ts RELEASE_RECONCILE, cron '41 * * * *') re-opens
 * them via reopenTransientFailures and the incomplete-broadcast sweep
 * re-enqueues them in the same run. Retries only start once the announcement
 * is past INCOMPLETE_WEDGE_THRESHOLD_MS, so a row gets at most 24 retries
 * (one per hourly run inside the 23.5h eligible span) before failed_transient
 * becomes terminal. Bounded by time rather than a per-row attempt count
 * because transient rows have no attempt column. The same window also bounds
 * the failed_bot_level retry (reopenBotLevelFailures), which additionally
 * waits BOT_LEVEL_RETRY_DELAY_MS after the attempt and is limited to one retry
 * per row by the botLevelRetriedAt spent-marker.
 */
export const TRANSIENT_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * How long a failed_bot_level row waits, measured from its attemptedAt, before
 * its one retry. Half the 24h window, so the retry is not spent within an hour
 * or so of the failure while many hourly runs remain. A row that fails too late
 * for the delay to elapse inside the window gets no retry.
 */
export const BOT_LEVEL_RETRY_DELAY_MS = 12 * 60 * 60 * 1000;

/**
 * Per-run ceiling on candidate releases the bot-level pass considers, newest
 * first. The sweep heals at most MAX_RESWEEPS_PER_RUN per run, so reopening more
 * than that defers the rest to later runs and logs the sweep's cap error.
 */
export const MAX_BOT_LEVEL_REOPENS_PER_RUN = 10;

/**
 * The createdAt range a release must fall in for its failed rows to be
 * reopened: inside the retry window, and past the wedge threshold so a blast
 * still in flight is never raced.
 */
function retryWindow(now: number): { gte: Date; lt: Date } {
  return {
    gte: new Date(now - TRANSIENT_RETRY_WINDOW_MS),
    lt: new Date(now - INCOMPLETE_WEDGE_THRESHOLD_MS),
  };
}

export interface TransientReopenSummary {
  announcementsReopened: number;
  rowsReopened: number;
}

/**
 * Re-open failed_transient release deliveries so the incomplete-broadcast
 * sweep re-enqueues them: a failed_transient row is bot-client-side (rate
 * limit, network, 5xx), not a recipient-side terminal outcome, so it must
 * not stay permanently un-retried.
 */
export async function reopenTransientFailures(
  prisma: PrismaClient
): Promise<TransientReopenSummary> {
  const createdAt = retryWindow(Date.now());
  // Announcement FIRST. A crash between the two writes then leaves an
  // incomplete announcement with no pending rows, which the wedge sweep
  // re-stamps and the next run re-opens; the reverse order would strand
  // pending rows under a completed announcement, which nothing re-heals.
  const announcements = await prisma.releaseAnnouncement.updateMany({
    where: {
      createdAt,
      completedAt: { not: null },
      deliveries: { some: { status: 'failed_transient' } },
    },
    data: { completedAt: null },
  });
  // Back to pending so the heal path's eligibility re-check, previous-DM
  // resolution and re-enqueue apply unchanged, and the worker's pending
  // pre-filter and the /deliveries pending-only guard accept the retry.
  // errorCode cleared: the schema documents it as null unless status is
  // failed_*.
  const rows = await prisma.releaseDeliveryLog.updateMany({
    where: { status: 'failed_transient', release: { createdAt } },
    data: { status: 'pending', errorCode: null },
  });
  if (rows.count > 0) {
    logger.info(
      {
        announcementsReopened: announcements.count,
        rowsReopened: rows.count,
        windowMs: TRANSIENT_RETRY_WINDOW_MS,
      },
      'Re-opened failed_transient release deliveries for retry'
    );
  }
  return { announcementsReopened: announcements.count, rowsReopened: rows.count };
}

export interface BotLevelReopenSummary {
  announcementsReopened: number;
  rowsReopened: number;
}

/**
 * Re-open failed_bot_level release deliveries for ONE retry. A
 * failed_bot_level row (Discord 20026) means the bot itself was blocked, not
 * the recipient, so it gets a single retry: at least BOT_LEVEL_RETRY_DELAY_MS
 * after its attempt, still inside the same window as the transient retry, and
 * only when no newer release has a delivery row for that user. Past that it
 * stays terminal.
 *
 * The single retry is enforced by the marker: botLevelRetriedAt is stamped in
 * the same updateMany that reopens the row, so spending the retry and
 * reopening are one write. A second bot-level failure stays terminal because
 * the marker is already non-null and the where-clause no longer matches it.
 */
export async function reopenBotLevelFailures(prisma: PrismaClient): Promise<BotLevelReopenSummary> {
  const now = Date.now();
  const createdAt = retryWindow(now);
  const attemptedAt = { lt: new Date(now - BOT_LEVEL_RETRY_DELAY_MS) };
  const owed = { status: 'failed_bot_level' as const, botLevelRetriedAt: null, attemptedAt };
  const candidates = await prisma.releaseAnnouncement.findMany({
    where: { createdAt, completedAt: { not: null }, deliveries: { some: owed } },
    select: { id: true, createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: MAX_BOT_LEVEL_REOPENS_PER_RUN,
  });

  let announcementsReopened = 0;
  let rowsReopened = 0;
  for (const candidate of candidates) {
    // Superseded rows are skipped: resolvePreviousDms picks the newest standing
    // DM from any OTHER release, so an older release's late retry would delete
    // the newer note. ANY delivery row for a newer release excludes the user,
    // whatever its status.
    const eligible = {
      ...owed,
      user: {
        releaseDeliveries: { none: { release: { createdAt: { gt: candidate.createdAt } } } },
      },
    };
    // Announcement FIRST, for the same crash-ordering reason as
    // reopenTransientFailures: a crash between the writes leaves an incomplete
    // announcement with no pending rows (healed by the wedge sweep and
    // re-opened next run), where the reverse order would strand pending rows
    // under a completed announcement that nothing re-heals.
    const announcements = await prisma.releaseAnnouncement.updateMany({
      where: { id: candidate.id, completedAt: { not: null }, deliveries: { some: eligible } },
      data: { completedAt: null },
    });
    const rows = await prisma.releaseDeliveryLog.updateMany({
      where: { releaseId: candidate.id, ...eligible },
      data: { status: 'pending', errorCode: null, botLevelRetriedAt: new Date(now) },
    });
    announcementsReopened += announcements.count;
    rowsReopened += rows.count;
  }
  if (rowsReopened > 0) {
    logger.info(
      {
        announcementsReopened,
        rowsReopened,
        windowMs: TRANSIENT_RETRY_WINDOW_MS,
        delayMs: BOT_LEVEL_RETRY_DELAY_MS,
      },
      'Re-opened failed_bot_level release deliveries for their one retry'
    );
  }
  return { announcementsReopened, rowsReopened };
}

export interface ResweepSummary {
  scanned: number;
  stamped: string[];
  reEnqueued: string[];
  optedOutTerminalized: number;
  capped: boolean;
}

interface PendingRecipientRow {
  id: string;
  userId: string;
  user: { discordId: string };
}

/**
 * Heal announcements a crash left incomplete. Three branches per wedge:
 * zero ledger rows → stamp complete + error-log (never auto-re-blast; the
 * manual path is /admin broadcast); zero pending rows → stamp complete (the
 * transition loop and the completion stamp are separate writes, so a crash
 * between them orphans the release); pending rows → terminalize rows whose user is
 * no longer eligible (opted out or raised their level), then re-enqueue
 * the rest as fresh batches.
 *
 * Delivery semantics: this converts "report permanently lost → row silently
 * under-delivered forever" into at-least-once — a rare duplicate DM is the
 * accepted cost. Double-DM safety is the worker's /pending pre-filter plus
 * bot-client's single-replica / concurrency-1 topology; the pre-filter is a
 * SELECT, not an atomic claim, so if bot-client ever grows replicas the
 * upgrade path is an atomic pending→claimed transition with claim expiry.
 */
export async function sweepIncompleteBroadcasts(
  deps: Pick<ReconcileDeps, 'prisma' | 'queue'>
): Promise<ResweepSummary> {
  const { prisma, queue } = deps;
  const threshold = new Date(Date.now() - INCOMPLETE_WEDGE_THRESHOLD_MS);

  const wedged = await prisma.releaseAnnouncement.findMany({
    where: { completedAt: null, createdAt: { lt: threshold } },
    select: { id: true, version: true, body: true, level: true },
    orderBy: { createdAt: 'asc' },
    take: MAX_RESWEEPS_PER_RUN + 1,
  });

  const summary: ResweepSummary = {
    scanned: wedged.length,
    stamped: [],
    reEnqueued: [],
    optedOutTerminalized: 0,
    capped: wedged.length > MAX_RESWEEPS_PER_RUN,
  };
  if (summary.capped) {
    logger.error(
      { scanned: wedged.length },
      'Incomplete-broadcast sweep hit the per-run cap — investigate the wedge pileup'
    );
  }

  for (const announcement of wedged.slice(0, MAX_RESWEEPS_PER_RUN)) {
    const outcome = await healAnnouncement(prisma, queue, announcement);
    if (outcome.kind === 'stamped') {
      summary.stamped.push(announcement.version);
    } else {
      summary.reEnqueued.push(announcement.version);
    }
    summary.optedOutTerminalized += outcome.optedOut;
  }

  if (summary.scanned > 0) {
    logger.info({ ...summary }, 'Incomplete-broadcast sweep completed');
  }
  return summary;
}

/**
 * Partition a wedged announcement's pending rows into still-eligible
 * recipients and rows to terminalize. Rows whose user is no longer eligible
 * must never be re-DMed — and must be terminalized rather than skipped, or
 * the announcement can never complete. "No longer eligible" mirrors BOTH
 * enqueue-time gates that can drift after enqueue: notifyEnabled (a
 * /notifications disable or an auto-disable) and notifyLevel (the user
 * raised their threshold above this release's level). errorCode 'opted_out'
 * covers both — the user opted out of receiving this release, one way or
 * the other.
 */
async function terminalizeIneligibleRows(
  prisma: PrismaClient,
  level: NotifyLevelValue,
  pendingRows: PendingRecipientRow[]
): Promise<{ stillEligible: PendingRecipientRow[]; terminalizedCount: number }> {
  if (pendingRows.length === 0) {
    return { stillEligible: [], terminalizedCount: 0 };
  }
  const enabledUsers = await prisma.user.findMany({
    where: {
      id: { in: pendingRows.map(row => row.userId) },
      notifyEnabled: true,
      notifyLevel: { in: eligibleThresholds(level) },
    },
    select: { id: true },
  });
  const enabledSet = new Set(enabledUsers.map(user => user.id));
  const stillEligible = pendingRows.filter(row => enabledSet.has(row.userId));
  const optedOutIds = pendingRows.filter(row => !enabledSet.has(row.userId)).map(row => row.id);
  if (optedOutIds.length === 0) {
    return { stillEligible, terminalizedCount: 0 };
  }
  // The reported tally uses the update's REAL count: a candidate row can
  // transition to sent (a live worker) between the SELECT above and this
  // UPDATE — the pending-only guard skips it, and it was delivered, so it
  // must not count as terminalized.
  const terminalized = await prisma.releaseDeliveryLog.updateMany({
    where: { id: { in: optedOutIds }, status: 'pending' },
    data: { status: 'failed_permanent', errorCode: 'opted_out', attemptedAt: new Date() },
  });
  return { stillEligible, terminalizedCount: terminalized.count };
}

async function healAnnouncement(
  prisma: PrismaClient,
  queue: Queue,
  announcement: { id: string; version: string; body: string; level: NotifyLevelValue }
): Promise<{ kind: 'stamped' | 're-enqueued'; optedOut: number }> {
  const releaseId = announcement.id;

  const [totalRows, pendingRows] = await Promise.all([
    prisma.releaseDeliveryLog.count({ where: { releaseId } }),
    prisma.releaseDeliveryLog.findMany({
      where: { releaseId, status: 'pending' },
      select: { id: true, userId: true, user: { select: { discordId: true } } },
    }),
  ]);

  const { stillEligible, terminalizedCount } = await terminalizeIneligibleRows(
    prisma,
    announcement.level,
    pendingRows
  );

  if (stillEligible.length === 0) {
    // Either a zombie (crash between the last transition and the completion
    // stamp), a zero-row orphan (crash before the ledger createMany), or
    // every remaining row just terminalized as opted-out. Flip-guarded like
    // stampCompletionIfFinal: a concurrent /deliveries report may have won —
    // the loser logs nothing (the winner's path carries the record).
    const flip = await prisma.releaseAnnouncement.updateMany({
      where: { id: releaseId, completedAt: null },
      data: { completedAt: new Date() },
    });
    if (totalRows === 0 && flip.count === 1) {
      logger.error(
        { releaseId, version: announcement.version },
        'Announcement had NO ledger rows — stamped complete without delivering; re-announce manually via /admin broadcast if it should have gone out'
      );
    } else if (flip.count === 1) {
      // Real deliveries happened before the crash — this stamp CONSUMES the
      // completion flip, so no /deliveries report will ever carry the tally
      // to the Discord ops embed. Log the full summary here instead: the
      // gateway log is the durable record for resweep-healed completions.
      const summary = await computeCompletionSummary(prisma, releaseId);
      logger.warn(
        { releaseId, ...summary },
        'Resweep stamped completion on a wedged announcement — full tally (no ops embed for resweep-healed blasts; the log is the record)'
      );
    }
    return { kind: 'stamped', optedOut: terminalizedCount };
  }

  const previousDms = await resolvePreviousDms(
    prisma,
    releaseId,
    stillEligible.map(row => row.userId)
  );

  // Unique jobIds: the original batch ids may still sit in BullMQ's history
  // and jobId dedup would silently eat the retry. Double-DM safety comes from
  // the worker's /pending pre-filter, not from id dedup.
  const epochMinute = Math.floor(Date.now() / 60_000);
  let batches = 0;
  for (let start = 0; start < stillEligible.length; start += BROADCAST_BATCH_SIZE) {
    const slice = stillEligible.slice(start, start + BROADCAST_BATCH_SIZE);
    await addValidatedJob(
      queue,
      JobType.ReleaseBroadcastDm,
      {
        // Colons are fine HERE: requestId is payload data (logging correlation),
        // never a BullMQ custom id — only the jobId below must be colon-free.
        requestId: `${releaseId}:resweep:${epochMinute}:${batches}`,
        jobType: JobType.ReleaseBroadcastDm,
        responseDestination: { type: 'api' },
        releaseId,
        // The job schema's `version` is the release's LABEL (it shadows the
        // base schema's numeric schema-version field) — omitting it fails
        // payload validation.
        version: announcement.version,
        body: announcement.body,
        recipients: slice.map(row => ({
          deliveryLogId: row.id,
          userId: row.userId,
          discordUserId: row.user.discordId,
          ...(previousDms.has(row.userId) ? { previousDm: previousDms.get(row.userId) } : {}),
        })),
      },
      // Dash-delimited: the previous 4-colon shape would have THROWN at the
      // first real missed-release resweep (BullMQ rejects ids with a colon
      // count other than exactly two) — the safety net was latently broken.
      { jobId: `release-broadcast-${releaseId}-resweep-${epochMinute}-${batches}` }
    );
    batches += 1;
  }

  logger.info(
    {
      releaseId,
      version: announcement.version,
      reEnqueued: stillEligible.length,
      batches,
      optedOut: terminalizedCount,
    },
    'Re-enqueued pending deliveries for a wedged announcement'
  );
  return { kind: 're-enqueued', optedOut: terminalizedCount };
}
