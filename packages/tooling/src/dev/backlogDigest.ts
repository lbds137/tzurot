/**
 * Backlog Digest
 *
 * The session-start briefing over the tracker store: a ~60-line generated
 * summary of the open-task pool that replaces loading a 40KB+ markdown table
 * into every session. Run via `pnpm ops backlog:digest` (the session-start
 * workflow in `.claude/rules/06-backlog.md` names it as part of the load).
 *
 * Surfaces, in priority order:
 *  - **Trend** — 28-day open-task snapshot (now vs 7d ago vs 28d ago with
 *    signed deltas) plus weekly filed-vs-closed counts over the last 4 weeks
 *    derived from git history (`backlogTrend.ts`), fail-soft outside git.
 *  - **Fired triggers** (only when past due) — open Deferred tasks whose
 *    `after:YYYY-MM-DD` date is strictly earlier than today, sorted earliest
 *    date first so past-due parked work gets reviewed or re-parked.
 *  - **By area** — per-`area:*`-label counts (a multi-area task counts in each
 *    of its areas, so the column can sum past the open total), so any slice of
 *    the haystack is one query away (`pnpm tracker task list -l area:<x> --plain`).
 *  - **Owner queue** — every open `state:owner` task, each carrying one named
 *    `Owner question:` plus a `Recommendation:` (`06-backlog.md` § State). The
 *    lint (`checkOwnerQueue`) gates on both lines being present; this section
 *    renders the current queue so the owner sees exactly what's waiting.
 *  - **Half-finished epics** — rows from `planning/cold/queue.md` § Half-finished
 *    (epics with shipped work and no active slot, binned as `gated`, `owner`, or
 *    `pivoted`), rendered after the Owner queue so cold-file remainders stay
 *    visible at session start.
 *  - **Oldest 20** — the aging escalation. Aging escalates, never deletes
 *    (`.claude/rules/06-backlog.md` § Staleness); this surface exists so the
 *    oldest items get a conscious decision instead of sinking. The old
 *    5-slot nudge starved when undated rows outnumbered slots — here every
 *    task has a date (the lint gates on it) and the window is 4× wider.
 *  - **Newest 10** — what was just filed, as a recency cross-check.
 *
 * The itemized task surfaces show STARTABLE work only: Deferred tasks are
 * parked on a checkable trigger and drain via `pnpm tracker task list -s
 * Deferred --plain` (the header counts them separately, and past-due `after:`
 * triggers are listed in `## Fired triggers`). Exception: the Owner queue
 * self-filters on `state:owner`, so a Deferred task carrying `state:owner`
 * still appears there — deliberate, because a parked task may still owe the
 * owner a decision. The `state:owner` exception is mirrored by the residue
 * check's exemption (see `backlogDeferredChecks.ts`).
 *
 * Purely informational — never sets a failure exit code. Structural gating
 * lives in the backlog lint (`pnpm ops backlog`).
 */

import chalk from 'chalk';
import { firedAfterTriggers, type FiredAfterTrigger } from './backlogDeferredChecks.js';
import { loadHalfFinishedRows, renderHalfFinishedLine } from './backlogHalfFinished.js';
import { ownerQueue, renderOwnerQueueLine } from './backlogOwnerQueue.js';
import { computeBacklogTrend, renderTrendSection } from './backlogTrend.js';
import { localDateString } from './cadence.js';
import { loadTrackerTasks, openTasks, startableTasks, type TrackerTask } from './trackerTasks.js';

const OLDEST_COUNT = 20;
const NEWEST_COUNT = 10;
const TITLE_PREVIEW_LENGTH = 80;

const AREA_LABEL_PREFIX = 'area:';

/** @internal Exported for testing */
export function countByArea(tasks: TrackerTask[]): {
  areas: [string, number][];
  unlabeled: number;
} {
  const counts = new Map<string, number>();
  let unlabeled = 0;
  for (const task of tasks) {
    const areaLabels = task.labels.filter(l => l.startsWith(AREA_LABEL_PREFIX));
    if (areaLabels.length === 0) {
      unlabeled += 1;
      continue;
    }
    for (const label of areaLabels) {
      const area = label.slice(AREA_LABEL_PREFIX.length);
      counts.set(area, (counts.get(area) ?? 0) + 1);
    }
  }
  const areas = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { areas, unlabeled };
}

/** @internal Exported for testing */
export function oldestTasks(tasks: TrackerTask[], n: number): TrackerTask[] {
  return [...tasks]
    .sort(
      (a, b) => (a.createdDate ?? '').localeCompare(b.createdDate ?? '') || a.id.localeCompare(b.id)
    )
    .slice(0, n);
}

/** @internal Exported for testing */
export function newestTasks(tasks: TrackerTask[], n: number): TrackerTask[] {
  return [...tasks]
    .sort(
      (a, b) => (b.createdDate ?? '').localeCompare(a.createdDate ?? '') || b.id.localeCompare(a.id)
    )
    .slice(0, n);
}

