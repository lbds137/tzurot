/**
 * Backlog Trend
 *
 * Derives a 28-day backlog trend from git history of the card store's live and
 * archived task directories, without adding any persisted state. Rendered as the
 * `## Trend` block at the top of `pnpm ops backlog:digest`:
 *  - Open task count now vs 7 days ago vs 28 days ago (with signed net deltas)
 *  - Weekly filed-vs-closed counts over the last 4 weeks (newest first),
 *    including reopened counts whenever previously closed tasks re-enter the
 *    open pool so the conservation identity (`net === filed - closed + reopened`)
 *    always holds. The rendered "closed" count also includes tasks deleted
 *    while open (`diffSnapshots` `closedFromPrev`), not only `Done` / `Merged`
 *    / `Ruled Out` status flips.
 *
 * Purely informational and fail-soft: outside a git worktree or when no history
 * exists before 7 days ago, returns a typed unavailable result rather than
 * throwing or setting a non-zero exit code.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dayNumber, localDateString } from './cadence.js';
import {
  CARD_ARCHIVE_TASKS_DIR,
  CARD_COMPLETED_DIR,
  CARD_STORE_DIRS_ANY_REF,
} from './boardPaths.js';
import { openTasks, parseTaskFile, type TrackerTask } from './trackerTasks.js';

const TREND_GIT_TIMEOUT_MS = 15_000;
const TREND_GIT_MAX_BUFFER = 64 * 1024 * 1024;
const TREND_WEEKS = 4;
const DAYS_PER_WEEK = 7;
const MS_PER_DAY = 86_400_000;
/**
 * Closed-card path prefixes of a path read from history: the archive, in
 * either place of the store, plus the 2.x-only completed directory (old refs
 * hold the store under `tracker/` and never have `completed/`).
 */
const ARCHIVE_PATH_PREFIXES = [
  ...CARD_STORE_DIRS_ANY_REF.map(dir => `${dir}/archive/`),
  `${CARD_COMPLETED_DIR}/`,
];
/** Task pathspecs for a history read, in either place of the store. */
const HISTORY_TASK_PATHSPECS = [
  ...CARD_STORE_DIRS_ANY_REF.flatMap(dir => [`${dir}/tasks/`, `${dir}/archive/tasks/`]),
  `${CARD_COMPLETED_DIR}/`,
];
const REASON_NOT_A_GIT_REPO = 'not-a-git-repo' as const;

/** Task-id sets observed at a single point in time (uppercased IDs). */
export interface TaskSnapshot {
  readonly openIds: ReadonlySet<string>;
  readonly allIds: ReadonlySet<string>;
}

/** Flow metrics between two task snapshots (`prev` → `curr`). */
export interface WeekDelta {
  readonly filed: number;
  readonly closed: number;
  readonly reopened: number;
  readonly net: number;
}

/** One 7-day flow window with inclusive calendar boundaries (`startDate..endDate`). */
export interface WeekTrend extends WeekDelta {
  readonly startDate: string;
  readonly endDate: string;
}

/** Historical open-task count paired with its signed change to `now`. */
export interface OpenPoint {
  readonly daysAgo: number;
  readonly date: string;
  readonly openCount: number;
  readonly delta: number;
}

/** Result of computing the 28-day backlog trend from git history. */
export type BacklogTrend =
  | {
      readonly available: true;
      readonly nowOpen: number;
      readonly sevenDaysAgo: OpenPoint | null;
      readonly twentyEightDaysAgo: OpenPoint | null;
      readonly weeks: readonly WeekTrend[];
    }
  | {
      readonly available: false;
      readonly reason: 'not-a-git-repo' | 'no-history';
    };

interface TreeEntry {
  readonly oid: string;
  readonly path: string;
}

interface ParsedBlobMeta {
  readonly id: string;
  readonly statusOpen: boolean;
}

/** Format an integer delta with an explicit `+` / `-` sign (`0` has no sign). */
export function formatSignedDelta(delta: number): string {
  if (delta > 0) {
    return `+${delta}`;
  }
  if (delta < 0) {
    return `${delta}`;
  }
  return '0';
}

