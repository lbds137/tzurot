/**
 * Fact-extraction backfill (memory Phase 2 — the beta.157 historical run)
 *
 * Enqueues FACT_EXTRACTION jobs for memories that predate the live extraction
 * trigger. No Redis counters involved — the worker reads episode ids from the
 * job payload, so windows are built here directly from Postgres and enqueued
 * onto the existing queue. The Railway ai-worker (which holds the z.ai system
 * key) does all model work; this command only reads memories and enqueues.
 *
 * Safety properties:
 * - Deterministic jobIds (channel sentinel 'backfill') dedup re-enqueues
 *   within BullMQ retention; fact writes are content-hash idempotent anyway.
 *   Because BullMQ's `removeOnComplete.age` / `removeOnFail.age` are lazy
 *   (evicted only inside `moveToFinished` when another job finishes — no Redis
 *   TTL), this command calls `queue.clean(...)` for expired completed/failed
 *   records before enqueueing and checks `queue.getJob(jobId)` before
 *   `queue.add` so still-retained dedup collisions are reported by state
 *   instead of silently counted as enqueued.
 * - `budgetExempt: true` skips the per-personality daily tripwire (finite,
 *   owner-initiated job set — the tripwire bounds malfunctions, not backfills).
 * - `priority: 10` keeps live extraction ahead of the backfill (BullMQ runs
 *   unprioritized jobs first).
 * - Skip-covered (default): memories already stamped with
 *   `memories.facts_extracted_at IS NOT NULL` are excluded, so re-runs only
 *   touch new ground.
 */

import type { Queue } from 'bullmq';
import chalk from 'chalk';
import { UsageError } from '../utils/errors.js';
import {
  FACT_EXTRACTION_QUEUE_NAME,
  FACT_EXTRACTION_RETENTION,
  JobType,
} from '@tzurot/common-types/constants/queue';
import { generateFactExtractionJobUuid } from '@tzurot/common-types/utils/deterministicUuid';
import type { FactExtractionJobData } from '@tzurot/common-types/types/jobs';
import {
  type Environment,
  validateEnvironment,
  showEnvironmentBanner,
  requireProductionConfirmation,
} from '../utils/env-runner.js';
import { getPrismaForEnv } from './prisma-env.js';
import { getRailwayRedisUrl, createInspectorQueue } from '../inspect/bullmqConnection.js';

/** channelId sentinel — provenance-only downstream (jobId + fact extractionJobId
 * namespace); real channel ids are meaningless for cross-channel windows. */
const BACKFILL_CHANNEL_SENTINEL = 'backfill';

/** BullMQ runs unprioritized (live) jobs before any prioritized job. */
const BACKFILL_JOB_PRIORITY = 10;

/** Mirrors the extractionBatchThreshold setting's registry default. */
const DEFAULT_WINDOW_SIZE = 6;

/** The worker re-queries a window's episodes with `take: 100` — a larger
 * window would silently truncate its tail (unmarked, resurfacing next run).
 * Cap here so the operator gets an error instead of a silent partial batch. */
const MAX_WINDOW_SIZE = 100;

const ENQUEUE_PROGRESS_INTERVAL = 500;

/** Shared completed-job retention age (24h). */
const COMPLETED_RETENTION_AGE_SECONDS = FACT_EXTRACTION_RETENTION.COMPLETED.age;

/** Shared failed-job retention age (7d). */
const FAILED_RETENTION_AGE_SECONDS = FACT_EXTRACTION_RETENTION.FAILED.age;

const CLEAN_BATCH_LIMIT = 1000;
const MAX_CLEAN_PASSES = 50;

export interface BackfillFactsOptions {
  env: Environment;
  dryRun?: boolean;
  /** Cap on enqueued windows — the canary knob. */
  limit?: number;
  personalityId?: string;
  windowSize?: number;
  /** Re-enqueue memories already cited by existing facts (default: skip them). */
  includeCovered?: boolean;
  force?: boolean;
}