function taskLine(task: TrackerTask): string {
  return `- ${task.createdDate ?? '????-??-??'}  ${task.id}  ${task.title.slice(0, TITLE_PREVIEW_LENGTH)}`;
}

function formatDigestHeader(counts: {
  open: number;
  inProgress: number;
  deferred: number;
  firedTriggers: number;
}): string {
  const parts: string[] = [];
  if (counts.inProgress > 0) {
    parts.push(`${counts.inProgress} in progress`);
  }
  if (counts.deferred > 0) {
    parts.push(`${counts.deferred} deferred`);
  }
  if (counts.firedTriggers > 0) {
    const noun = counts.firedTriggers === 1 ? 'trigger' : 'triggers';
    parts.push(`${counts.firedTriggers} ${noun} fired`);
  }
  const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `# Backlog briefing (generated) — ${counts.open} open tasks${suffix}`;
}

function formatFiredTriggersSection(fired: readonly FiredAfterTrigger[]): string[] {
  if (fired.length === 0) {
    return [];
  }
  return [
    '## Fired triggers (Deferred after: dates past due — review or re-park)',
    ...fired.map(
      ({ task, earliestDate }) =>
        `- ${earliestDate}  ${task.id}  ${task.title.slice(0, TITLE_PREVIEW_LENGTH)}`
    ),
    '',
  ];
}

function formatHalfFinishedSection(rootDir: string): string[] {
  const rows = loadHalfFinishedRows(rootDir);
  return [
    '## Half-finished epics (planning/cold/queue.md — bin: gated | owner | pivoted)',
    ...(rows.length === 0 ? ['- (none)'] : rows.map(renderHalfFinishedLine)),
    '',
  ];
}

interface DigestOptions {
  /** Repo root (defaults to cwd) */
  rootDir?: string;
  /** Reference clock for evaluating `after:` triggers (defaults to `new Date()`) */
  now?: Date;
}

/** CLI entry point. Informational only — never sets a failure exit code. */
export async function runBacklogDigest(options: DigestOptions = {}): Promise<void> {
  const rootDir = options.rootDir ?? process.cwd();
  const { tasks, problems } = loadTrackerTasks(rootDir);
  const open = openTasks(tasks);
  const inProgress = open.filter(t => t.status.toLowerCase() === 'in progress').length;
  const deferred = open.filter(t => t.status.toLowerCase() === 'deferred').length;
  const now = options.now ?? new Date();
  const today = localDateString(now);
  const fired = firedAfterTriggers(open, today);
  const trend = computeBacklogTrend(rootDir, tasks, now);
  // The itemized surfaces show STARTABLE work: Deferred tasks are parked on a
  // checkable trigger and drain via `pnpm tracker task list -s Deferred --plain`.
  // Exception: the Owner queue below self-filters on `state:owner`, so a
  // Deferred task carrying `state:owner` still appears there — deliberate,
  // because a parked task may still owe the owner a decision. The
  // `state:owner` exception is mirrored by the residue check's exemption (see
  // `backlogDeferredChecks.ts`).
  const startable = startableTasks(tasks);

  const lines: string[] = [
    formatDigestHeader({ open: open.length, inProgress, deferred, firedTriggers: fired.length }),
    '',
    ...renderTrendSection(trend),
    ...formatFiredTriggersSection(fired),
  ];

  // Multi-area tasks count once per area, so these can sum past the open total.
  lines.push(
    '## By area — multi-area tasks count once per area (jump: pnpm tracker task list -l area:<x> --plain)'
  );
  const { areas, unlabeled } = countByArea(startable);
  for (const [area, count] of areas) {
    lines.push(`- ${area}: ${count}`);
  }
  if (unlabeled > 0) {
    lines.push(`- (no area label yet): ${unlabeled}`);
  }
  lines.push('');

  lines.push(
    '## Owner queue (state:owner — one named question + a recommendation each; decide, then relabel)'
  );
  const ownerTasks = ownerQueue(open);
  if (ownerTasks.length === 0) {
    lines.push('- (empty)');
  } else {
    for (const task of ownerTasks) {
      lines.push(renderOwnerQueueLine(task));
    }
  }
  lines.push('');

  lines.push(...formatHalfFinishedSection(rootDir));

  lines.push("## Oldest 20 (aging escalates — decide, don't delete)");
  for (const task of oldestTasks(startable, OLDEST_COUNT)) {
    lines.push(taskLine(task));
  }
  lines.push('');

  lines.push('## Newest 10 filed');
  for (const task of newestTasks(startable, NEWEST_COUNT)) {
    lines.push(taskLine(task));
  }

  console.log(lines.join('\n'));

  if (problems.length > 0) {
    // Surface but don't gate — the lint owns failing on these.
    console.log('');
    console.log(
      chalk.yellow(`⚠ ${problems.length} task file(s) unreadable (run \`pnpm ops backlog\`):`)
    );
    for (const problem of problems) {
      console.log(chalk.dim(`   - ${problem}`));
    }
  }
}
