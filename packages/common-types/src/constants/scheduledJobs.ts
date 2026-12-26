/**
 * Scheduled-job name registry, repeatable-job cron schedule, and the list of
 * jobs whose health is watched.
 *
 * ai-worker registers `REPEATABLE_JOB_SCHEDULE` and dispatches on
 * `SCHEDULED_JOBS`; bot-client reads `WATCHED_JOBS` to spot a job that has
 * stopped succeeding.
 *
 * Every repeatable job on ai-worker's scheduled queue must be a row in the
 * schedule: registration prunes any repeat entry that has no matching row.
 */

import {
  RECENT_DAYS_DIGEST_SWEEP_JOB,
  RECENT_DAYS_DIGEST_SWEEP_PATTERN,
  RECENT_DAYS_DIGEST_RETENTION_JOB,
} from './recentDaysDigest.js';

/** Scheduled job names */
export const SCHEDULED_JOBS = {
  PROCESS_PENDING_MEMORIES: 'process-pending-memories',
  CLEANUP_DIAGNOSTIC_LOGS: 'cleanup-diagnostic-logs',
  CLEANUP_STUCK_EXPORTS: 'cleanup-stuck-exports',
  CLEANUP_EXPIRED_EXPORTS: 'cleanup-expired-exports',
  CLEANUP_CONVERSATION_RETENTION: 'cleanup-conversation-retention',
  CLEANUP_NOTIFICATIONS_RETENTION: 'cleanup-notifications-retention',
  CLEANUP_COMMAND_EVENTS: 'cleanup-command-events',
  CLEANUP_JOB_RESULTS: 'cleanup-job-results',
  REEMBED_NULL_VECTORS: 'reembed-null-vectors',
  RELEASE_RECONCILE: 'release-reconcile',
  ROSTER_BLURB_SWEEP: 'roster-blurb-sweep',
  RECENT_DAYS_DIGEST_SWEEP: RECENT_DAYS_DIGEST_SWEEP_JOB,
  RECENT_DAYS_DIGEST_RETENTION: RECENT_DAYS_DIGEST_RETENTION_JOB,
  SETTLE_DEFERRED_REPOSTS: 'settle-deferred-reposts',
} as const;

export type ScheduledJobName = (typeof SCHEDULED_JOBS)[keyof typeof SCHEDULED_JOBS];

const MINUTE_MS = 60 * 1000;
const TEN_MINUTES_MS = 10 * MINUTE_MS;
const FIFTEEN_MINUTES_MS = 15 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Repeatable-job schedule. Minute offsets are deliberate: they spread the
 * hourly/15-min jobs across the hour so runs don't stack on shared resources.
 * Conversation retention runs daily at 09:10 UTC — off-peak for the
 * primarily-US user base, offset off the hourly jobs' minute marks.
 *
 * `intervalMs` is the largest gap between two ticks of the pattern, pinned by
 * `scheduledJobs.test.ts`.
 */
export const REPEATABLE_JOB_SCHEDULE: readonly {
  name: ScheduledJobName;
  pattern: string;
  intervalMs: number;
}[] = [
  {
    name: SCHEDULED_JOBS.PROCESS_PENDING_MEMORIES,
    pattern: '*/10 * * * *',
    intervalMs: TEN_MINUTES_MS,
  },
  { name: SCHEDULED_JOBS.REEMBED_NULL_VECTORS, pattern: '13 * * * *', intervalMs: HOUR_MS },
  { name: SCHEDULED_JOBS.CLEANUP_DIAGNOSTIC_LOGS, pattern: '0 * * * *', intervalMs: HOUR_MS },
  {
    name: SCHEDULED_JOBS.CLEANUP_STUCK_EXPORTS,
    pattern: '7,22,37,52 * * * *',
    intervalMs: FIFTEEN_MINUTES_MS,
  },
  { name: SCHEDULED_JOBS.CLEANUP_EXPIRED_EXPORTS, pattern: '30 * * * *', intervalMs: HOUR_MS },
  {
    name: SCHEDULED_JOBS.CLEANUP_CONVERSATION_RETENTION,
    pattern: '10 9 * * *',
    intervalMs: DAY_MS,
  },
  {
    name: SCHEDULED_JOBS.CLEANUP_NOTIFICATIONS_RETENTION,
    pattern: '25 9 * * *',
    intervalMs: DAY_MS,
  },
  { name: SCHEDULED_JOBS.CLEANUP_COMMAND_EVENTS, pattern: '35 9 * * *', intervalMs: DAY_MS },
  { name: SCHEDULED_JOBS.RELEASE_RECONCILE, pattern: '41 * * * *', intervalMs: HOUR_MS },
  { name: SCHEDULED_JOBS.CLEANUP_JOB_RESULTS, pattern: '18 * * * *', intervalMs: HOUR_MS },
  // Every 10 minutes, on marks no other job in this list uses. The offset is
  // load-bearing, not cosmetic: a tick can run up to MAX_GENERATIONS_PER_SWEEP
  // sequential model calls at a 60s timeout each, and this worker sets no
  // concurrency (BullMQ default 1) — so any job sharing a mark queues behind a
  // generation storm rather than running.
  //
  // The marks above occupy {0,7,10,13,18,20,22,25,30,35,37,40,41,50,52}. An
  // earlier revision used :3,13,… which dodged process-pending-memories and
  // landed squarely on reembed-null-vectors' :13 — so derive the free set from
  // the whole list rather than from the one job you are avoiding. The evenly
  // spaced sets that miss everything are :4, :6 and :9.
  {
    name: SCHEDULED_JOBS.ROSTER_BLURB_SWEEP,
    pattern: '4,14,24,34,44,54 * * * *',
    intervalMs: TEN_MINUTES_MS,
  },
  // Offset off the roster-blurb sweep's :04 marks so the two inline sweeps —
  // both of which can run a string of sequential model calls on this same
  // concurrency-1 worker — never land on the same tick.
  {
    name: SCHEDULED_JOBS.RECENT_DAYS_DIGEST_SWEEP,
    pattern: RECENT_DAYS_DIGEST_SWEEP_PATTERN,
    intervalMs: TEN_MINUTES_MS,
  },
  // Daily at 09:48 UTC, alongside the other daily retention cleanups but on a
  // minute no recurring job above uses — the occupied marks are
  // {0,4,6,7,10,13,14,16,18,20,22,24,25,26,30,34,35,36,37,40,41,44,46,50,52,54,56}.
  // One DELETE, so it costs the concurrency-1 worker nothing measurable.
  {
    name: SCHEDULED_JOBS.RECENT_DAYS_DIGEST_RETENTION,
    pattern: '48 9 * * *',
    intervalMs: DAY_MS,
  },
  {
    name: SCHEDULED_JOBS.SETTLE_DEFERRED_REPOSTS,
    pattern: '53 * * * *',
    intervalMs: HOUR_MS,
  },
];

/** bot-client's retention tick: watched like the rows above, but not a BullMQ job. */
export const RETENTION_RUN_JOB = { name: 'retention-run', intervalMs: DAY_MS } as const;

/** Every job whose health is watched, with the longest expected gap between successes. */
export const WATCHED_JOBS: readonly { name: string; intervalMs: number }[] = [
  ...REPEATABLE_JOB_SCHEDULE.map(({ name, intervalMs }) => ({ name, intervalMs })),
  RETENTION_RUN_JOB,
];