export interface EligibleMemoryRow {
  id: string;
  personality_id: string;
  persona_id: string;
}

export interface BackfillWindow {
  personalityId: string;
  personaId: string;
  sourceMemoryIds: string[];
  windowStart: string;
}

/**
 * Group eligible rows per (personality, persona) and chunk each group into
 * extraction windows, preserving the rows' incoming (created_at ASC) order.
 * Pure — the unit-testable core of the command.
 */
export function buildWindows(rows: EligibleMemoryRow[], windowSize: number): BackfillWindow[] {
  // Number.isInteger rejects NaN (a mistyped CLI value) — a bare `< 1` check
  // would let NaN through and crash confusingly in the chunking loop.
  if (!Number.isInteger(windowSize) || windowSize < 1 || windowSize > MAX_WINDOW_SIZE) {
    throw new UsageError(
      `windowSize must be an integer in 1..${MAX_WINDOW_SIZE} (got ${windowSize})`
    );
  }
  const groups = new Map<string, EligibleMemoryRow[]>();
  for (const row of rows) {
    const key = `${row.personality_id}|${row.persona_id}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  const windows: BackfillWindow[] = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += windowSize) {
      const chunk = group.slice(i, i + windowSize);
      windows.push({
        personalityId: chunk[0].personality_id,
        personaId: chunk[0].persona_id,
        sourceMemoryIds: chunk.map(r => r.id),
        windowStart: chunk[0].id,
      });
    }
  }
  return windows;
}

/** Build one window's deterministic BullMQ jobId + the exact worker payload. */
export function buildJobData(
  window: BackfillWindow,
  options?: { forceReextract?: boolean }
): {
  jobId: string;
  jobData: FactExtractionJobData;
} {
  const forceReextract = options?.forceReextract === true;
  const jobId = generateFactExtractionJobUuid(
    BACKFILL_CHANNEL_SENTINEL,
    window.personalityId,
    window.sourceMemoryIds,
    { forceReextract }
  );
  return {
    jobId,
    jobData: {
      requestId: `fact-backfill-${jobId}`,
      jobType: JobType.FactExtraction,
      responseDestination: { type: 'api' },
      version: 1,
      channelId: BACKFILL_CHANNEL_SENTINEL,
      personalityId: window.personalityId,
      sourceMemoryIds: window.sourceMemoryIds,
      windowStart: window.windowStart,
      budgetExempt: true,
      ...(forceReextract ? { forceReextract: true } : {}),
    },
  };
}

interface PrismaLike {
  $queryRawUnsafe: <T = unknown>(query: string, ...values: unknown[]) => Promise<T>;
}

/**
 * Fetch eligible memories in window-build order. Eligibility uses the exact
 * same `memories.facts_extracted_at IS NULL` record the extraction worker
 * checks and stamps, so backfill's "covered" answer and the worker's cannot
 * disagree (including zero-result episodes, which carry a timestamp despite
 * having no citing `memory_facts` rows). Chunked oversized episodes
 * (`chunk_group_id IS NOT NULL`) are excluded to match live extraction in
 * `LongTermMemoryService.ts`.
 */
async function queryEligibleRows(
  prisma: PrismaLike,
  personalityId: string | undefined,
  includeCovered: boolean
): Promise<EligibleMemoryRow[]> {
  const coveredFilter = includeCovered ? '' : 'AND facts_extracted_at IS NULL';
  const personalityFilter = personalityId === undefined ? '' : `AND personality_id = $1::uuid`;
  const params = personalityId === undefined ? [] : [personalityId];
  return prisma.$queryRawUnsafe<EligibleMemoryRow[]>(
    `SELECT id, personality_id, persona_id
     FROM memories
     WHERE visibility = 'normal' AND persona_id IS NOT NULL AND chunk_group_id IS NULL ${coveredFilter} ${personalityFilter}
     ORDER BY personality_id, persona_id, created_at ASC`,
    ...params
  );
}

function printSummary(
  rows: EligibleMemoryRow[],
  totalWindows: number,
  enqueueingWindows: number
): void {
  const perPersonality = new Map<string, number>();
  for (const row of rows) {
    perPersonality.set(row.personality_id, (perPersonality.get(row.personality_id) ?? 0) + 1);
  }
  console.log(chalk.bold('\nBackfill scope:'));
  console.log(`  Eligible episodes:  ${rows.length}`);
  console.log(`  Windows (total):    ${totalWindows}`);
  console.log(`  Enqueueing now:     ${enqueueingWindows}`);
  console.log(`  Personalities:      ${perPersonality.size}`);
  const top = [...perPersonality.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log(chalk.dim('  Top personalities by episode count:'));
  for (const [id, count] of top) {
    console.log(chalk.dim(`    ${id.slice(0, 8)}…  ${count} episodes`));
  }
}

function formatStateBreakdown(counts: Map<string, number>): string {
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([state, count]) => `${state}=${count}`)
    .join(', ');
}

/**
 * Evict age-expired completed/failed records before enqueueing deterministic
 * jobIds. BullMQ's `removeOnComplete.age` / `removeOnFail.age` do NOT set
 * Redis TTLs — eviction runs lazily inside `moveToFinished` only when another
 * job finishes. On an idle queue, expired hashes linger in Redis and cause
 * `queue.add` with a matching deterministic `jobId` to silently emit
 * `duplicated` and no-op (and then disappear when the next job finishes).
 */
async function cleanExpiredJobs(
  queue: Pick<Queue, 'clean'>,
  type: 'completed' | 'failed',
  maxAgeSeconds: number
): Promise<{ removed: number; hitPassCap: boolean }> {
  const graceMs = maxAgeSeconds * 1000;
  let removed = 0;
  for (let pass = 0; pass < MAX_CLEAN_PASSES; pass += 1) {
    const batch = await queue.clean(graceMs, CLEAN_BATCH_LIMIT, type);
    removed += batch.length;
    if (batch.length < CLEAN_BATCH_LIMIT) {
      return { removed, hitPassCap: false };
    }
  }
  return { removed, hitPassCap: true };
}

async function enqueueBackfillWindows(
  queue: Pick<Queue, 'add' | 'clean' | 'getJob'>,
  windows: BackfillWindow[],
  includeCovered: boolean
): Promise<{ enqueued: number; skipped: number; skippedByState: Map<string, number> }> {
  const completedClean = await cleanExpiredJobs(
    queue,
    'completed',
    COMPLETED_RETENTION_AGE_SECONDS
  );
  const failedClean = await cleanExpiredJobs(queue, 'failed', FAILED_RETENTION_AGE_SECONDS);
  if (completedClean.removed > 0 || failedClean.removed > 0) {
    console.log(
      chalk.dim(
        `Cleaned expired job records before enqueue: completed=${completedClean.removed}, failed=${failedClean.removed}`
      )
    );
  }
  if (completedClean.hitPassCap) {
    console.log(
      chalk.yellow(
        `Warning: reached ${MAX_CLEAN_PASSES}-pass clean cap for completed (${completedClean.removed} removed); older expired records may remain.`
      )
    );
  }
  if (failedClean.hitPassCap) {
    console.log(
      chalk.yellow(
        `Warning: reached ${MAX_CLEAN_PASSES}-pass clean cap for failed (${failedClean.removed} removed); older expired records may remain.`
      )
    );
  }

  let enqueued = 0;
  let skipped = 0;
  const skippedByState = new Map<string, number>();

  for (const window of windows) {
    const { jobId, jobData } = buildJobData(window, { forceReextract: includeCovered });
    // Pre-check catches already-present BullMQ records before `queue.add`
    // silently emits `duplicated` and returns a synthetic Job object. Note the
    // narrow TOCTOU window: a concurrent producer adding the same jobId between
    // `getJob` and `add` will still dedup inside Redis without an error here.
    const existing = await queue.getJob(jobId);
    if (existing !== undefined) {
      const state = await existing.getState();
      skipped += 1;
      skippedByState.set(state, (skippedByState.get(state) ?? 0) + 1);
    } else {
      // Options mirror the live trigger's (ExtractionTrigger), plus the
      // backfill deltas: deterministic-jobId dedup + below-live priority.
      await queue.add(JobType.FactExtraction, jobData, {
        jobId,
        priority: BACKFILL_JOB_PRIORITY,
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: FACT_EXTRACTION_RETENTION.COMPLETED,
        removeOnFail: FACT_EXTRACTION_RETENTION.FAILED,
      });
      enqueued += 1;
    }

    const processed = enqueued + skipped;
    if (processed % ENQUEUE_PROGRESS_INTERVAL === 0) {
      console.log(
        chalk.dim(
          skipped > 0
            ? `  processed ${processed}/${windows.length} (enqueued ${enqueued}, skipped ${skipped})…`
            : `  enqueued ${enqueued}/${windows.length}…`
        )
      );
    }
  }

  return { enqueued, skipped, skippedByState };
}

/** Entry point for `pnpm ops memory:backfill-facts`. */
export async function backfillFacts(options: BackfillFactsOptions): Promise<void> {
  const { env, dryRun = false, force = false, includeCovered = false } = options;
  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;

  // Fail loudly on malformed numeric flags: a NaN limit would silently
  // UNCAP the run (NaN comparisons are false), turning a mistyped 5-window
  // canary into the full budget-exempt backfill.
  if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1)) {
    throw new UsageError(`--limit must be a positive integer (got ${options.limit})`);
  }

  validateEnvironment(env);
  showEnvironmentBanner(env);
  if (env === 'prod' && !dryRun && !force) {
    await requireProductionConfirmation(
      includeCovered
        ? 're-extract and REPLACE prior unlocked observed facts for already-covered memories'
        : 'enqueue fact-extraction backfill jobs'
    );
  }

  const { prisma, disconnect } = await getPrismaForEnv(env);
  try {
    const rows = await queryEligibleRows(prisma, options.personalityId, includeCovered);
    let windows = buildWindows(rows, windowSize);
    const totalWindows = windows.length;
    if (options.limit !== undefined && options.limit < windows.length) {
      windows = windows.slice(0, options.limit);
      console.log(
        chalk.yellow(
          `--limit ${options.limit}: enqueueing ${windows.length} of ${totalWindows} windows`
        )
      );
    }
    printSummary(rows, totalWindows, windows.length);

    if (windows.length === 0) {
      console.log(
        chalk.green('\nNothing to backfill — every eligible episode is already covered.')
      );
      return;
    }
    if (dryRun) {
      console.log(chalk.yellow('\nDry run — no jobs enqueued.'));
      return;
    }

    const redisUrl = await getRailwayRedisUrl(env);
    if (redisUrl === null) {
      throw new Error(`Could not resolve a Redis URL for ${env}`);
    }
    const queue = createInspectorQueue(redisUrl, FACT_EXTRACTION_QUEUE_NAME);
    try {
      const { enqueued, skipped, skippedByState } = await enqueueBackfillWindows(
        queue,
        windows,
        includeCovered
      );
      if (enqueued > 0) {
        console.log(
          chalk.green(
            `\n✅ Enqueued ${enqueued} backfill windows onto ${FACT_EXTRACTION_QUEUE_NAME}`
          )
        );
      } else {
        console.log(
          chalk.yellow(`\n⚠ Enqueued 0 backfill windows onto ${FACT_EXTRACTION_QUEUE_NAME}`)
        );
      }
      if (skipped > 0) {
        console.log(
          chalk.yellow(
            `Skipped ${skipped} already-present jobId(s) (${formatStateBreakdown(skippedByState)})`
          )
        );
      }
      console.log(
        chalk.dim(
          'The worker paces itself: live jobs take priority, and z.ai busy windows pause the queue (delay-not-downgrade).'
        )
      );
    } finally {
      await queue.close();
    }
  } finally {
    await disconnect();
  }
}