/**
 * Shift a `YYYY-MM-DD` calendar date by `deltaDays`, returning `null` when
 * `date` is not a real calendar date. Uses UTC day numbers so DST cannot shift
 * the result.
 */
export function shiftCalendarDate(date: string, deltaDays: number): string | null {
  const day = dayNumber(date);
  if (day === null) {
    return null;
  }
  return new Date((day + deltaDays) * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Compute filed, closed, reopened, and net open delta from `prev` to `curr`.
 * Conservation identity: `net === filed - closed + reopened`.
 */
export function diffSnapshots(prev: TaskSnapshot, curr: TaskSnapshot): WeekDelta {
  let filed = 0;
  let closedSameWeek = 0;
  for (const id of curr.allIds) {
    if (!prev.allIds.has(id)) {
      filed += 1;
      if (!curr.openIds.has(id)) {
        closedSameWeek += 1;
      }
    }
  }

  let closedFromPrev = 0;
  for (const id of prev.openIds) {
    if (!curr.openIds.has(id)) {
      closedFromPrev += 1;
    }
  }

  let reopened = 0;
  for (const id of curr.openIds) {
    if (!prev.openIds.has(id) && prev.allIds.has(id)) {
      reopened += 1;
    }
  }

  const closed = closedFromPrev + closedSameWeek;
  const net = curr.openIds.size - prev.openIds.size;
  return { filed, closed, reopened, net };
}

/**
 * Parse raw stdout from `git cat-file --batch` into an `oid → utf-8 content`
 * map. Advances using byte offsets on the Buffer so multi-byte UTF-8 bodies
 * align accurately with git's byte-length headers.
 */
export function parseCatFileBatch(buf: Buffer): Map<string, string> {
  const blobs = new Map<string, string>();
  let offset = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      break;
    }
    const header = buf.subarray(offset, nl).toString('utf-8');
    const parts = header.split(' ');
    const oid = parts[0];
    const sizeStr = parts[2];
    const size = sizeStr !== undefined && /^\d+$/.test(sizeStr) ? Number(sizeStr) : Number.NaN;
    if (parts.length < 3 || Number.isNaN(size)) {
      offset = nl + 1;
      continue;
    }
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > buf.length) {
      break;
    }
    blobs.set(oid, buf.subarray(bodyStart, bodyEnd).toString('utf-8'));
    offset = bodyEnd + 1;
  }
  return blobs;
}

function formatOpenPoint(point: OpenPoint | null, daysAgo: number): string {
  if (point === null) {
    return `${daysAgo}d ago n/a`;
  }
  return `${point.openCount} ${point.daysAgo}d ago (${formatSignedDelta(point.delta)})`;
}

function formatWeekLine(week: WeekTrend): string {
  const reopenedPart = week.reopened > 0 ? `, +${week.reopened} reopened` : '';
  return (
    `  - ${week.startDate}..${week.endDate}: +${week.filed} filed, ` +
    `-${week.closed} closed${reopenedPart} (net ${formatSignedDelta(week.net)})`
  );
}

/** Render the `## Trend` section lines for `backlog:digest` (with trailing blank line). */
export function renderTrendSection(trend: BacklogTrend): string[] {
  const heading = '## Trend (last 28 days — open tasks & weekly filed vs closed)';
  if (!trend.available) {
    const notice =
      trend.reason === REASON_NOT_A_GIT_REPO
        ? '- (git history unavailable)'
        : '- (no git history before 7 days ago)';
    return [heading, notice, ''];
  }

  const sevenText = formatOpenPoint(trend.sevenDaysAgo, DAYS_PER_WEEK);
  const twentyEightText = formatOpenPoint(trend.twentyEightDaysAgo, TREND_WEEKS * DAYS_PER_WEEK);
  const lines = [heading, `- Open: ${trend.nowOpen} now · ${sevenText} · ${twentyEightText}`];

  if (trend.weeks.length > 0) {
    lines.push('- Weekly (newest first):');
    for (const week of trend.weeks) {
      lines.push(formatWeekLine(week));
    }
  }
  lines.push('');
  return lines;
}

function isInsideGitWorkTree(rootDir: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: rootDir,
      stdio: 'ignore',
      timeout: TREND_GIT_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

// `git rev-list --before` resolves by committer date (landing time on rebase-only history), not author date.
function resolveCommitAtDaysAgo(rootDir: string, now: Date, daysAgo: number): string | null {
  const epochSec = Math.floor((now.getTime() - daysAgo * MS_PER_DAY) / 1000);
  try {
    const out = execFileSync('git', ['rev-list', '-1', `--before=${epochSec}`, 'HEAD'], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function listTaskBlobsAtCommit(rootDir: string, sha: string): TreeEntry[] | null {
  try {
    const raw = execFileSync('git', ['ls-tree', '-r', '-z', sha, '--', ...HISTORY_TASK_PATHSPECS], {
      cwd: rootDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
      maxBuffer: TREND_GIT_MAX_BUFFER,
    });
    const entries: TreeEntry[] = [];
    for (const record of raw.split('\0')) {
      if (record.length === 0) {
        continue;
      }
      const tab = record.indexOf('\t');
      if (tab === -1) {
        continue;
      }
      const path = record.slice(tab + 1);
      if (!path.endsWith('.md')) {
        continue;
      }
      const oid = record.slice(0, tab).split(' ')[2];
      if (oid !== undefined && oid.length > 0) {
        entries.push({ oid, path });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

function fetchBlobsBatch(rootDir: string, oids: ReadonlySet<string>): Map<string, string> | null {
  if (oids.size === 0) {
    return new Map();
  }
  try {
    const stdout = execFileSync('git', ['cat-file', '--batch'], {
      cwd: rootDir,
      input: `${[...oids].join('\n')}\n`,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: TREND_GIT_TIMEOUT_MS,
      maxBuffer: TREND_GIT_MAX_BUFFER,
    });
    return parseCatFileBatch(stdout);
  } catch {
    return null;
  }
}

function buildHistoricalSnapshot(
  entries: readonly TreeEntry[],
  blobs: ReadonlyMap<string, string>,
  parseCache: Map<string, ParsedBlobMeta | null>
): TaskSnapshot {
  const openIds = new Set<string>();
  const allIds = new Set<string>();
  for (const { oid, path } of entries) {
    let meta = parseCache.get(oid);
    if (meta === undefined) {
      const content = blobs.get(oid);
      const parsed = content === undefined ? null : parseTaskFile(content, path);
      meta =
        parsed?.ok === true
          ? {
              id: parsed.task.id.toUpperCase(),
              statusOpen: openTasks([parsed.task]).length > 0,
            }
          : null;
      parseCache.set(oid, meta);
    }
    if (meta === null) {
      continue;
    }
    allIds.add(meta.id);
    if (!ARCHIVE_PATH_PREFIXES.some(prefix => path.startsWith(prefix)) && meta.statusOpen) {
      openIds.add(meta.id);
    }
  }
  return { openIds, allIds };
}

/**
 * Add every parseable card id from one closed-card directory (the archive's
 * `tasks/`, or the 2.x `completed/` destination for archived Done cards) to
 * `ids`. Same parse path as the live pool; closed-card directories contribute
 * to `allIds` only.
 */
function addClosedDirIds(rootDir: string, dir: string, ids: Set<string>): void {
  const abs = join(rootDir, dir);
  if (!existsSync(abs)) {
    return;
  }
  for (const name of readdirSync(abs).filter(name => name.endsWith('.md'))) {
    const parsed = parseTaskFile(readFileSync(join(abs, name), 'utf-8'), `${dir}/${name}`);
    if (parsed.ok) {
      ids.add(parsed.task.id.toUpperCase());
    }
  }
}

function buildNowSnapshot(rootDir: string, currentTasks: readonly TrackerTask[]): TaskSnapshot {
  const openIds = new Set(openTasks([...currentTasks]).map(t => t.id.toUpperCase()));
  const allIds = new Set(currentTasks.map(t => t.id.toUpperCase()));
  addClosedDirIds(rootDir, CARD_ARCHIVE_TASKS_DIR, allIds);
  addClosedDirIds(rootDir, CARD_COMPLETED_DIR, allIds);
  return { openIds, allIds };
}

function buildOpenPoint(
  snap: TaskSnapshot | null,
  nowOpen: number,
  today: string,
  daysAgo: number
): OpenPoint | null {
  if (snap === null) {
    return null;
  }
  return {
    daysAgo,
    date: shiftCalendarDate(today, -daysAgo) ?? '',
    openCount: snap.openIds.size,
    delta: nowOpen - snap.openIds.size,
  };
}

function buildWeeklyTrends(
  snapshots: readonly (TaskSnapshot | null)[],
  today: string
): WeekTrend[] {
  const weeks: WeekTrend[] = [];
  for (let k = 0; k < TREND_WEEKS; k += 1) {
    const currSnap = snapshots[k];
    const prevSnap = snapshots[k + 1];
    if (currSnap === null || prevSnap === null) {
      continue;
    }
    weeks.push({
      startDate: shiftCalendarDate(today, -(k + 1) * DAYS_PER_WEEK) ?? '',
      endDate: shiftCalendarDate(today, -k * DAYS_PER_WEEK) ?? '',
      ...diffSnapshots(prevSnap, currSnap),
    });
  }
  return weeks;
}

function collectHistoricalBlobs(
  rootDir: string,
  shas: readonly (string | null)[]
): { entriesBySha: Map<string, TreeEntry[]>; blobs: Map<string, string> } | null {
  const entriesBySha = new Map<string, TreeEntry[]>();
  const uniqueOids = new Set<string>();
  for (const sha of shas) {
    if (sha === null || entriesBySha.has(sha)) {
      continue;
    }
    const entries = listTaskBlobsAtCommit(rootDir, sha);
    if (entries === null) {
      return null;
    }
    entriesBySha.set(sha, entries);
    for (const entry of entries) {
      uniqueOids.add(entry.oid);
    }
  }
  const blobs = fetchBlobsBatch(rootDir, uniqueOids);
  if (blobs === null) {
    return null;
  }
  return { entriesBySha, blobs };
}

/**
 * Compute the 28-day backlog trend for `rootDir` as of `now` by inspecting
 * git history at 7, 14, 21, and 28 days before `now` and comparing against the
 * current working tree (`currentTasks` + on-disk archive).
 */
export function computeBacklogTrend(
  rootDir: string,
  currentTasks: readonly TrackerTask[],
  now: Date
): BacklogTrend {
  if (!isInsideGitWorkTree(rootDir)) {
    return { available: false, reason: REASON_NOT_A_GIT_REPO };
  }

  const shas: (string | null)[] = [];
  for (let k = 1; k <= TREND_WEEKS; k += 1) {
    shas.push(resolveCommitAtDaysAgo(rootDir, now, k * DAYS_PER_WEEK));
  }
  if (shas.every(sha => sha === null)) {
    return { available: false, reason: 'no-history' };
  }

  const fetched = collectHistoricalBlobs(rootDir, shas);
  if (fetched === null) {
    return { available: false, reason: REASON_NOT_A_GIT_REPO };
  }

  const parseCache = new Map<string, ParsedBlobMeta | null>();
  const nowSnapshot = buildNowSnapshot(rootDir, currentTasks);
  const snapshots: (TaskSnapshot | null)[] = [
    nowSnapshot,
    ...shas.map(sha => {
      const entries = sha === null ? undefined : fetched.entriesBySha.get(sha);
      return entries === undefined
        ? null
        : buildHistoricalSnapshot(entries, fetched.blobs, parseCache);
    }),
  ];

  const today = localDateString(now);
  return {
    available: true,
    nowOpen: nowSnapshot.openIds.size,
    sevenDaysAgo: buildOpenPoint(snapshots[1], nowSnapshot.openIds.size, today, DAYS_PER_WEEK),
    twentyEightDaysAgo: buildOpenPoint(
      snapshots[TREND_WEEKS],
      nowSnapshot.openIds.size,
      today,
      TREND_WEEKS * DAYS_PER_WEEK
    ),
    weeks: buildWeeklyTrends(snapshots, today),
  };
}
